import fs from "node:fs";
import path from "node:path";
import {
  createLocalWhisperProvider,
  createTyphoonProvider,
  createWhisperProvider,
  AiError,
  type SpokenWord,
  type TranscriptionProvider,
  type TranscriptionResult,
} from "@verbal/ai";
import {
  ProjectError,
  createTranscript,
  type JobRecord,
  type JobRegistry,
} from "@verbal/core";
import { ProjectDb, type ProjectLanguage } from "@verbal/core/project-db";
import { resolveAsr, type AsrResolution } from "./asr-resolve";
import { getJobRegistry, verbalDataDir } from "./registry";
import { withProjectLock } from "./project-lock";
import { runTranscriptionJob } from "./transcribe-job";

/** The message on a job whose active source changed while it transcribed. */
export const INACTIVE_SOURCE_MESSAGE =
  "This transcript is for media that is no longer active.";

/** What the UI says about the provider the environment selected. */
export type TranscriptionProviderInfo = {
  mode: "local" | "cloud" | "none";
  label: string;
  /** True when audio leaves the machine. */
  cloud: boolean;
  /** A next step when no speech engine is set up. */
  hint?: string;
};

/**
 * Names the transcription provider for the UI.
 *
 * The resolver chooses the provider; this only describes the choice, so the
 * stage can say where the audio goes before the user transcribes.
 */
export function describeTranscriptionProvider(resolved: AsrResolution): TranscriptionProviderInfo {
  if (resolved.mode === "local") {
    return {
      mode: "local",
      label: `Local (whisper ${resolved.modelName})`,
      cloud: false,
    };
  }
  if (resolved.mode === "typhoon") {
    return {
      mode: "local",
      label: "Local (Typhoon ASR, Thai)",
      cloud: false,
    };
  }
  if (resolved.mode === "cloud") {
    return { mode: "cloud", label: "Cloud (OpenAI-compatible)", cloud: true };
  }
  return {
    mode: "none",
    label: "No speech engine",
    cloud: false,
    hint: "Install whisper (see README, Transcription setup), run npm run fetch:typhoon, or set OPENAI_API_KEY.",
  };
}

/** Files and PATH entries are read here; the resolver itself stays pure. */
export function resolveSystemAsr(
  env: Readonly<Record<string, string | undefined>> = process.env,
  projectLanguage: ProjectLanguage | null = null,
  options: { localOnly?: boolean } = {},
): AsrResolution {
  return resolveAsr({
    dataDir: verbalDataDir(env as NodeJS.ProcessEnv),
    env,
    projectLanguage,
    localOnly: options.localOnly === true,
    exists: (candidate) => fs.existsSync(candidate),
    list: (dir) => {
      try {
        return fs.readdirSync(dir);
      } catch {
        return [];
      }
    },
    onPath: (name) =>
      (env.PATH ?? "")
        .split(path.delimiter)
        .some((dir) => dir !== "" && fs.existsSync(path.join(dir, name))),
  });
}

/** One transcript from a local engine, with the language it reported. */
export type LocalTranscript = {
  engine: string;
  language: string | null;
  words: SpokenWord[];
};

/** One sentence for a machine with no local engine for the take (spec D4). */
export const NO_LOCAL_ENGINE_MESSAGE =
  "No local speech engine is installed, so install one or edit the take manually.";

/**
 * Transcribes one media file with a local engine only (spec D4).
 *
 * The automatic draft never makes a cloud call. A missing local engine throws
 * an {@link AiError} with a one-sentence message.
 */
export function createLocalTranscriber(
  env: Readonly<Record<string, string | undefined>> = process.env,
  resolve: typeof resolveSystemAsr = resolveSystemAsr,
): (input: { mediaPath: string; language: ProjectLanguage }) => Promise<LocalTranscript> {
  return async (input) => {
    const resolved = resolve(env, input.language, { localOnly: true });
    if (resolved.mode === "none" || resolved.mode === "cloud") {
      throw new AiError("not-configured", NO_LOCAL_ENGINE_MESSAGE);
    }
    const provider =
      resolved.mode === "typhoon"
        ? createTyphoonProvider({ modelDir: resolved.modelDir })
        : createLocalWhisperProvider({
            modelPath: resolved.modelPath,
            binary: resolved.binary,
            language: resolved.language,
          });
    const result = await provider.transcribe({ filePath: input.mediaPath });
    return {
      engine: provider.id,
      language: result.language ?? resolved.language,
      words: result.words,
    };
  };
}

