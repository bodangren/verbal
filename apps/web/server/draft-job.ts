import { existsSync, promises as nodeFs } from "node:fs";
import path from "node:path";
import {
  createTranscript,
  nodeFileSystem,
  ProjectError,
  type FileSystem,
  type JobRecord,
  type JobRegistry,
} from "@verbal/core";
import {
  ProjectDb,
  type DraftErrorCode,
  type ProjectLanguage,
  type TakeMarkerRow,
  type TakeRow,
} from "@verbal/core/project-db";
import {
  attemptCutStep,
  attemptIntervals,
  countWords,
  isUnmarked,
  mapMarkerTimes,
  pauseCutStep,
  planDraft,
  validateMarkers,
  type Beat,
  type BuildAttemptsInput,
  type DraftPlan,
  type MarkedInterval,
  type TakeWord,
} from "@verbal/takes";
import { AiError } from "@verbal/ai";
import { runNormalizeJob, type NormalizeJobInput, type NormalizeJobOutcome } from "./normalize-job";
import { spawnCapture } from "./capture-spawn";
import { createLocalTranscriber } from "./transcribe-service";
import { withProjectLock } from "./project-lock";
import {
  registerProjectMedia,
  type MediaProbe,
  type RegisterProjectMediaOptions,
  type RegisterProjectMediaResult,
} from "./project-sources";
import { addTakeUnlocked, TAKES_DIR, takeMediaPath } from "./take-store";

/** One transcript from a local engine. */
export type DraftTranscript = {
  engine: string;
  language: string | null;
  words: readonly { text: string; start: number; end: number }[];
};

/** Where a draft step left the take (spec "Step commits"). */
export type DraftPipelineStep = "uploaded" | "normalized" | "registered" | "transcribed";

export type DraftJobResult =
  | {
      status: "drafted";
      sourceId: string;
      firstRevision: number;
      lastRevision: number;
      /** Set when the draft applied no operation. */
      message?: string;
    }
  | { status: "skipped"; sourceId: string; message: string }
  | { status: "superseded" }
  | {
      status: "failed";
      step: DraftPipelineStep | null;
      message: string;
      /** The machine reason, persisted as `takes.draft_error_code`. */
      reason: DraftErrorCode;
      retryable: boolean;
    };

export type DraftJobDeps = {
  registry: JobRegistry;
  runNormalize: (input: NormalizeJobInput) => Promise<NormalizeJobOutcome | void>;
  register?: (
    root: string,
    mediaPath: string,
    options: RegisterProjectMediaOptions,
  ) => Promise<RegisterProjectMediaResult>;
  transcribe: (input: { mediaPath: string; language: ProjectLanguage }) => Promise<DraftTranscript>;
  probe?: MediaProbe;
  fs?: FileSystem;
  now?: () => Date;
  /** Overrides the project database opener; tests inject one. */
  openDb?: (root: string) => ProjectDb;
  /** Runs after a step commits and before the next one. Crash tests throw here. */
  onStepCommitted?: (step: DraftPipelineStep | "drafted" | "skipped") => void | Promise<void>;
};

export type DraftJobInput = {
  jobId: string;
  root: string;
  takeId: string;
  /** The upload this job started from, relative to the project root. */
  uploadPath: string;
  recordedSeconds: number;
};

/** One sentence for a step that a retry can run again. */
export const NORMALIZE_FAILED_MESSAGE = "Normalization failed, so retry the take.";
export const REGISTER_FAILED_MESSAGE = "Source registration failed, so retry the take.";
export const TRANSCRIBE_FAILED_MESSAGE = "Transcription failed, so retry the take.";
export const NO_SPEECH_MESSAGE = "The recording has no speech, so retry the take.";
export const NO_LOCAL_ENGINE_MESSAGE =
  "No local speech engine is installed, so install one or edit the take manually.";
/** A retry cannot fix an unsupported detected language until the project changes. */
export const DETECTION_FAILED_MESSAGE =
  "Speech detection did not return Thai or English, so set the project language or edit the take manually.";
export const MARKERS_INVALID_MESSAGE =
  "The stored markers are not valid, so edit the take manually.";
