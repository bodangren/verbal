import { createHash } from "node:crypto";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { AsrResolution } from "./asr-resolve";
import type { TranscriptionProvider } from "@verbal/ai";
import { JobRegistry, createMemoryJobStore } from "@verbal/core";
import {
  createLocalTranscriber,
  createTranscribeService,
  describeTranscriptionProvider,
  INACTIVE_SOURCE_MESSAGE,
  NO_LOCAL_ENGINE_MESSAGE,
} from "./transcribe-service";
import { makeTestProject, type TestProject } from "./test-project";

const DATA = path.join(path.sep, "data", "verbal");

const LOCAL: AsrResolution = {
  mode: "local",
  binary: "/bin/whisper-cli",
  modelPath: "/models/ggml-small.bin",
  modelName: "small",
  language: "th",
};
const TYPHOON: AsrResolution = {
  mode: "typhoon",
  modelDir: "/models/typhoon-asr-realtime",
  language: "th",
};
const CLOUD: AsrResolution = { mode: "cloud" };
const NONE: AsrResolution = { mode: "none", missing: "both" };

function mediaProject(): TestProject {
  return makeTestProject({ media: { fileName: "take.mp4" } });
}

/** Makes a second source active while a job is running. */
function switchActiveSource(project: TestProject): string {
  const bytes = "media:b.mp4";
  const hash = createHash("sha256").update(bytes).digest("hex");
  const db = project.open();
  try {
    const added = db.addSource({
      contentHash: hash,
      path: `assets/sources/${hash}.mp4`,
      mode: "copy",
      sizeBytes: Buffer.byteLength(bytes),
      mtimeMs: 0,
      durationSeconds: 10,
      hasVideo: true,
      hasAudio: true,
    });
    return added.source.id;
  } finally {
    db.close();
  }
}

const stubProvider: TranscriptionProvider = {
  id: "stub",
  async transcribe() {
    return { text: "hello", language: null, words: [{ text: "hello", start: 0, end: 0.5 }] };
  },
};

async function waitForJob(registry: JobRegistry, id: string): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const status = registry.get(id)?.status;
    if (status === "done" || status === "failed") return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("transcription job did not finish");
}

describe("createTranscribeService provider selection", () => {
  it("passes cancellation to the provider and does not save a late transcript", async () => {
    const project = mediaProject();
    try {
      const controller = new AbortController();
      let release!: () => void;
      let observedSignal: AbortSignal | undefined;
      const blocked = new Promise<void>((resolve) => { release = resolve; });
      const provider: TranscriptionProvider = {
        id: "blocked",
        async transcribe(_request, options) {
          observedSignal = options?.signal;
          await blocked;
          return { text: "late", language: "en", words: [{ text: "late", start: 0, end: 1 }] };
        },
      };
      const service = createTranscribeService({
        resolveAsr: () => CLOUD,
        apiKey: () => "key",
        createProvider: () => provider,
      });
      const running = service.transcribeNow(project.root, controller.signal);
      await vi.waitFor(() => expect(observedSignal).toBeDefined());
      controller.abort();
      release();

      await expect(running).rejects.toThrow(/cancel/i);
      expect(observedSignal?.aborted).toBe(true);
      const db = project.open();
      try {
        expect(db.latestTranscript(project.sourceId!)).toBeNull();
      } finally {
        db.close();
      }
    } finally {
      project.cleanup();
    }
  });

  it("uses the local resolver without an API key", async () => {
    const project = mediaProject();
    try {
      const createLocalProvider = vi.fn(() => stubProvider);
      const createProvider = vi.fn(() => stubProvider);

      const service = createTranscribeService({
        apiKey: () => "",
        resolveAsr: () => LOCAL,
        createLocalProvider,
        createProvider,
      });

      await expect(service.transcribeNow(project.root)).resolves.toBe(1);
      expect(createLocalProvider).toHaveBeenCalledWith({
        modelPath: "/models/ggml-small.bin",
        binary: "/bin/whisper-cli",
        language: "th",
      });
      expect(createProvider).not.toHaveBeenCalled();
    } finally {
      project.cleanup();
    }
  });

  it("uses the Typhoon provider when the resolver selects it", async () => {
    const project = mediaProject();
    try {
      const createTyphoonProvider = vi.fn(() => stubProvider);
      const createLocalProvider = vi.fn(() => stubProvider);

      const service = createTranscribeService({
        apiKey: () => "",
        resolveAsr: () => TYPHOON,
        createTyphoonProvider,
        createLocalProvider,
      });

      await expect(service.transcribeNow(project.root)).resolves.toBe(1);
      expect(createTyphoonProvider).toHaveBeenCalledWith({
        modelDir: "/models/typhoon-asr-realtime",
      });
      expect(createLocalProvider).not.toHaveBeenCalled();
    } finally {
      project.cleanup();
    }
  });

  it("requires an API key in cloud mode", async () => {
    const project = mediaProject();
    try {
      const service = createTranscribeService({
        apiKey: () => "",
        resolveAsr: () => CLOUD,
      });

      await expect(service.transcribeNow(project.root)).rejects.toThrow(/OPENAI_API_KEY/);
    } finally {
      project.cleanup();
    }
  });

  it("uses the cloud provider when a key is set", async () => {
    const project = mediaProject();
    try {
      const createProvider = vi.fn(() => stubProvider);
      const service = createTranscribeService({
        apiKey: () => "key",
        baseUrl: () => "https://example.test/v1",
        resolveAsr: () => CLOUD,
        createProvider,
      });

      await expect(service.transcribeNow(project.root)).resolves.toBe(1);
      expect(createProvider).toHaveBeenCalledWith({
        apiKey: "key",
        baseUrl: "https://example.test/v1",
      });
    } finally {
      project.cleanup();
    }
  });

  it("passes the requested language to the cloud provider", async () => {
    const project = mediaProject();
    try {
      const createProvider = vi.fn(() => stubProvider);
      const service = createTranscribeService({
        apiKey: () => "key",
        baseUrl: () => undefined,
        resolveAsr: () => ({ mode: "cloud", language: "en" }),
        createProvider,
      });

      await expect(service.transcribeNow(project.root)).resolves.toBe(1);
      expect(createProvider).toHaveBeenCalledWith({ apiKey: "key", language: "en" });
    } finally {
      project.cleanup();
    }
  });

  it("names the data directory when no speech engine is set up", async () => {
    const project = mediaProject();
    try {
      const service = createTranscribeService({
        apiKey: () => "",
        resolveAsr: () => NONE,
        dataDir: () => DATA,
      });

      await expect(service.transcribeNow(project.root)).rejects.toMatchObject({
        code: "not-configured",
        message: `no speech engine is set up: run npm run fetch:typhoon, install whisper-cli and a model in ${DATA}, or set OPENAI_API_KEY`,
      });
    } finally {
      project.cleanup();
    }
  });
});