/** The provider description served by /api/system. */
export function systemTranscriptionInfo(): TranscriptionProviderInfo {
  return describeTranscriptionProvider(resolveSystemAsr());
}

export type TranscribeServiceDeps = {
  registry: () => Promise<JobRegistry>;
  apiKey: () => string;
  baseUrl: () => string | undefined;
  createProvider: (config: {
    apiKey: string;
    baseUrl?: string;
    language?: string;
  }) => TranscriptionProvider;
  resolveAsr: (projectLanguage: ProjectLanguage | null) => AsrResolution;
  dataDir: () => string;
  createLocalProvider: (config: {
    modelPath: string;
    binary?: string;
    language?: string;
  }) => TranscriptionProvider;
  createTyphoonProvider: (config: { modelDir: string }) => TranscriptionProvider;
};

/** The source a job records when it starts. Its media never changes. */
type StartedSource = {
  sourceId: string;
  mediaPath: string;
  requestedLanguage?: string;
};

/** The result of storing one transcript version. */
type StoredVersion = {
  words: number;
  message?: string;
};

/**
 * Starts one project's transcription as a job.
 *
 * Shared by the single and batch routes so the provider construction, the media
 * resolution, and the transcript write exist once: a batch that behaved
 * differently from a single run would be a second, untested transcription path.
 */