export const SCRIPT_INVALID_MESSAGE = "The take's script is not valid, so edit the take manually.";
export const SKIPPED_MESSAGE = "The source is already used by another take, so no draft was made.";
export const NO_CUTS_MESSAGE = "The take needs no cuts.";

const STEP_PROGRESS: Record<DraftPipelineStep, { fraction: number; message: string }> = {
  uploaded: { fraction: 0.05, message: "normalizing" },
  normalized: { fraction: 0.4, message: "registering the source" },
  registered: { fraction: 0.5, message: "transcribing" },
  transcribed: { fraction: 0.8, message: "planning the draft" },
};

/** Markers, script and detection failures need a hand edit or a language change. */
function isRetryableReason(reason: DraftErrorCode): boolean {
  return reason !== "markers" && reason !== "detection" && reason !== "script";
}

function failure(
  step: DraftPipelineStep | null,
  message: string,
  reason: DraftErrorCode,
): DraftJobResult {
  return { status: "failed", step, message, reason, retryable: isRetryableReason(reason) };
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}


function opened(deps: DraftJobDeps): (root: string) => ProjectDb {
  return deps.openDb ?? ((root: string) => ProjectDb.open(root));
}

/** Reads one take with its own connection. */
function readTake(
  openDb: (root: string) => ProjectDb,
  root: string,
  takeId: string,
): TakeRow | null {
  const db = openDb(root);
  try {
    return db.take(takeId);
  } finally {
    db.close();
  }
}

function readMarkers(
  openDb: (root: string) => ProjectDb,
  root: string,
  takeId: string,
): TakeMarkerRow[] {
  const db = openDb(root);
  try {
    return db.markers(takeId);
  } finally {
    db.close();
  }
}

function readProjectLanguage(
  openDb: (root: string) => ProjectDb,
  root: string,
): ProjectLanguage | null {
  const db = openDb(root);
  try {
    return db.projectLanguage();
  } finally {
    db.close();
  }
}

/**
 * Records the failure on the take, but only for this job's own upload.
 *
 * A late failure from a superseded upload changes nothing and reports
 * `superseded` (spec S4 "Superseded uploads").
 */
async function failTake(
  openDb: (root: string) => ProjectDb,
  root: string,
  takeId: string,
  uploadPath: string,
  step: DraftPipelineStep | null,
  message: string,
  reason: DraftErrorCode,
): Promise<DraftJobResult> {
  const stored = await withProjectLock(root, async () => {
    const db = openDb(root);
    try {
      const take = db.take(takeId);
      if (take === null || take.uploadPath !== uploadPath) {
        return false;
      }
      db.recordDraftError(takeId, message, reason);
      return true;
    } finally {
      db.close();
    }
  });
  return stored ? failure(step, message, reason) : { status: "superseded" };
}

type ScriptRead = { ok: true; beats: Beat[] } | { ok: false; reason: string };

/** Reads the stored script snapshot into beats. */
function readScript(take: TakeRow): ScriptRead {
  try {
    const raw: unknown = JSON.parse(take.scriptJson);
    if (!Array.isArray(raw) || raw.length === 0) {
      return { ok: false, reason: SCRIPT_INVALID_MESSAGE };
    }
    const language =
      take.language === "th" ? "th" : take.language === "en" ? "en" : undefined;
    const beats = raw.map((entry, index) => {
      const record = entry as { beatId?: unknown; text?: unknown };
      if (typeof record.beatId !== "string" || typeof record.text !== "string") {
        throw new Error("bad beat");
      }
      return {
        id: record.beatId,
        index,
        text: record.text,
        wordCount: countWords(record.text, language),
      };
    });
    return { ok: true, beats };
  } catch {
    return { ok: false, reason: SCRIPT_INVALID_MESSAGE };
  }
}

/**
 * The language the job transcribes with (spec D4).
 *
 * A take stores the language fixed at Record. A stored `auto` take keeps it for
 * its first draft; only a retry after a detection failure may use a project
 * language the creator set since.
 */
function takeLanguageOf(take: TakeRow, projectLanguage: ProjectLanguage | null): ProjectLanguage {
  if (take.language !== "auto") {
    return take.language;
  }
  if (
    take.draftErrorCode === "detection" &&
    (projectLanguage === "th" || projectLanguage === "en")
  ) {
    return projectLanguage;
  }
  return "auto";
}