describe("createTranscribeService project language", () => {
  it("resolves Thai for the provider and the started source", async () => {
    const project = mediaProject();
    try {
      const db = project.open();
      try {
        db.setProjectLanguage("th");
      } finally {
        db.close();
      }
      const resolveAsr = vi.fn<(language: "th" | "en" | "auto" | null) => AsrResolution>(
        (language) => (language === "th" ? TYPHOON : LOCAL),
      );
      const createTyphoonProvider = vi.fn(() => stubProvider);

      const service = createTranscribeService({
        apiKey: () => "",
        resolveAsr,
        createTyphoonProvider,
      });

      await expect(service.transcribeNow(project.root)).resolves.toBe(1);
      expect(resolveAsr.mock.calls.map(([language]) => language)).toEqual(["th"]);
      expect(createTyphoonProvider).toHaveBeenCalledWith({
        modelDir: "/models/typhoon-asr-realtime",
      });
      const stored = project.open();
      try {
        expect(stored.latestTranscript(project.sourceId!)?.language).toBe("th");
      } finally {
        stored.close();
      }
    } finally {
      project.cleanup();
    }
  });

  it("resolves English for the provider and the started source", async () => {
    const project = mediaProject();
    try {
      const db = project.open();
      try {
        db.setProjectLanguage("en");
      } finally {
        db.close();
      }
      const resolveAsr = vi.fn<(language: "th" | "en" | "auto" | null) => AsrResolution>(
        (language) => (language === "en" ? { ...LOCAL, language: "en" } : TYPHOON),
      );
      const createLocalProvider = vi.fn(() => stubProvider);

      const service = createTranscribeService({
        apiKey: () => "",
        resolveAsr,
        createLocalProvider,
      });

      await expect(service.transcribeNow(project.root)).resolves.toBe(1);
      expect(resolveAsr.mock.calls.map(([language]) => language)).toEqual(["en"]);
      expect(createLocalProvider).toHaveBeenCalledWith({
        modelPath: "/models/ggml-small.bin",
        binary: "/bin/whisper-cli",
        language: "en",
      });
      const stored = project.open();
      try {
        expect(stored.latestTranscript(project.sourceId!)?.language).toBe("en");
      } finally {
        stored.close();
      }
    } finally {
      project.cleanup();
    }
  });

  it("resolves once when the project language changes after the read", async () => {
    const project = mediaProject();
    try {
      const db = project.open();
      try {
        db.setProjectLanguage("th");
      } finally {
        db.close();
      }
      const resolveAsr = vi.fn<(language: "th" | "en" | "auto" | null) => AsrResolution>(
        (language) => {
          const writer = project.open();
          try {
            writer.setProjectLanguage(language === "th" ? "en" : "th");
          } finally {
            writer.close();
          }
          return language === "th" ? TYPHOON : { ...LOCAL, language: "en" };
        },
      );
      const createTyphoonProvider = vi.fn(() => stubProvider);
      const createLocalProvider = vi.fn(() => stubProvider);

      const service = createTranscribeService({
        apiKey: () => "",
        resolveAsr,
        createTyphoonProvider,
        createLocalProvider,
      });

      await expect(service.transcribeNow(project.root)).resolves.toBe(1);

      expect(resolveAsr).toHaveBeenCalledTimes(1);
      expect(resolveAsr).toHaveBeenCalledWith("th");
      expect(createTyphoonProvider).toHaveBeenCalledTimes(1);
      expect(createLocalProvider).not.toHaveBeenCalled();
      const stored = project.open();
      try {
        expect(stored.projectLanguage()).toBe("en");
        expect(stored.latestTranscript(project.sourceId!)?.language).toBe("th");
      } finally {
        stored.close();
      }
    } finally {
      project.cleanup();
    }
  });

  it("resolves once for a started job when the project language changes after the read", async () => {
    const project = mediaProject();
    try {
      const db = project.open();
      try {
        db.setProjectLanguage("th");
      } finally {
        db.close();
      }
      const resolveAsr = vi.fn<(language: "th" | "en" | "auto" | null) => AsrResolution>(
        (language) => {
          const writer = project.open();
          try {
            writer.setProjectLanguage(language === "th" ? "en" : "th");
          } finally {
            writer.close();
          }
          return language === "th" ? TYPHOON : { ...LOCAL, language: "en" };
        },
      );
      const createTyphoonProvider = vi.fn(() => stubProvider);
      const createLocalProvider = vi.fn(() => stubProvider);
      const registry = await JobRegistry.open(createMemoryJobStore());

      const service = createTranscribeService({
        apiKey: () => "",
        resolveAsr,
        createTyphoonProvider,
        createLocalProvider,
        registry: async () => registry,
      });

      const job = await service.start(project.root);
      await waitForJob(registry, job.id);

      expect(resolveAsr).toHaveBeenCalledTimes(1);
      expect(createTyphoonProvider).toHaveBeenCalledTimes(1);
      expect(createLocalProvider).not.toHaveBeenCalled();
      const stored = project.open();
      try {
        expect(stored.latestTranscript(project.sourceId!)?.language).toBe("th");
      } finally {
        stored.close();
      }
    } finally {
      project.cleanup();
    }
  });
});