export function createTranscribeService(overrides: Partial<TranscribeServiceDeps> = {}) {
  const deps: TranscribeServiceDeps = {
    registry: getJobRegistry,
    apiKey: () => process.env.OPENAI_API_KEY ?? "",
    baseUrl: () => process.env.OPENAI_BASE_URL,
    createProvider: (config) => createWhisperProvider(config),
    resolveAsr: (projectLanguage) => resolveSystemAsr(process.env, projectLanguage),
    dataDir: () => verbalDataDir(),
    createLocalProvider: (config) => createLocalWhisperProvider(config),
    createTyphoonProvider: (config) => createTyphoonProvider(config),
    ...overrides,
  };

  /** Builds the provider one resolution selected. */
  function buildProvider(resolved: AsrResolution): TranscriptionProvider {
    if (resolved.mode === "none") {
      throw new AiError(
        "not-configured",
        `no speech engine is set up: run npm run fetch:typhoon, install whisper-cli and a model in ${deps.dataDir()}, or set OPENAI_API_KEY`,
      );
    }

    if (resolved.mode === "typhoon") {
      return deps.createTyphoonProvider({ modelDir: resolved.modelDir });
    }

    if (resolved.mode === "local") {
      return deps.createLocalProvider({
        modelPath: resolved.modelPath,
        binary: resolved.binary,
        language: resolved.language,
      });
    }

    const apiKey = deps.apiKey();
    if (apiKey.trim() === "") {
      // Mapped to 503 by the API error layer, like any unconfigured provider.
      throw new AiError("not-configured", "OPENAI_API_KEY is not set");
    }
    const baseUrl = deps.baseUrl();
    return deps.createProvider({
      apiKey,
      ...(baseUrl === undefined ? {} : { baseUrl }),
      ...(resolved.language === undefined ? {} : { language: resolved.language }),
    });
  }

  /** Reads the stored language of one project. */
  function projectLanguageOf(root: string): ProjectLanguage | null {
    const db = ProjectDb.open(root);
    try {
      return db.projectLanguage();
    } finally {
      db.close();
    }
  }

  /** Reads the stored language of one project and resolves its engine once. */
  function resolveForJob(root: string): AsrResolution {
    return deps.resolveAsr(projectLanguageOf(root));
  }

  /** Builds the provider for the language stored in one project. */
  function providerFor(root: string): TranscriptionProvider {
    return buildProvider(resolveForJob(root));
  }

  /** Finds the absolute media path of a stored source. */
  function mediaPathOf(root: string, source: { mode: "copy" | "external"; path: string }): string {
    return source.mode === "copy" ? path.join(root, source.path) : source.path;
  }

  /**
   * Records the active source under the project lock.
   *
   * The id, the media path and the engine stay fixed for this job, even when
   * another source or a new project language arrives before the result.
   */
  async function startingSource(root: string, resolved: AsrResolution): Promise<StartedSource> {
    return withProjectLock(root, async () => {
      const language = "language" in resolved ? resolved.language : undefined;
      const db = ProjectDb.open(root);
      try {
        const source = db.activeSource();
        if (source === null) {
          throw new ProjectError("invalid-document", "project has no media");
        }
        return {
          sourceId: source.id,
          mediaPath: mediaPathOf(root, source),
          ...(language === undefined ? {} : { requestedLanguage: language }),
        };
      } finally {
        db.close();
      }
    });
  }

  /**
   * Stores the version for the job's own source, never for the active one.
   *
   * Changing the active source mid-job does not discard the result. The job
   * then names the media that is no longer active.
   */
  async function storeVersion(
    root: string,
    started: StartedSource,
    result: TranscriptionResult,
    engine: string,
  ): Promise<StoredVersion> {
    return withProjectLock(root, async () => {
      const words = createTranscript(result.words).words;
      const db = ProjectDb.open(root);
      try {
        db.addTranscriptVersion(started.sourceId, {
          engine,
          language: result.language ?? started.requestedLanguage ?? "und",
          words,
        });
        const active = db.activeSource();
        const changed = active !== null && active.id !== started.sourceId;
        return {
          words: words.length,
          ...(changed ? { message: INACTIVE_SOURCE_MESSAGE } : {}),
        };
      } finally {
        db.close();
      }
    });
  }

  return {
    /** Resolves the media file a project would transcribe. */
    async mediaPathFor(root: string): Promise<string | null> {
      const db = ProjectDb.open(root);
      try {
        const source = db.activeSource();
        return source === null ? null : mediaPathOf(root, source);
      } finally {
        db.close();
      }
    },

    /** Builds the provider for the language stored in the project at `root`. */
    provider(root: string): TranscriptionProvider {
      return providerFor(root);
    },

    /**
     * Transcribes one project to completion without creating a job.
     *
     * The batch runner awaits each project, so it needs a call that settles
     * rather than a job record to poll.
     */
    async transcribeNow(root: string, signal?: AbortSignal, jobId?: string): Promise<number> {
      if (signal?.aborted) throw new Error("transcription cancelled");
      const resolved = resolveForJob(root);
      const provider = buildProvider(resolved);

      const started = await startingSource(root, resolved);

      const result = await provider.transcribe(
        { filePath: started.mediaPath },
        signal === undefined ? undefined : { signal },
      );

      if (signal?.aborted) throw new Error("transcription cancelled");

      const save = () => storeVersion(root, started, result, provider.id);

      if (jobId === undefined) {
        return (await save()).words;
      }

      const registry = await deps.registry();
      if (!registry.beginPublish(jobId)) {
        throw new Error("transcription cancelled");
      }
      try {
        const stored = await save();
        if (stored.message !== undefined) {
          await registry.progress(jobId, 1, stored.message);
        }
        return stored.words;
      } finally {
        registry.endPublish(jobId);
      }
    },

    async start(root: string): Promise<JobRecord> {
      const resolved = resolveForJob(root);
      const provider = buildProvider(resolved);

      const started = await startingSource(root, resolved);

      const registry = await deps.registry();
      const job = await registry.create("transcribe");
      const signal = registry.signalOf(job.id);
      if (signal === undefined) throw new Error(`job ${job.id} has no abort signal`);
      let lastPercent = -1;
      let pending = Promise.resolve();

      const onProgress = (fraction: number): void => {
        const percent = Math.round(Math.min(1, Math.max(0, fraction)) * 100);
        if (percent <= lastPercent) {
          return;
        }
        lastPercent = percent;
        // The job runner writes 0 with "Extracting audio…". The provider reports
        // 0.05 once the audio exists, so any value from there on is the engine.
        const message = fraction < 0.05 ? "Extracting audio…" : "Transcribing audio…";
        pending = pending
          .then(async () => {
            await registry.progress(job.id, fraction, message);
          })
          .catch(() => undefined);
      };

      void runTranscriptionJob({
        registry,
        jobId: job.id,
        provider,
        request: { filePath: started.mediaPath },
        onProgress,
        flushProgress: () => pending,
        onTranscript: async (result) => {
          const stored = await storeVersion(root, started, result, provider.id);
          if (stored.message !== undefined) {
            await registry.progress(job.id, 1, stored.message);
          }
        },
      });

      return job;
    },
  };
}