function mediaPathOf(root: string, take: TakeRow): string {
  return take.normalizedPath === null
    ? takeMediaPath(root, take.id)
    : path.join(root, take.normalizedPath);
}

/**
 * Runs the automatic draft of one take in the job registry (spec S4).
 *
 * The job owns its registry transitions and always completes with a result:
 * `drafted`, `skipped`, `superseded` or `failed`. A failed step records the
 * same one-sentence reason on the take.
 */
export async function runDraftJob(
  deps: DraftJobDeps,
  input: DraftJobInput,
): Promise<DraftJobResult> {
  const openDb = opened(deps);
  let result: DraftJobResult;
  try {
    await deps.registry.start(input.jobId);
    result = await runPipeline(deps, input);
  } catch (error) {
    const message = `The draft stopped: ${messageOf(error)}`;
    try {
      result = await failTake(
        openDb,
        input.root,
        input.takeId,
        input.uploadPath,
        null,
        message,
        "unknown",
      );
    } catch {
      // Storing the failure failed too (for example the database is gone).
      // The job still completes with a terminal failed result.
      result = failure(null, message, "unknown");
    }
  }

  try {
    if (deps.registry.get(input.jobId)?.status === "running") {
      await deps.registry.complete(input.jobId, result);
    }
  } catch {
    // A cancelled job cannot complete; the result is still returned.
  }
  return result;
}

async function runPipeline(deps: DraftJobDeps, input: DraftJobInput): Promise<DraftJobResult> {
  const openDb = opened(deps);
  const fs = deps.fs ?? nodeFileSystem;
  const now = deps.now ?? (() => new Date());
  const register = deps.register ?? registerProjectMedia;
  const { root, takeId, jobId, uploadPath } = input;

  const initial = readTake(openDb, root, takeId);
  if (initial === null) {
    return failure(null, "The take does not exist.", "unknown");
  }
  if (initial.uploadPath !== uploadPath) {
    return { status: "superseded" };
  }
  if (initial.draftStep === "drafted") {
    await nodeFs.unlink(path.join(root, uploadPath)).catch(() => undefined);
    const firstRevision = initial.draftFirstRevision ?? 0;
    const lastRevision = initial.draftLastRevision ?? 0;
    return {
      status: "drafted",
      sourceId: initial.sourceId ?? "",
      firstRevision,
      lastRevision,
      ...(firstRevision === 0 && lastRevision === 0 ? { message: NO_CUTS_MESSAGE } : {}),
    };
  }
  if (initial.draftStep === "skipped") {
    await nodeFs.unlink(path.join(root, uploadPath)).catch(() => undefined);
    return { status: "skipped", sourceId: initial.sourceId ?? "", message: SKIPPED_MESSAGE };
  }

  // A stored failure that came before registration never retries when its
  // machine code says a retry cannot fix it. The code decides, not the sentence.
  if (initial.draftStep === "uploaded" && initial.draftError !== null) {
    const code = initial.draftErrorCode ?? "unknown";
    if (code === "markers" || code === "detection" || code === "script") {
      return failure("uploaded", initial.draftError, code);
    }
  }

  const script = readScript(initial);
  if (!script.ok) {
    return failTake(openDb, root, takeId, uploadPath, "uploaded", script.reason, "script");
  }
  const markers = readMarkers(openDb, root, takeId);
  const markerCheck = validateMarkers(markers, script.beats, initial.recordedSeconds);
  if (!markerCheck.ok) {
    return failTake(
      openDb,
      root,
      takeId,
      uploadPath,
      "uploaded",
      MARKERS_INVALID_MESSAGE,
      "markers",
    );
  }

  let step = initial.draftStep as DraftPipelineStep;
  const projectLanguage = readProjectLanguage(openDb, root);
  const language = takeLanguageOf(initial, projectLanguage);
  const rewind = rewindTarget(openDb, root, initial, projectLanguage);
  if (rewind !== null) {
    const db = openDb(root);
    try {
      // A retry after a detection failure stores the corrected language with
      // the rewind, so a later failure cannot fall back to `auto`.
      db.rewindTake(
        takeId,
        rewind,
        language === initial.language ? {} : { language },
      );
    } finally {
      db.close();
    }
    step = rewind;
  }

  while (true) {
    const progress = STEP_PROGRESS[step];
    await deps.registry.progress(jobId, progress.fraction, progress.message).catch(() => undefined);

    if (step === "uploaded") {
      const normalized = await normalizeStep(deps, input, openDb, fs);
      if (normalized !== "normalized") return normalized;
      await deps.onStepCommitted?.("normalized");
      step = "normalized";
      continue;
    }
    if (step === "normalized") {
      const registered = await registerStep(deps, input, openDb, fs, register, now);
      if (registered !== "registered") return registered;
      await deps.onStepCommitted?.("registered");
      step = "registered";
      continue;
    }
    if (step === "registered") {
      const transcribed = await transcribeStep(deps, input, openDb, language);
      if (transcribed !== "transcribed") return transcribed;
      step = "transcribed";
      continue;
    }
    return applyStep(deps, input, openDb);
  }
}