describe("transcription stores a version for its source", () => {
  it("keeps the sequence revision and stores the engine, language and word ids", async () => {
    const project = mediaProject();
    try {
      const provider: TranscriptionProvider = {
        id: "test-engine",
        async transcribe() {
          return {
            text: "สวัสดี hello",
            language: "th",
            words: [
              { text: "สวัสดี", start: 0, end: 0.4 },
              { text: "hello", start: 0.5, end: 1 },
            ],
          };
        },
      };
      const service = createTranscribeService({
        resolveAsr: () => CLOUD,
        apiKey: () => "key",
        createProvider: () => provider,
      });

      const before = project.open();
      const revision = before.view().revision;
      before.close();

      await expect(service.transcribeNow(project.root)).resolves.toBe(2);

      const db = project.open();
      try {
        const version = db.latestTranscript(project.sourceId!);
        expect(version).toMatchObject({
          engine: "test-engine",
          language: "th",
          version: 1,
        });
        expect(version?.words).toEqual([
          { id: "w0", text: "สวัสดี", start: 0, end: 0.4 },
          { id: "w1", text: "hello", start: 0.5, end: 1 },
        ]);
        expect(db.view().revision).toBe(revision);
        expect(db.readTranscriptView()?.words.map((word) => word.text)).toEqual([
          "สวัสดี",
          "hello",
        ]);
      } finally {
        db.close();
      }
    } finally {
      project.cleanup();
    }
  });

  it("uses the requested language when the engine reports none", async () => {
    const project = mediaProject();
    try {
      const service = createTranscribeService({
        resolveAsr: () => ({ mode: "cloud", language: "th" }),
        apiKey: () => "key",
        createProvider: () => stubProvider,
      });

      await service.transcribeNow(project.root);

      const db = project.open();
      try {
        expect(db.latestTranscript(project.sourceId!)?.language).toBe("th");
      } finally {
        db.close();
      }
    } finally {
      project.cleanup();
    }
  });

  it("writes a second version when the same source is transcribed again", async () => {
    const project = mediaProject();
    try {
      const service = createTranscribeService({
        resolveAsr: () => CLOUD,
        apiKey: () => "key",
        createProvider: () => stubProvider,
      });

      await service.transcribeNow(project.root);
      await service.transcribeNow(project.root);

      const db = project.open();
      try {
        expect(db.latestTranscript(project.sourceId!)?.version).toBe(2);
      } finally {
        db.close();
      }
    } finally {
      project.cleanup();
    }
  });
});

