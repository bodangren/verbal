import { createHash, randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { JobRegistry } from "@verbal/core";
import { ProjectDb } from "@verbal/core/project-db";
import {
  readWavFormat,
  type SpeechSettings,
  type SpeechWord,
} from "@verbal/ai";
import { runCommand, type CommandRunner } from "@verbal/media";
import { canonicalJson } from "@verbal/storyboard/hash";
import type { SourceWord } from "@verbal/sequence";
import {
  openSpeechDatabase,
  readProjectSpeechContext,
  requireSpeechRoot,
} from "./speech-db";
import type { PreviewPlanBeatRow } from "./preview-plan";
import {
  SpeechStoreError,
  type SpeechQuotePart,
  type SpeechStore,
} from "./speech-store";

export const PREVIEW_GAP_SECONDS = 0.7;
export const PREVIEW_SAMPLE_RATE = 44100;
export const PREVIEW_TARGET_LUFS = -16;
export const PREVIEW_DURATION_TOLERANCE_SECONDS = 0.001;
export const PREVIEW_ASSET_DIR = "assets/preview";
/** A measurement at or below this value is not valid on its own: a short
 * signal never fills the ebur128 gating window, so the floor alone cannot
 * prove silence. Silence needs a silent peak too. */
export const PREVIEW_SILENCE_FLOOR_LUFS = -70;
/** A peak at or below this value is digital silence, never an audible signal. */
export const PREVIEW_SILENCE_PEAK_FLOOR_DBFS = -90;
/** The true peak of a published preview never goes above this ceiling. */
export const PREVIEW_TRUE_PEAK_CEILING_DBTP = -1;
/** The margin the cap keeps below the ceiling, so the measurement rounding cannot clip. */
export const PREVIEW_PEAK_SAFETY_DB = 0.5;
/** The rounding tolerance of the published peak check. */
export const PREVIEW_PEAK_VERIFY_TOLERANCE_DB = 0.1;
/** The loudness tolerance of a published preview in LU. */
export const PREVIEW_LOUDNESS_TOLERANCE_LU = 1;

export type PreviewJobErrorCode =
  | "empty-script"
  | "speech-not-ready"
  | "stale-preview-script"
  | "invalid-state"
  | "duration-changed"
  | "missing-beat"
  | "loudness-unmeasured"
  | "loudness-off-target"
  | "peak-clip"
  | "preview-failed";

export class PreviewJobError extends Error {
  readonly code: PreviewJobErrorCode;
  readonly status: number;

  constructor(code: PreviewJobErrorCode, message: string, status: number) {
    super(message);
    this.name = "PreviewJobError";
    this.code = code;
    this.status = status;
  }
}

export type PreviewBuildRequest = {
  root: string;
  quoteId: string | null;
  language: "th" | "en";
  scriptRevision: string;
  settings?: Partial<SpeechSettings>;
  beats: { beatId: string; text: string; settings?: Partial<SpeechSettings> }[];
  requestKeys: string[];
  parts: SpeechQuotePart[];
  beatRows: PreviewPlanBeatRow[];
};

export type PreviewBuildStarter = (input: PreviewBuildRequest) => Promise<{
  jobId: string;
  run: Promise<void>;
}>;

export type PreviewJobResult = {
  sourceId: string;
  sequenceId: string;
  transcriptVersion: number;
  /** The speech model this build is bound to. */
  model: string;
  /** The integrated loudness of the published preview; null for digital silence. */
  loudnessLufs: number | null;
  /** True when the peak cap held the gain below the target loudness. */
  loudnessCapped: boolean;
  /**
   * How the published loudness was decided. `short` means the signal was too
   * short to gate, so a peak-based gain under the ceiling was applied instead
   * of a loudness-based one. The target loudness was not reached then.
   */
  loudnessKind: "measured" | "silent" | "short";
};

export type PreviewCommandRunner = CommandRunner;

export type PreviewJobDeps = {
  registry: JobRegistry;
  root: string;
  store: SpeechStore;
  providerId: "minimax" | "fake";
  runner?: PreviewCommandRunner;
  clock?: () => Date;
};

export type PreviewJoinPart = {
  data: Uint8Array;
  durationSeconds: number;
  words: readonly SpeechWord[];
};

export type PreviewJoin = {
  data: Uint8Array;
  offsetsSamples: number[];
  totalSamples: number;
};

function sha256(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

function isHexHash(value: string): boolean {
  return /^[0-9a-f]{64}$/.test(value);
}

/** The PCM payload of one 44.1 kHz mono 16-bit WAV. */
function readPcm16Mono(data: Uint8Array): Int16Array {
  const format = readWavFormat(data);
  if (
    format === null ||
    format.audioFormat !== 1 ||
    format.channels !== 1 ||
    format.sampleRate !== PREVIEW_SAMPLE_RATE ||
    format.bitsPerSample !== 16
  ) {
    throw new PreviewJobError(
      "invalid-state",
      "Speech audio must be 44,100 Hz mono 16-bit WAV.",
      409,
    );
  }
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  let offset = 12;
  while (offset + 8 <= data.length) {
    const id = String.fromCharCode(...data.subarray(offset, offset + 4));
    if (id === "data") {
      const start = offset + 8;
      if ((data.length - start) % 2 !== 0) {
        throw new PreviewJobError("invalid-state", "Speech audio has an odd sample count.", 409);
      }
      const count = (data.length - start) / 2;
      const samples = new Int16Array(count);
      for (let index = 0; index < count; index += 1) {
        samples[index] = view.getInt16(start + index * 2, true);
      }
      return samples;
    }
    offset += 8 + view.getUint32(offset + 4, true) + (view.getUint32(offset + 4, true) % 2);
  }
  throw new PreviewJobError("invalid-state", "Speech audio has no data chunk.", 409);
}

function wavFromSamples(samples: Int16Array): Uint8Array {
  const dataSize = samples.length * 2;
  const bytes = new Uint8Array(44 + dataSize);
  const view = new DataView(bytes.buffer);
  for (const [offset, text] of [
    [0, "RIFF"],
    [8, "WAVE"],
    [12, "fmt "],
    [36, "data"],
  ] as const) {
    for (let index = 0; index < text.length; index += 1) {
      bytes[offset + index] = text.charCodeAt(index);
    }
  }
  view.setUint32(4, 36 + dataSize, true);
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, PREVIEW_SAMPLE_RATE, true);
  view.setUint32(28, PREVIEW_SAMPLE_RATE * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  view.setUint32(40, dataSize, true);
  samples.forEach((sample, index) => view.setInt16(44 + index * 2, sample, true));
  return bytes;
}

/** Joins beats in order with a sample-exact 0.7 s silence between them. */
export function joinPreviewAudio(parts: readonly PreviewJoinPart[]): PreviewJoin {
  if (parts.length === 0) {
    throw new PreviewJobError("empty-script", "The preview has no beats to join.", 422);
  }
  const gapSamples = Math.round(PREVIEW_GAP_SECONDS * PREVIEW_SAMPLE_RATE);
  const decoded = parts.map((part) => {
    const samples = readPcm16Mono(part.data);
    const fromDuration = Math.round(part.durationSeconds * PREVIEW_SAMPLE_RATE);
    if (Math.abs(samples.length - fromDuration) > 1) {
      throw new PreviewJobError(
        "invalid-state",
        "A speech asset's duration does not match its decoded samples.",
        409,
      );
    }
    return samples;
  });
  const offsetsSamples: number[] = [];
  let total = 0;
  for (const samples of decoded) {
    offsetsSamples.push(total);
    total += samples.length + gapSamples;
  }
  total -= gapSamples;
  const joined = new Int16Array(total);
  let cursor = 0;
  decoded.forEach((samples, index) => {
    if (index > 0) {
      cursor += gapSamples;
    }
    joined.set(samples, cursor);
    cursor += samples.length;
  });
  return { data: wavFromSamples(joined), offsetsSamples, totalSamples: total };
}

/** Shifts provider word times onto the sample-exact beat offsets. */
export function shiftedPreviewWords(
  parts: readonly { words: readonly SpeechWord[]; startSeconds: number }[],
): SourceWord[] {
  const words: SourceWord[] = [];
  parts.forEach((part) => {
    part.words.forEach((word) => {
      words.push({
        id: `preview:w${words.length}`,
        text: word.text,
        start: Number((word.startSeconds + part.startSeconds).toFixed(6)),
        end: Number((word.endSeconds + part.startSeconds).toFixed(6)),
      });
    });
  });
  return words;
}

/** The argv that measures the integrated loudness and the true peak. */
export function buildMeasureLoudnessArgs(inputPath: string): string[] {
  return [
    "-hide_banner",
    "-nostats",
    "-i",
    inputPath,
    "-af",
    "ebur128=peak=true",
    "-f",
    "null",
    "-",
  ];
}

/** The argv that applies one gain, with no limiter or compressor. */
export function buildGainArgs(inputPath: string, outputPath: string, gainDb: number): string[] {
  if (!Number.isFinite(gainDb)) {
    throw new PreviewJobError("invalid-state", "The loudness gain is not finite.", 409);
  }
  return [
    "-v",
    "error",
    "-y",
    "-i",
    inputPath,
    "-af",
    `volume=${gainDb}dB`,
    "-ar",
    String(PREVIEW_SAMPLE_RATE),
    "-ac",
    "1",
    "-c:a",
    "pcm_s16le",
    outputPath,
  ];
}

function parseIntegratedValue(stderr: string): number | null {
  const match = /Integrated loudness:[\s\S]*?I:\s*(-?\d+(?:\.\d+)?|-inf)\s*LUFS/i.exec(stderr);
  if (match === null) return null;
  return match[1] === "-inf" ? Number.NEGATIVE_INFINITY : Number(match[1]);
}

function parseTruePeakValue(stderr: string): number | null {
  const match = /True peak:[\s\S]*?Peak:\s*(-?\d+(?:\.\d+)?|-inf)\s*dBFS/i.exec(stderr);
  if (match === null) return null;
  return match[1] === "-inf" ? Number.NEGATIVE_INFINITY : Number(match[1]);
}

/** Parses the integrated LUFS value from ebur128's summary. */
export function parseIntegratedLoudness(stderr: string): number | null {
  const value = parseIntegratedValue(stderr);
  return value === null || !Number.isFinite(value) ? null : value;
}

/** One loudness reading of a preview file. */
export type PreviewLoudnessReading = {
  /**
   * `measured` is a finite loudness, `silent` is proven digital silence,
   * `short` is an audible signal with no valid integrated loudness (too
   * short to gate), `unmeasured` is a failure.
   */
  kind: "measured" | "silent" | "short" | "unmeasured";
  integratedLufs: number | null;
  truePeakDbtp: number | null;
};

/**
 * Reads one ebur128 summary.
 *
 * Digital silence is a valid measurement, but only with a silent peak: a
 * short audible signal never fills the gating window and can read at or
 * below the floor. That signal is `short`, not silence, and a missing
 * summary or a missing peak proof is a measurement failure, never a zero gain.
 */
export function parseLoudnessSummary(stderr: string): PreviewLoudnessReading {
  const integrated = parseIntegratedValue(stderr);
  if (integrated === null) {
    return { kind: "unmeasured", integratedLufs: null, truePeakDbtp: null };
  }
  const truePeakDbtp = parseTruePeakValue(stderr);
  if (!Number.isFinite(integrated) || integrated <= PREVIEW_SILENCE_FLOOR_LUFS) {
    if (peakIsSilent(truePeakDbtp)) {
      return {
        kind: "silent",
        integratedLufs: Number.isFinite(integrated) ? integrated : null,
        truePeakDbtp,
      };
    }
    if (peakIsAudible(truePeakDbtp)) {
      return { kind: "short", integratedLufs: null, truePeakDbtp };
    }
    return { kind: "unmeasured", integratedLufs: null, truePeakDbtp };
  }
  return { kind: "measured", integratedLufs: integrated, truePeakDbtp };
}

/** True when the peak proves digital silence. */
function peakIsSilent(truePeakDbtp: number | null): boolean {
  return (
    truePeakDbtp !== null &&
    (truePeakDbtp === Number.NEGATIVE_INFINITY ||
      truePeakDbtp <= PREVIEW_SILENCE_PEAK_FLOOR_DBFS)
  );
}

/** True when the peak proves an audible signal. */
function peakIsAudible(truePeakDbtp: number | null): boolean {
  return (
    truePeakDbtp !== null &&
    Number.isFinite(truePeakDbtp) &&
    truePeakDbtp > PREVIEW_SILENCE_PEAK_FLOOR_DBFS
  );
}

/**
 * The peak-based gain for a signal that is too short to gate.
 *
 * The true peak lands on the ceiling minus the safety margin. A missing peak
 * cannot base a gain, so it fails with a creator-readable message.
 */
export function peakGainDb(truePeakDbtp: number | null): number {
  if (truePeakDbtp === null || !Number.isFinite(truePeakDbtp)) {
    throw new PreviewJobError(
      "loudness-unmeasured",
      "The preview is too short to measure its loudness.",
      409,
    );
  }
  return PREVIEW_TRUE_PEAK_CEILING_DBTP - PREVIEW_PEAK_SAFETY_DB - truePeakDbtp;
}

/** The gain that reaches the target loudness. */
export function gainDbForTarget(measuredLufs: number, target = PREVIEW_TARGET_LUFS): number {
  if (!Number.isFinite(measuredLufs)) {
    throw new PreviewJobError("invalid-state", "The loudness gain is not finite.", 409);
  }
  return target - measuredLufs;
}

/**
 * The gain that keeps the true peak at or below the ceiling.
 *
 * A missing peak is treated as a full-scale peak, so an unknown peak never
 * raises the level. A silent file cannot clip and keeps its gain.
 */
export function cappedGainDb(
  desiredGainDb: number,
  truePeakDbtp: number | null,
  ceilingDb = PREVIEW_TRUE_PEAK_CEILING_DBTP,
): number {
  if (!Number.isFinite(desiredGainDb)) {
    throw new PreviewJobError("invalid-state", "The loudness gain is not finite.", 409);
  }
  if (truePeakDbtp !== null && Number.isFinite(truePeakDbtp)) {
    return Math.min(desiredGainDb, ceilingDb - PREVIEW_PEAK_SAFETY_DB - truePeakDbtp);
  }
  if (truePeakDbtp === Number.NEGATIVE_INFINITY) return desiredGainDb;
  return Math.min(desiredGainDb, ceilingDb - PREVIEW_PEAK_SAFETY_DB);
}

/** Refuses a normalized file whose duration moved beyond the word-timing budget. */
export function checkNormalizedDuration(
  beforeSeconds: number,
  afterSeconds: number,
): void {
  if (!Number.isFinite(beforeSeconds) || !Number.isFinite(afterSeconds)) {
    throw new PreviewJobError(
      "duration-changed",
      "The normalized preview has no measurable duration.",
      409,
    );
  }
  if (Math.abs(afterSeconds - beforeSeconds) > PREVIEW_DURATION_TOLERANCE_SECONDS) {
    throw new PreviewJobError(
      "duration-changed",
      "Normalization changed the preview duration by more than one millisecond.",
      409,
    );
  }
}

export type PreviewIdentityInput = {
  scriptRevision: string;
  settingsHash: string;
  orderedKeysHash: string;
  beatKeysHash: string;
  bytesHash: string;
  timingHash: string;
};

export function previewIdentity(input: PreviewIdentityInput): string {
  return sha256(
    `preview-v2\n${input.scriptRevision}${input.settingsHash}${input.orderedKeysHash}${input.beatKeysHash}${input.bytesHash}${input.timingHash}`,
  );
}

export function previewTimingHash(words: readonly SourceWord[]): string {
  return sha256(canonicalJson(words));
}

function orderedKeysHash(keys: readonly string[]): string {
  return sha256(canonicalJson([...keys]));
}

function beatKeysHash(rows: readonly PreviewPlanBeatRow[]): string {
  return sha256(canonicalJson(rows.map((row) => [row.beatId, row.requestKey])));
}

async function writePreviewAsset(
  root: string,
  data: Uint8Array,
  bytesHash: string,
  temps: string[],
): Promise<string> {
  if (!isHexHash(bytesHash)) {
    throw new PreviewJobError("invalid-state", "The preview bytes hash is invalid.", 409);
  }
  const relative = path.posix.join(PREVIEW_ASSET_DIR, `${bytesHash}.wav`);
  const directory = path.resolve(root, PREVIEW_ASSET_DIR);
  const target = path.resolve(root, relative);
  if (!target.startsWith(`${directory}${path.sep}`)) {
    throw new PreviewJobError("invalid-state", "The preview asset path leaves the project.", 409);
  }
  await fs.mkdir(directory, { recursive: true });
  const partial = path.join(directory, `.${bytesHash}.${randomUUID()}.part`);
  temps.push(partial);
  try {
    const handle = await fs.open(partial, "w");
    try {
      await handle.writeFile(data);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await fs.rename(partial, target);
  } catch (error) {
    await fs.unlink(partial).catch(() => undefined);
    throw error;
  }
  return relative;
}

type PublicationCheck = {
  projectId: string;
  voiceId: string;
  scriptRevision: string;
  settingsHash: string;
  snapshotJson: string;
  quoteId: string | null;
  providerId: "minimax" | "fake";
  /** The model this build is bound to: its own quote or its own ready parts. */
  model: string;
  orderedKeysHash: string;
  beatRows: readonly PreviewPlanBeatRow[];
  /** The pointer row read when the job started. */
  pointerAtStart: string | null;
};

function stale(message: string): PreviewJobError {
  return new PreviewJobError("stale-preview-script", message, 409);
}

/** The identity of the pointer row, so two reads can be compared. */
function pointerFingerprint(db: DatabaseSync, projectId: string): string | null {
  const row = db.prepare("SELECT * FROM preview_sources WHERE project_id = ?").get(projectId) as
    | Record<string, unknown>
    | undefined;
  return row === undefined ? null : canonicalJson(row);
}

/**
 * The model of the ready parts, checked against the quote of this build.
 *
 * The model never comes from another quote in the database.
 */
function boundModel(
  db: DatabaseSync,
  requestKeys: readonly string[],
  quoteId: string | null,
): string {
  const models = new Set<string>();
  for (const requestKey of requestKeys) {
    const row = db
      .prepare("SELECT model FROM speech_requests WHERE request_key = ?")
      .get(requestKey) as
      | { model: string }
      | undefined;
    if (row !== undefined && typeof row.model === "string") models.add(row.model);
  }
  if (models.size !== 1) {
    throw stale("The preview parts changed. Make a new quote.");
  }
  const model = [...models][0]!;
  if (quoteId !== null) {
    const quote = db.prepare("SELECT model FROM speech_quotes WHERE id = ?").get(quoteId) as
      | { model: string }
      | undefined;
    if (quote === undefined || quote.model !== model) {
      throw stale("The preview quote changed. Make a new quote.");
    }
  }
  return model;
}

function publicationValidator(check: PublicationCheck): (db: DatabaseSync) => void {
  return (db) => {
    const project = db.prepare("SELECT voice_id FROM project").get() as
      | { voice_id: string | null }
      | undefined;
    if (project === undefined || project.voice_id !== check.voiceId) {
      throw stale("The project voice changed. Make a new preview.");
    }
    const editor = db
      .prepare("SELECT script_revision, settings_hash, snapshot_json FROM editor_scripts WHERE project_id = ?")
      .get(check.projectId) as
      | { script_revision: string; settings_hash: string; snapshot_json: string }
      | undefined;
    if (
      editor === undefined ||
      editor.script_revision !== check.scriptRevision ||
      editor.settings_hash !== check.settingsHash ||
      editor.snapshot_json !== check.snapshotJson
    ) {
      throw stale("The script changed while the preview was building.");
    }
    if (check.quoteId !== null) {
      const quote = db
        .prepare(
          "SELECT voice_id, script_revision, settings_hash, ordered_keys_hash, pricing_revision, model FROM speech_quotes WHERE id = ?",
        )
        .get(check.quoteId) as
        | {
            voice_id: string;
            script_revision: string | null;
            settings_hash: string | null;
            ordered_keys_hash: string;
            pricing_revision: number;
            model: string;
          }
        | undefined;
      if (
        quote === undefined ||
        quote.voice_id !== check.voiceId ||
        quote.script_revision !== check.scriptRevision ||
        quote.settings_hash !== check.settingsHash ||
        quote.ordered_keys_hash !== check.orderedKeysHash ||
        quote.model !== check.model
      ) {
        throw stale("The preview quote changed. Make a new quote.");
      }
      const keys = db
        .prepare("SELECT request_key FROM speech_quote_beats WHERE quote_id = ? ORDER BY ordinal")
        .all(check.quoteId) as { request_key: string }[];
      if (
        keys.length !== check.beatRows.length ||
        keys.some((row, index) => row.request_key !== check.beatRows[index]?.requestKey)
      ) {
        throw stale("The preview beats changed. Make a new quote.");
      }
      if (check.providerId === "minimax") {
        const pricing = db
          .prepare("SELECT revision FROM speech_pricing WHERE model = ?")
          .get(check.model) as { revision: number } | undefined;
        if (pricing === undefined) {
          throw stale("The owner pricing changed. Make a new preview.");
        }
      }
    }
    if (pointerFingerprint(db, check.projectId) !== check.pointerAtStart) {
      throw stale("A newer preview was published while this job was running.");
    }
  };
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Runs one local preview build. No provider call is made on this path. */
export async function runPreviewJob(
  deps: PreviewJobDeps,
  input: { jobId: string; request: PreviewBuildRequest },
): Promise<void> {
  const { registry, root, store, providerId } = deps;
  const runner = deps.runner ?? runCommand;
  const clock = deps.clock ?? (() => new Date());
  const { jobId, request } = input;
  const signal = registry.signalOf(jobId);
  const stop = async (): Promise<void> => {
    await registry.cancel(jobId).catch(() => undefined);
  };
  const tempFiles: string[] = [];

  try {
    if (signal === undefined) throw new Error(`job ${jobId} has no abort signal`);
    await registry.start(jobId);
    const safeRoot = requireSpeechRoot(root);
    const storeContext = store.previewBuildContext({
      language: request.language,
      scriptRevision: request.scriptRevision,
      beats: request.beats,
      quoteId: request.quoteId,
      ...(request.settings === undefined ? {} : { settings: request.settings }),
    });
    if (
      storeContext.requestKeys.length !== request.requestKeys.length ||
      storeContext.requestKeys.some((key, index) => key !== request.requestKeys[index])
    ) {
      throw stale("The preview request keys changed. Make a new quote.");
    }

    const db = openSpeechDatabase(safeRoot);
    let projectId: string;
    let voiceId: string;
    let settingsHash: string;
    let snapshotJson: string;
    let pointerAtStart: string | null;
    let model: string;
    try {
      const project = readProjectSpeechContext(db);
      projectId = project.id;
      if (project.voiceId === null) throw stale("Set the project voice first.");
      voiceId = project.voiceId;
      const editor = db
        .prepare("SELECT settings_hash, snapshot_json FROM editor_scripts WHERE project_id = ?")
        .get(project.id) as { settings_hash: string; snapshot_json: string } | undefined;
      if (editor === undefined) throw stale("The script changed while the preview was building.");
      settingsHash = editor.settings_hash;
      snapshotJson = editor.snapshot_json;
      pointerAtStart = pointerFingerprint(db, project.id);
      model = boundModel(db, storeContext.requestKeys, request.quoteId);
    } finally {
      db.close();
    }

    const ready = store.readyPartsForBuild(storeContext.requestKeys);
    const byKey = new Map(ready.map((part) => [part.requestKey, part]));
    const beatParts = storeContext.beatRows.map((row) => {
      const part = byKey.get(row.requestKey);
      if (part === undefined) {
        throw new SpeechStoreError(
          "speech-not-ready",
          `The speech request ${row.requestKey} is not ready. Make a new quote.`,
          409,
        );
      }
      return { data: part.data, durationSeconds: part.durationSeconds, words: part.words };
    });
    if (beatParts.length === 0) {
      throw new SpeechStoreError("empty-script", "The script has no beats to speak.", 422);
    }

    await registry.progress(jobId, 0.1, "joining beats");
    if (signal.aborted) {
      await stop();
      return;
    }
    const joined = joinPreviewAudio(beatParts);
    const words = shiftedPreviewWords(
      beatParts.map((part, index) => ({
        words: part.words,
        startSeconds: (joined.offsetsSamples[index] ?? 0) / PREVIEW_SAMPLE_RATE,
      })),
    );
    const bytesHash = sha256(joined.data);
    const relativeJoined = path.posix.join(
      PREVIEW_ASSET_DIR,
      `.${bytesHash}.${randomUUID()}.joined.wav`,
    );
    const joinedPath = path.resolve(safeRoot, relativeJoined);
    const directory = path.resolve(safeRoot, PREVIEW_ASSET_DIR);
    if (!joinedPath.startsWith(`${directory}${path.sep}`)) {
      throw new PreviewJobError("invalid-state", "The preview path leaves the project.", 409);
    }
    await fs.mkdir(directory, { recursive: true });
    tempFiles.push(joinedPath);
    await fs.writeFile(joinedPath, joined.data);

    await registry.progress(jobId, 0.4, "measuring loudness");
    if (signal.aborted) {
      await stop();
      return;
    }
    const loudness = parseLoudnessSummary(
      (await runner("ffmpeg", buildMeasureLoudnessArgs(joinedPath))).stderr,
    );
    if (loudness.kind === "unmeasured") {
      throw new PreviewJobError(
        "loudness-unmeasured",
        "The preview loudness could not be measured.",
        409,
      );
    }
    let desiredGainDb: number;
    let gainDb: number;
    let shortPreview = false;
    if (loudness.kind === "silent") {
      desiredGainDb = 0;
      gainDb = 0;
    } else if (loudness.kind === "short") {
      // Too short to gate, but audible: a peak-based gain under the ceiling.
      shortPreview = true;
      desiredGainDb = peakGainDb(loudness.truePeakDbtp);
      gainDb = desiredGainDb;
    } else {
      desiredGainDb = gainDbForTarget(loudness.integratedLufs ?? 0);
      gainDb = cappedGainDb(desiredGainDb, loudness.truePeakDbtp);
    }
    const capped = shortPreview || gainDb < desiredGainDb;

    await registry.progress(jobId, 0.6, "applying gain");
    if (signal.aborted) {
      await stop();
      return;
    }
    const relativeNormalized = path.posix.join(
      PREVIEW_ASSET_DIR,
      `.${bytesHash}.${randomUUID()}.normalized.wav`,
    );
    const normalizedPath = path.resolve(safeRoot, relativeNormalized);
    if (!normalizedPath.startsWith(`${directory}${path.sep}`)) {
      throw new PreviewJobError("invalid-state", "The preview path leaves the project.", 409);
    }
    tempFiles.push(normalizedPath);
    await runner("ffmpeg", buildGainArgs(joinedPath, normalizedPath, gainDb));
    const normalized = readPcm16Mono(new Uint8Array(await fs.readFile(normalizedPath)));
    checkNormalizedDuration(
      joined.totalSamples / PREVIEW_SAMPLE_RATE,
      normalized.length / PREVIEW_SAMPLE_RATE,
    );

    await registry.progress(jobId, 0.7, "checking loudness");
    if (signal.aborted) {
      await stop();
      return;
    }
    const final = parseLoudnessSummary(
      (await runner("ffmpeg", buildMeasureLoudnessArgs(normalizedPath))).stderr,
    );
    if (final.kind === "unmeasured") {
      throw new PreviewJobError(
        "loudness-unmeasured",
        "The normalized preview loudness could not be measured.",
        409,
      );
    }
    // Publication needs a proven peak: a finite loudness with no peak
    // measurement cannot promise the ceiling. Proven silence stays allowed.
    if (
      final.kind !== "silent" &&
      (final.truePeakDbtp === null || !Number.isFinite(final.truePeakDbtp))
    ) {
      throw new PreviewJobError(
        "loudness-unmeasured",
        "The normalized preview peak could not be measured.",
        409,
      );
    }
    if (
      final.truePeakDbtp !== null &&
      Number.isFinite(final.truePeakDbtp) &&
      final.truePeakDbtp > PREVIEW_TRUE_PEAK_CEILING_DBTP + PREVIEW_PEAK_VERIFY_TOLERANCE_DB
    ) {
      throw new PreviewJobError(
        "peak-clip",
        "The normalized preview peak is above the -1 dBTP ceiling.",
        409,
      );
    }
    const silentPreview = loudness.kind === "silent" && final.kind === "silent";
    if (!capped && !silentPreview) {
      if (
        final.kind !== "measured" ||
        Math.abs((final.integratedLufs ?? 0) - PREVIEW_TARGET_LUFS) > PREVIEW_LOUDNESS_TOLERANCE_LU
      ) {
        throw new PreviewJobError(
          "loudness-off-target",
          "The normalized preview is not within one LU of -16 LUFS.",
          409,
        );
      }
    }

    await registry.progress(jobId, 0.8, "saving preview");
    if (signal.aborted) {
      await stop();
      return;
    }
    const normalizedBytes = new Uint8Array(await fs.readFile(normalizedPath));
    const finalBytesHash = sha256(normalizedBytes);
    const finalWordsHash = previewTimingHash(words);
    const identity = previewIdentity({
      scriptRevision: request.scriptRevision,
      settingsHash,
      orderedKeysHash: orderedKeysHash(storeContext.requestKeys),
      beatKeysHash: beatKeysHash(storeContext.beatRows),
      bytesHash: finalBytesHash,
      timingHash: finalWordsHash,
    });
    const relativeAsset = await writePreviewAsset(
      safeRoot,
      normalizedBytes,
      finalBytesHash,
      tempFiles,
    );
    const info = await fs.stat(path.resolve(safeRoot, relativeAsset));

    await registry.progress(jobId, 0.9, "publishing preview");
    if (signal.aborted) {
      await stop();
      return;
    }
    if (!registry.beginPublish(jobId)) {
      return;
    }
    const dbWrite = ProjectDb.open(safeRoot);
    let published;
    try {
      published = dbWrite.publishPreview(
        {
          pointer: {
            sourceId: "",
            sequenceId: "",
            transcriptVersion: 1,
            scriptRevision: request.scriptRevision,
            settingsHash,
            orderedKeysHash: orderedKeysHash(storeContext.requestKeys),
            beatKeysHash: beatKeysHash(storeContext.beatRows),
            bytesHash: finalBytesHash,
            timingHash: finalWordsHash,
            previewIdentity: identity,
            snapshotJson,
          },
          mediaHash: finalBytesHash,
          path: relativeAsset,
          sizeBytes: info.size,
          mtimeMs: Math.round(info.mtimeMs),
          durationSeconds: normalized.length / PREVIEW_SAMPLE_RATE,
          engine: providerId === "minimax" ? "minimax-t2a-v2" : "fake-t2a",
          language: request.language,
          words,
          validate: publicationValidator({
            projectId,
            voiceId,
            scriptRevision: request.scriptRevision,
            settingsHash,
            snapshotJson,
            quoteId: request.quoteId,
            providerId,
            model,
            orderedKeysHash: orderedKeysHash(storeContext.requestKeys),
            beatRows: storeContext.beatRows,
            pointerAtStart,
          }),
        },
        clock,
      );
    } finally {
      dbWrite.close();
      registry.endPublish(jobId);
    }

    await registry.complete(jobId, {
      sourceId: published.source.id,
      sequenceId: published.sequenceId,
      transcriptVersion: published.transcriptVersion,
      model,
      loudnessLufs: final.kind === "measured" ? final.integratedLufs : null,
      loudnessCapped: capped,
      loudnessKind: shortPreview ? "short" : silentPreview ? "silent" : "measured",
    } satisfies PreviewJobResult);
  } catch (error) {
    if (error instanceof SpeechStoreError || error instanceof PreviewJobError) {
      await registry.fail(jobId, `${error.code}: ${messageOf(error)}`).catch(() => undefined);
      return;
    }
    await registry.fail(jobId, messageOf(error)).catch(() => undefined);
  } finally {
    await Promise.all(tempFiles.map((file) => fs.unlink(file).catch(() => undefined)));
  }
}

/** Creates one preview job in the registry and returns its awaited run. */
export async function startPreviewBuild(
  input: PreviewJobDeps & { request: PreviewBuildRequest },
): Promise<{ jobId: string; run: Promise<void> }> {
  const { registry, root, store, providerId, runner, clock } = input;
  const job = await registry.create("preview");
  return {
    jobId: job.id,
    run: runPreviewJob(
      { registry, root, store, providerId, ...(runner === undefined ? {} : { runner }), ...(clock === undefined ? {} : { clock }) },
      { jobId: job.id, request: input.request },
    ),
  };
}