/** The step a missing artifact sends the take back to (spec "Step commits"). */
function rewindTarget(
  openDb: (root: string) => ProjectDb,
  root: string,
  take: TakeRow,
  projectLanguage: ProjectLanguage | null,
): DraftPipelineStep | null {
  if (take.draftStep === "uploaded") {
    return null;
  }
  if (!existsSync(mediaPathOf(root, take))) {
    return "uploaded";
  }
  const db = openDb(root);
  try {
    const source = take.sourceId === null ? null : db.source(take.sourceId);
    if (take.draftStep !== "normalized" && source === null) {
      return "normalized";
    }
    if (take.draftStep === "transcribed") {
      const transcript =
        source === null || take.draftTranscriptVersion === null
          ? null
          : db.transcriptVersion(source.id, take.draftTranscriptVersion);
      if (transcript === null) {
        return "registered";
      }
      const requested = takeLanguageOf(take, projectLanguage);
      if (take.draftError !== null && requested !== "auto" && transcript.language !== requested) {
        // The creator set the project language after a detection failure.
        return "registered";
      }
    }
  } finally {
    db.close();
  }
  return null;
}

async function normalizeStep(
  deps: DraftJobDeps,
  input: DraftJobInput,
  openDb: (root: string) => ProjectDb,
  fs: FileSystem,
): Promise<"normalized" | DraftJobResult> {
  const { root, takeId, jobId, uploadPath } = input;
  const canonicalRelative = path.join(TAKES_DIR, `${takeId}.mp4`);
  const canonicalPath = path.join(root, canonicalRelative);
  const outputPath = path.join(root, TAKES_DIR, `${takeId}.${jobId}.mp4`);

  let outcome: NormalizeJobOutcome | void;
  try {
    outcome = await deps.runNormalize({
      jobId,
      inputPath: path.join(root, uploadPath),
      outputPath,
      durationSeconds: input.recordedSeconds,
      deferred: true,
      onOutput: async () =>
        withProjectLock(root, async () => {
          const db = openDb(root);
          try {
            const take = db.take(takeId);
            if (
              take === null ||
              take.uploadPath !== uploadPath ||
              take.draftStep !== "uploaded"
            ) {
              return { status: "superseded" as const };
            }
            // Publish and verify the media before the step commits, so a commit
            // never points at a missing or empty file.
            await fs.rename(outputPath, canonicalPath);
            const info = await nodeFs.stat(canonicalPath);
            if (info.size === 0) {
              throw new Error("the normalized media is empty");
            }
            // A re-upload may land while the rename runs; commit only when this
            // job's upload is still the take's own.
            const current = db.take(takeId);
            if (
              current === null ||
              current.uploadPath !== uploadPath ||
              current.draftStep !== "uploaded"
            ) {
              return { status: "superseded" as const };
            }
            db.completeStep(takeId, { step: "normalized", normalizedPath: canonicalRelative });
            return { status: "published" as const };
          } finally {
            db.close();
          }
        }),
    });
  } catch {
    await nodeFs.unlink(outputPath).catch(() => undefined);
    return failTake(
      openDb,
      root,
      takeId,
      uploadPath,
      "uploaded",
      NORMALIZE_FAILED_MESSAGE,
      "normalize",
    );
  }

  if (outcome === undefined || outcome.status === "superseded") {
    await nodeFs.unlink(outputPath).catch(() => undefined);
    return { status: "superseded" };
  }
  return "normalized";
}