describe("transcription source changes", () => {
  it("stores the version on the original source when the active source changes", async () => {
    const project = mediaProject();
    try {
      let release!: () => void;
      let entered = false;
      const blocked = new Promise<void>((resolve) => { release = resolve; });
      const provider: TranscriptionProvider = {
        id: "blocked",
        async transcribe() {
          entered = true;
          await blocked;
          return { text: "late", language: "en", words: [{ text: "late", start: 0, end: 1 }] };
        },
      };
      const service = createTranscribeService({
        resolveAsr: () => CLOUD,
        apiKey: () => "key",
        createProvider: () => provider,
      });

      const running = service.transcribeNow(project.root);
      await vi.waitFor(() => expect(entered).toBe(true));
      const secondId = switchActiveSource(project);
      release();

      await expect(running).resolves.toBe(1);
      const db = project.open();
      try {
        expect(db.latestTranscript(project.sourceId!)?.words[0]?.text).toBe("late");
        expect(db.latestTranscript(secondId)).toBeNull();
        expect(db.project().activeSourceId).toBe(secondId);
        expect(db.readTranscriptView()).toBeNull();
      } finally {
        db.close();
      }
    } finally {
      project.cleanup();
    }
  });

  it("names the inactive source in a started job and keeps the job done", async () => {
    const project = mediaProject();
    try {
      const registry = await JobRegistry.open(createMemoryJobStore());
      let release!: () => void;
      let entered = false;
      const blocked = new Promise<void>((resolve) => { release = resolve; });
      const provider: TranscriptionProvider = {
        id: "blocked",
        async transcribe() {
          entered = true;
          await blocked;
          return { text: "late", language: "en", words: [{ text: "late", start: 0, end: 1 }] };
        },
      };
      const service = createTranscribeService({
        resolveAsr: () => CLOUD,
        apiKey: () => "key",
        createProvider: () => provider,
        registry: async () => registry,
      });

      const job = await service.start(project.root);
      await vi.waitFor(() => expect(entered).toBe(true));
      const secondId = switchActiveSource(project);
      release();
      await waitForJob(registry, job.id);

      expect(registry.get(job.id)).toMatchObject({
        status: "done",
        message: INACTIVE_SOURCE_MESSAGE,
      });
      const db = project.open();
      try {
        expect(db.latestTranscript(project.sourceId!)?.version).toBe(1);
        expect(db.latestTranscript(secondId)).toBeNull();
        expect(db.readTranscriptView()).toBeNull();
      } finally {
        db.close();
      }
    } finally {
      project.cleanup();
    }
  });
});

describe("transcription job progress", () => {
  it("writes rising job progress from the provider", async () => {
    const project = mediaProject();
    try {
      const registry = await JobRegistry.open(createMemoryJobStore());
      const progress = vi.spyOn(registry, "progress");
      const provider: TranscriptionProvider = {
        id: "fake",
        async transcribe(_request, options) {
          for (const fraction of [0.05, 0.26, 0.64, 0.95, 1]) {
            options?.onProgress?.(fraction);
          }
          return { text: "hello", language: null, words: [{ text: "hello", start: 0, end: 0.5 }] };
        },
      };

      const service = createTranscribeService({
        apiKey: () => "key",
        resolveAsr: () => CLOUD,
        createProvider: () => provider,
        registry: async () => registry,
      });

      const job = await service.start(project.root);
      await waitForJob(registry, job.id);

      expect(registry.get(job.id)?.status).toBe("done");
      const values = progress.mock.calls.map((call) => call[1]);
      expect(values).toEqual([...values].sort((left, right) => left - right));
      expect(new Set(values).size).toBeGreaterThan(3);
      expect(progress.mock.calls.map((call) => call[2])).toContain("Extracting audio…");
      expect(progress.mock.calls.map((call) => call[2])).toContain("Transcribing audio…");
    } finally {
      project.cleanup();
    }
  });

  it("says Transcribing as soon as extraction is done", async () => {
    const project = mediaProject();
    try {
      const registry = await JobRegistry.open(createMemoryJobStore());
      const progress = vi.spyOn(registry, "progress");
      const provider: TranscriptionProvider = {
        id: "fake",
        async transcribe(_request, options) {
          // The local provider reports 0.05 once ffmpeg has written the audio.
          options?.onProgress?.(0.05);
          return { text: "hello", language: null, words: [{ text: "hello", start: 0, end: 0.5 }] };
        },
      };

      const service = createTranscribeService({
        apiKey: () => "key",
        resolveAsr: () => CLOUD,
        createProvider: () => provider,
        registry: async () => registry,
      });

      const job = await service.start(project.root);
      await waitForJob(registry, job.id);

      const atFivePercent = progress.mock.calls.filter((call) => call[1] === 0.05);
      expect(atFivePercent.map((call) => call[2])).toEqual(["Transcribing audio…"]);
    } finally {
      project.cleanup();
    }
  });
});