async function registerStep(
  deps: DraftJobDeps,
  input: DraftJobInput,
  openDb: (root: string) => ProjectDb,
  fs: FileSystem,
  register: NonNullable<DraftJobDeps["register"]>,
  now: () => Date,
): Promise<"registered" | DraftJobResult> {
  const { root, takeId, uploadPath } = input;
  try {
    const outcome = await withProjectLock(root, async (): Promise<"registered" | DraftJobResult> => {
      const db = openDb(root);
      try {
        const take = db.take(takeId);
        if (
          take === null ||
          take.uploadPath !== uploadPath ||
          take.draftStep !== "normalized"
        ) {
          return { status: "superseded" };
        }
        const registered = await register(root, mediaPathOf(root, take), {
          mode: "copy",
          probe: deps.probe,
          locked: true,
          activate: false,
        });
        await addTakeUnlocked(fs, root, {
          id: takeId,
          fileName: `${takeId}.mp4`,
          createdAt: now().toISOString(),
          durationSeconds: registered.source.durationSeconds,
        });
        const other = db
          .listTakes()
          .some((row) => row.id !== takeId && row.sourceId === registered.source.id);
        if (other) {
          db.recordSkippedTake(takeId, registered.source.id);
          await nodeFs.unlink(path.join(root, uploadPath)).catch(() => undefined);
          return {
            status: "skipped",
            sourceId: registered.source.id,
            message: SKIPPED_MESSAGE,
          };
        }
        db.completeStep(takeId, { step: "registered", sourceId: registered.source.id });
        return "registered";
      } finally {
        db.close();
      }
    });
    if (typeof outcome !== "string") {
      await deps.onStepCommitted?.("skipped");
    }
    return outcome;
  } catch {
    return failTake(
      openDb,
      root,
      takeId,
      uploadPath,
      "normalized",
      REGISTER_FAILED_MESSAGE,
      "register",
    );
  }
}

async function transcribeStep(
  deps: DraftJobDeps,
  input: DraftJobInput,
  openDb: (root: string) => ProjectDb,
  language: ProjectLanguage,
): Promise<"transcribed" | DraftJobResult> {
  const { root, takeId, uploadPath } = input;

  const db = openDb(root);
  let take: TakeRow | null;
  let source;
  try {
    take = db.take(takeId);
    source = take === null || take.sourceId === null ? null : db.source(take.sourceId);
  } finally {
    db.close();
  }
  if (take === null || take.uploadPath !== uploadPath || take.draftStep !== "registered") {
    return { status: "superseded" };
  }
  if (source === null) {
    return failTake(
      openDb,
      root,
      takeId,
      uploadPath,
      "normalized",
      REGISTER_FAILED_MESSAGE,
      "register",
    );
  }

  const mediaPath = source.mode === "copy" ? path.join(root, source.path) : source.path;

  let transcript: DraftTranscript;
  try {
    transcript = await deps.transcribe({ mediaPath, language });
  } catch (error) {
    const engineFailure = error instanceof AiError && error.code === "not-configured";
    const message = engineFailure ? NO_LOCAL_ENGINE_MESSAGE : TRANSCRIBE_FAILED_MESSAGE;
    return failTake(
      openDb,
      root,
      takeId,
      uploadPath,
      "registered",
      message,
      engineFailure ? "engine" : "transcribe",
    );
  }

  if (transcript.words.length === 0) {
    return failTake(
      openDb,
      root,
      takeId,
      uploadPath,
      "registered",
      NO_SPEECH_MESSAGE,
      "transcribe",
    );
  }

  const words = createTranscript(transcript.words).words;
  const storedLanguage = transcript.language ?? (language === "auto" ? "und" : language);

  const committed = await withProjectLock(root, async () => {
    const current = openDb(root);
    try {
      const row = current.take(takeId);
      if (
        row === null ||
        row.uploadPath !== uploadPath ||
        row.draftStep !== "registered"
      ) {
        return { status: "superseded" as const };
      }
      // The transcript version and the take's step commit together.
      current.recordTranscription(takeId, {
        engine: transcript.engine,
        language: storedLanguage,
        words,
      });
      return { status: "transcribed" as const };
    } finally {
      current.close();
    }
  });

  if (committed.status === "superseded") {
    return { status: "superseded" };
  }
  await deps.onStepCommitted?.("transcribed");
  if (language === "auto" && transcript.language !== "th" && transcript.language !== "en") {
    return failTake(
      openDb,
      root,
      takeId,
      uploadPath,
      "transcribed",
      DETECTION_FAILED_MESSAGE,
      "detection",
    );
  }
  return "transcribed";
}

async function applyStep(
  deps: DraftJobDeps,
  input: DraftJobInput,
  openDb: (root: string) => ProjectDb,
): Promise<DraftJobResult> {
  const { root, takeId, uploadPath } = input;

  return withProjectLock(root, async () => {
    const db = openDb(root);
    try {
      const take = db.take(takeId);
      if (
        take === null ||
        take.uploadPath !== uploadPath ||
        take.draftStep !== "transcribed"
      ) {
        return { status: "superseded" };
      }
      if (take.sourceId === null || take.draftTranscriptVersion === null) {
        return failure("transcribed", TRANSCRIBE_FAILED_MESSAGE, "transcribe");
      }
      const source = db.source(take.sourceId);
      const transcript = db.transcriptVersion(take.sourceId, take.draftTranscriptVersion);
      if (source === null || transcript === null) {
        return failure("transcribed", TRANSCRIBE_FAILED_MESSAGE, "transcribe");
      }

      const alignLanguage =
        take.language !== "auto" ? take.language : transcript.language;
      if (alignLanguage !== "th" && alignLanguage !== "en") {
        db.recordDraftError(takeId, DETECTION_FAILED_MESSAGE, "detection");
        return failure("transcribed", DETECTION_FAILED_MESSAGE, "detection");
      }

      const script = readScript(take);
      if (!script.ok) {
        db.recordDraftError(takeId, script.reason, "apply");
        return failure("transcribed", script.reason, "apply");
      }

      const words: TakeWord[] = transcript.words.map((word) => ({
        text: word.text,
        start: word.start,
        end: word.end,
      }));
      const base = {
        beats: script.beats,
        words,
        sourceSeconds: source.durationSeconds,
        language: alignLanguage,
      };

      let attempts: BuildAttemptsInput;
      const markers = db.markers(takeId);
      if (isUnmarked(markers)) {
        attempts = { ...base, unmarked: true };
      } else {
        const mapped = mapMarkerTimes(markers, take.recordedSeconds, source.durationSeconds);
        const check = attemptIntervals(mapped, source.durationSeconds);
        if (!check.ok) {
          db.recordDraftError(takeId, MARKERS_INVALID_MESSAGE, "markers");
          return failure("transcribed", MARKERS_INVALID_MESSAGE, "markers");
        }
        const intervals: MarkedInterval[] = check.intervals.map((interval, index) => ({
          beatId: mapped[index]!.beatId,
          attempt: mapped[index]!.attempt,
          start: interval.start,
          end: interval.end,
        }));
        attempts = { ...base, intervals };
      }

      let plan: DraftPlan;
      try {
        plan = planDraft(attempts);
      } catch (error) {
        const message = messageOf(error);
        db.recordDraftError(takeId, message, "apply");
        return failure("transcribed", message, "apply");
      }

      const sequenceId = db.sequenceIdForSource(source.id);
      if (sequenceId === null) {
        db.recordDraftError(takeId, REGISTER_FAILED_MESSAGE, "register");
        return failure("registered", REGISTER_FAILED_MESSAGE, "register");
      }

      const applied = db.applyDraft({
        takeId,
        sequenceId,
        expectedRevision: 0,
        transcriptVersion: transcript.version,
        steps: [
          attemptCutStep(takeId, plan.attemptRanges),
          pauseCutStep(takeId, plan.pauseRanges),
        ],
      });
      if (applied.status === 409) {
        const message = "The source has edits, so the draft was not applied.";
        db.recordDraftError(takeId, message, "apply");
        return failure("transcribed", message, "apply");
      }
      if (applied.status !== 200) {
        db.recordDraftError(takeId, applied.message, "apply");
        return failure("transcribed", applied.message, "apply");
      }

      await deps.onStepCommitted?.("drafted");
      await nodeFs.unlink(path.join(root, uploadPath)).catch(() => undefined);
      const noCuts = plan.attemptRanges.length === 0 && plan.pauseRanges.length === 0;
      return {
        status: "drafted",
        sourceId: source.id,
        firstRevision: applied.firstRevision,
        lastRevision: applied.lastRevision,
        ...(noCuts ? { message: NO_CUTS_MESSAGE } : {}),
      };
    } finally {
      db.close();
    }
  });
}