describe("transcription batch publication boundary", () => {
  it("skips the batch transcript save when beginPublish returns false", async () => {
    const project = mediaProject();
    try {
      const registry = await JobRegistry.open(createMemoryJobStore());
      const job = await registry.create("transcribe");
      await registry.start(job.id);
      const beginPublish = vi.spyOn(registry, "beginPublish").mockReturnValue(false);
      const service = createTranscribeService({
        resolveAsr: () => CLOUD,
        apiKey: () => "key",
        createProvider: () => stubProvider,
        registry: async () => registry,
      });

      await expect(service.transcribeNow(project.root, undefined, job.id)).rejects.toThrow(/cancel/i);
      expect(beginPublish).toHaveBeenCalledWith(job.id);
      const db = project.open();
      try {
        expect(db.latestTranscript(project.sourceId!)).toBeNull();
      } finally {
        db.close();
      }
    } finally {
      project.cleanup();
    }
  });

  it("saves the batch transcript and ends publish when beginPublish succeeds", async () => {
    const project = mediaProject();
    try {
      const registry = await JobRegistry.open(createMemoryJobStore());
      const job = await registry.create("transcribe");
      await registry.start(job.id);
      const endPublish = vi.spyOn(registry, "endPublish");
      const service = createTranscribeService({
        resolveAsr: () => CLOUD,
        apiKey: () => "key",
        createProvider: () => stubProvider,
        registry: async () => registry,
      });

      await expect(service.transcribeNow(project.root, undefined, job.id)).resolves.toBe(1);
      expect(endPublish).toHaveBeenCalledWith(job.id);
      const db = project.open();
      try {
        expect(db.latestTranscript(project.sourceId!)?.version).toBe(1);
      } finally {
        db.close();
      }
    } finally {
      project.cleanup();
    }
  });
});

describe("describeTranscriptionProvider", () => {
  it("names the local model", () => {
    expect(describeTranscriptionProvider(LOCAL)).toEqual({
      mode: "local",
      label: "Local (whisper small)",
      cloud: false,
    });
  });

  it("names the Typhoon engine", () => {
    expect(describeTranscriptionProvider(TYPHOON)).toEqual({
      mode: "local",
      label: "Local (Typhoon ASR, Thai)",
      cloud: false,
    });
  });

  it("names the cloud provider", () => {
    expect(describeTranscriptionProvider(CLOUD)).toEqual({
      mode: "cloud",
      label: "Cloud (OpenAI-compatible)",
      cloud: true,
    });
  });

  it("names a missing engine and adds an install hint", () => {
    expect(describeTranscriptionProvider(NONE)).toEqual({
      mode: "none",
      label: "No speech engine",
      cloud: false,
      hint: "Install whisper (see README, Transcription setup), run npm run fetch:typhoon, or set OPENAI_API_KEY.",
    });
  });
});

describe("createLocalTranscriber", () => {
  it("asks the resolver for a local engine only", async () => {
    const calls: Array<{ localOnly?: boolean } | undefined> = [];
    const transcribe = createLocalTranscriber(
      { OPENAI_API_KEY: "key" },
      (_env, _language, options) => {
        calls.push(options);
        return NONE;
      },
    );

    await expect(transcribe({ mediaPath: "/take.mp4", language: "en" })).rejects.toMatchObject({
      code: "not-configured",
      message: NO_LOCAL_ENGINE_MESSAGE,
    });
    expect(calls).toEqual([{ localOnly: true }]);
  });
});