/** The one running draft per take and upload generation. */
const runningDrafts = new Map<string, Promise<JobRecord>>();

function draftKey(root: string, takeId: string, uploadPath: string): string {
  return `${path.resolve(root)}\u0000${takeId}\u0000${uploadPath}`;
}

/**
 * Starts one draft job for a take's upload generation and returns it.
 *
 * A second call for the same take and upload while the first runs returns the
 * running job instead of starting another (spec S4 "Retry").
 */
export async function startDraft(
  deps: DraftJobDeps,
  input: { root: string; takeId: string; uploadPath: string; recordedSeconds: number },
): Promise<JobRecord> {
  const key = draftKey(input.root, input.takeId, input.uploadPath);
  const running = runningDrafts.get(key);
  if (running !== undefined) {
    return running;
  }

  const created = (async () => {
    const job = await deps.registry.create("capture");
    void runDraftJob(deps, { jobId: job.id, ...input }).finally(() => {
      runningDrafts.delete(key);
    });
    return job;
  })();
  runningDrafts.set(key, created);
  try {
    return await created;
  } catch (error) {
    runningDrafts.delete(key);
    throw error;
  }
}

/** True while a draft job runs for this take and upload generation. */
export function isDraftRunning(root: string, takeId: string, uploadPath: string): boolean {
  return runningDrafts.has(draftKey(root, takeId, uploadPath));
}

/**
 * Starts a retry job for an existing take (spec S4 "Retry").
 *
 * The job resumes from the stored step after it verifies the stored artifacts.
 * It never uploads again and never duplicates a source, transcript or operation.
 */
export async function retryDraft(
  deps: DraftJobDeps,
  root: string,
  takeId: string,
): Promise<JobRecord> {
  const openDb = opened(deps);
  const take = readTake(openDb, root, takeId);
  if (take === null) {
    throw new ProjectError("not-found", `no take ${takeId}`);
  }
  return startDraft(deps, {
    root,
    takeId,
    uploadPath: take.uploadPath,
    recordedSeconds: take.recordedSeconds,
  });
}

/**
 * Builds the production draft-job deps once for every take route (spec S4).
 *
 * Both the upload route and the retry route use this factory, so the wiring
 * cannot drift between them. Tests override the pieces they fake.
 */
export function createDraftJobDeps(options: {
  registry: JobRegistry;
  env?: Readonly<Record<string, string | undefined>>;
  runNormalize?: DraftJobDeps["runNormalize"];
  register?: DraftJobDeps["register"];
  transcribe?: DraftJobDeps["transcribe"];
  probe?: MediaProbe;
  fs?: FileSystem;
  now?: () => Date;
  openDb?: (root: string) => ProjectDb;
}): DraftJobDeps {
  const env = options.env ?? process.env;
  const { registry } = options;
  return {
    registry,
    runNormalize:
      options.runNormalize ??
      ((input) =>
        runNormalizeJob(
          { registry, spawn: spawnCapture, unlink: (target) => nodeFs.unlink(target) },
          input,
        )),
    register: options.register ?? registerProjectMedia,
    transcribe: options.transcribe ?? createLocalTranscriber(env),
    probe: options.probe,
    fs: options.fs,
    now: options.now,
    openDb: options.openDb,
  };
}
