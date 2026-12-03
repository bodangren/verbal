import { createHash, randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import type { JobRegistry } from "@verbal/core";
import { resolveInsideProject } from "@verbal/core";
import { ProjectDb } from "@verbal/core/project-db";
import type { SpeechWord } from "@verbal/ai";
import type { SourceWord } from "@verbal/sequence";
import { canonicalJson } from "@verbal/storyboard/hash";
import { runCommand, type CommandRunner } from "@verbal/media";
import { parseLoudnessSummary } from "./preview-job";
import {
  inTransaction,
  openSpeechDatabase,
  requireSpeechRoot,
  speechAssetRelativePath,
  SPEECH_ASSET_DIR,
} from "./speech-db";
import { SpeechStoreError, type HearPreparation, type SpeechStore } from "./speech-store";

/** The matched clip format: the export's audio format. */
export const HEAR_SAMPLE_RATE = 48000;
export const HEAR_CHANNELS = 2;
/** Kept source measured on each side of the targets, clamped to the source. */
export const HEAR_SURROUND_SECONDS = 10;
/** Room-tone search reaches this far on each side of the targets. */
export const HEAR_ROOM_SEARCH_SECONDS = 5;
/** One room-tone candidate window. */
export const HEAR_ROOM_WINDOW_SECONDS = 0.5;
/** Candidate windows start every 0.1 s. */
export const HEAR_ROOM_HOP_SECONDS = 0.1;
/** A candidate window must stay below this RMS. */
export const HEAR_ROOM_FLOOR_DBFS = -45;
/** A fade inside the clip, each side. */
export const HEAR_FADE_SECONDS = 0.02;
/** The true peak of a matched clip never goes above this ceiling. */
export const HEAR_TRUE_PEAK_CEILING_DBTP = -1;
/** The speech gain stays inside this clamp. */
export const HEAR_MAX_GAIN_DB = 12;
/** The room bed is lowered to at most this gain before the speech follows. */
export const HEAR_MIN_ROOM_GAIN_DB = -24;
/** A matched clip longer than this refuses Hear and Insert; the cache is kept. */
export const HEAR_MAX_CLIP_SECONDS = 10;
/** A Hear record stays usable for 30 minutes and the current sequence revision. */
export const HEAR_RECORD_TTL_MS = 30 * 60 * 1000;
/** A rendered clip whose duration moves beyond this budget refuses publication. */
export const HEAR_DURATION_TOLERANCE_SECONDS = 0.001;

function sha256(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

/** True for a lowercase sha256. */
function isHexHash(value: string): boolean {
  return /^[0-9a-f]{64}$/.test(value);
}

/** Seconds with six decimals; avoids locale and exponent formatting in argv. */
function seconds(value: number): string {
  return value.toFixed(6);
}

export type HearJobErrorCode =
  | "speech-not-ready"
  | "stale-transcript"
  | "stale-revision"
  | "limit-duration"
  | "stale-hear"
  | "hear-failed";

export class HearJobError extends Error {
  readonly code: HearJobErrorCode;
  readonly status: number;

  constructor(code: HearJobErrorCode, message: string, status: number) {
    super(message);
    this.name = "HearJobError";
    this.code = code;
    this.status = status;
  }
}

/** The sha256 of the exact text that will be spoken. */
export function textHashFor(text: string): string {
  return sha256(text);
}

/** The sha256 of the resolved settings JSON. */
export function settingsHashFor(settingsJson: string): string {
  return sha256(settingsJson);
}

/** The user sentence when the provider clip runs longer than 10 s. */
export function hearDurationSentence(durationSeconds: number): string {
  return `This clip is ${durationSeconds.toFixed(1)} s. Shorten the text to 10 s or less.`;
}

/**
 * The speech gain in dB: the surround level minus the clip level, clamped to
 * ±12 dB. A non-finite clip measurement cannot base a gain, so it uses 0 dB.
 * A non-finite surround level also uses 0 dB. The clamp never raises the clip
 * above the surround level.
 */
export function clampSpeechGainDb(surroundLufs: number, clipLufs: number): number {
  if (!Number.isFinite(clipLufs) || !Number.isFinite(surroundLufs)) return 0;
  return Math.min(HEAR_MAX_GAIN_DB, Math.max(-HEAR_MAX_GAIN_DB, surroundLufs - clipLufs));
}

/**
 * The surround level in dB: the mean of the available sides. A missing, NaN
 * or negative-infinity side is unavailable and the other side is used. When
 * both sides are unavailable the whole source is used. When that also fails
 * the clip level is the surround level, so the gain is 0 dB.
 */
export function resolveSurroundLoudness(
  beforeLufs: number | null,
  afterLufs: number | null,
  wholeLufs: number | null,
  clipLufs: number,
): number {
  const sides = [beforeLufs, afterLufs].filter(
    (level): level is number => level !== null && Number.isFinite(level),
  );
  if (sides.length > 0) {
    return sides.reduce((sum, level) => sum + level, 0) / sides.length;
  }
  if (wholeLufs !== null && Number.isFinite(wholeLufs)) return wholeLufs;
  return clipLufs;
}

export function intersectAudioRanges(
  start: number,
  end: number,
  keptRanges: readonly { inSeconds: number; outSeconds: number }[],
  excludedRanges: readonly { inSeconds: number; outSeconds: number }[] = [],
): { start: number; duration: number }[] {
  const pieces: { start: number; end: number }[] = [];
  for (const kept of keptRanges) {
    let intervals = [{ start: Math.max(start, kept.inSeconds), end: Math.min(end, kept.outSeconds) }];
    for (const excluded of excludedRanges) {
      intervals = intervals.flatMap((interval) => {
        if (excluded.outSeconds <= interval.start || excluded.inSeconds >= interval.end) return [interval];
        const result: { start: number; end: number }[] = [];
        if (excluded.inSeconds > interval.start) result.push({ start: interval.start, end: excluded.inSeconds });
        if (excluded.outSeconds < interval.end) result.push({ start: excluded.outSeconds, end: interval.end });
        return result;
      });
    }
    pieces.push(...intervals.filter((interval) => interval.end > interval.start));
  }
  return pieces.map((piece) => ({ start: piece.start, duration: piece.end - piece.start }));
}

/**
 * The fade inside one clip: half its duration, capped at 20 ms per side.
 */
export function fadeForDuration(durationSeconds: number): {
  fadeInSeconds: number;
  fadeOutSeconds: number;
} {
  if (!(durationSeconds > 0)) return { fadeInSeconds: 0, fadeOutSeconds: 0 };
  if (durationSeconds < 0.04) return { fadeInSeconds: 0, fadeOutSeconds: 0 };
  const fade = Math.min(HEAR_FADE_SECONDS, durationSeconds / 2);
  return { fadeInSeconds: fade, fadeOutSeconds: fade };
}

/** The argv that measures integrated loudness and true peak, on an optional segment. */
export function buildLoudnessArgs(
  inputPath: string,
  startSeconds?: number,
  durationSeconds?: number,
): string[] {
  const args = ["-hide_banner", "-nostats"];
  if (startSeconds !== undefined) args.push("-ss", seconds(startSeconds));
  if (durationSeconds !== undefined) args.push("-t", seconds(durationSeconds));
  return [...args, "-i", inputPath, "-af", "ebur128=peak=true", "-f", "null", "-"];
}

/** The argv that measures one integrated LUFS value across joined kept ranges. */
export function buildKeptLoudnessArgs(
  inputPath: string,
  ranges: readonly { start: number; duration: number }[],
): string[] {
  if (ranges.length === 0) throw new Error("at least one kept audio range is required");
  const parts = ranges.map((range, index) => {
    const end = range.start + range.duration;
    if (
      !Number.isFinite(range.start) ||
      !Number.isFinite(end) ||
      range.start < 0 ||
      range.duration <= 0
    ) {
      throw new Error("kept audio ranges must be finite and positive");
    }
    return `[0:a]atrim=start=${seconds(range.start)}:end=${seconds(end)},asetpts=PTS-STARTPTS[k${index}]`;
  });
  const joined = ranges.map((_, index) => `[k${index}]`).join("");
  parts.push(`${joined}concat=n=${ranges.length}:v=0:a=1[joined]`);
  parts.push("[joined]ebur128=peak=true[measured]");
  return [
    "-hide_banner",
    "-nostats",
    "-i",
    inputPath,
    "-filter_complex",
    parts.join(";"),
    "-map",
    "[measured]",
    "-f",
    "null",
    "-",
  ];
}

/** The argv that decodes one segment to 48 kHz mono WAV. */
export function buildExtractWavArgs(
  inputPath: string,
  startSeconds: number,
  durationSeconds: number,
  outputPath: string,
  channels = 1,
): string[] {
  return [
    "-v",
    "error",
    "-y",
    "-i",
    inputPath,
    "-ss",
    seconds(startSeconds),
    "-t",
    seconds(durationSeconds),
    "-ar",
    String(HEAR_SAMPLE_RATE),
    "-ac",
    String(channels),
    "-c:a",
    "pcm_s16le",
    outputPath,
  ];
}

export type HearMixInput = {
  clipPath: string;
  /** Null means digital silence: no pause was found in the source. */
  bedPath: string | null;
  gainSpeechDb: number;
  gainRoomDb: number;
  fadeInSeconds: number;
  fadeOutSeconds: number;
  durationSeconds: number;
  outputPath: string;
};

/**
 * The argv that renders the matched clip: the gained provider speech with
 * fades inside its own duration, mixed under the looped room bed. The bed is
 * trimmed to the clip length and the mix never normalizes, so the duration
 * and the gains survive the render. A null bed mixes digital silence.
 */
export function buildHearMixArgs(input: HearMixInput): string[] {
  for (const [name, value] of [
    ["gainSpeechDb", input.gainSpeechDb],
    ["gainRoomDb", input.gainRoomDb],
    ["fadeInSeconds", input.fadeInSeconds],
    ["fadeOutSeconds", input.fadeOutSeconds],
    ["durationSeconds", input.durationSeconds],
  ] as const) {
    if (!Number.isFinite(value)) {
      throw new HearJobError("hear-failed", `The hear ${name} is not finite.`, 409);
    }
  }
  if (!(input.durationSeconds > 0)) {
    throw new HearJobError("hear-failed", "The hear clip has no duration.", 409);
  }
  const duration = seconds(input.durationSeconds);
  // The fades sit on the finished mix, so the file's own first and last
  // samples are exactly 0 when a fade applies (spec D13). The fade-out ends
  // one sample before the clip end, which is where the last sample sits.
  const fadeOutStart = Math.max(
    0,
    input.durationSeconds - input.fadeOutSeconds - 1 / HEAR_SAMPLE_RATE,
  );
  const fades =
    input.fadeInSeconds > 0 || input.fadeOutSeconds > 0
      ? `,afade=t=in:st=0:d=${seconds(input.fadeInSeconds)},afade=t=out:st=${seconds(
          fadeOutStart,
        )}:d=${seconds(input.fadeOutSeconds)}`
      : "";
  const args = ["-v", "error", "-y", "-i", input.clipPath];
  let bed: string;
  if (input.bedPath === null) {
    bed = `anullsrc=r=${HEAR_SAMPLE_RATE}:cl=stereo:d=${duration}[b]`;
  } else {
    args.push("-i", input.bedPath);
    bed =
      `[1:a]aloop=loop=-1:size=2e9,atrim=0:${duration},asetpts=PTS-STARTPTS,` +
      `volume=${input.gainRoomDb}dB[b]`;
  }
  const filter =
    `[0:a]aformat=sample_rates=${HEAR_SAMPLE_RATE}:channel_layouts=stereo,` +
    `volume=${input.gainSpeechDb}dB,asetpts=PTS-STARTPTS[s];` +
    `${bed};` +
    `[s][b]amix=inputs=2:duration=first:dropout_transition=0:normalize=0,` +
    `atrim=0:${duration}${fades},asetpts=PTS-STARTPTS[m]`;
  return [
    ...args,
    "-filter_complex",
    filter,
    "-map",
    "[m]",
    "-ar",
    String(HEAR_SAMPLE_RATE),
    "-ac",
    String(HEAR_CHANNELS),
    "-c:a",
    "pcm_s16le",
    input.outputPath,
  ];
}

/** One room-tone candidate window with its measured RMS. */
export type RoomToneWindow = { startSeconds: number; rmsDbfs: number };

/** A no-word, no-target span the search may take its bed from. */
export type RoomToneExclusion = { start: number; end: number };

/** dBFS of one 16-bit interleaved sample block; silence reads -Infinity. */
function rmsDbfs(samples: Int16Array, fromFrame: number, toFrame: number, channels: number): number {
  let sum = 0;
  for (let frame = fromFrame; frame < toFrame; frame += 1) {
    for (let channel = 0; channel < channels; channel += 1) {
      const sample = (samples[frame * channels + channel] ?? 0) / 32768;
      sum += sample * sample;
    }
  }
  const mean = sum / Math.max(1, (toFrame - fromFrame) * channels);
  if (!(mean > 0)) return Number.NEGATIVE_INFINITY;
  return 10 * Math.log10(mean);
}

/**
 * The RMS of every 0.5 s candidate window over decoded region samples,
 * starting at `regionStartSeconds` with a 0.1 s hop. Windows that run past
 * the samples are dropped.
 */
export function roomToneWindows(
  samples: Int16Array,
  sampleRate: number,
  regionStartSeconds: number,
  channels = HEAR_CHANNELS,
): RoomToneWindow[] {
  if (!(sampleRate > 0) || !Number.isInteger(channels) || channels <= 0) return [];
  const frames = Math.floor(samples.length / channels);
  const windowFrames = Math.round(HEAR_ROOM_WINDOW_SECONDS * sampleRate);
  const hopFrames = Math.max(1, Math.round(HEAR_ROOM_HOP_SECONDS * sampleRate));
  const windows: RoomToneWindow[] = [];
  for (let first = 0; first + windowFrames <= frames; first += hopFrames) {
    windows.push({
      startSeconds: regionStartSeconds + first / sampleRate,
      rmsDbfs: rmsDbfs(samples, first, first + windowFrames, channels),
    });
  }
  return windows;
}

/**
 * The quietest candidate window below -45 dBFS with no transcript word
 * midpoint and no target overlap inside it. Backward windows come first, so
 * an equal level prefers the earlier pause. Null means digital silence.
 */
export function selectRoomTone(
  windows: readonly RoomToneWindow[],
  words: readonly { start: number; end: number }[],
  targets: readonly { inSeconds: number; outSeconds: number }[],
): RoomToneWindow | null {
  let picked: RoomToneWindow | null = null;
  for (const window of windows) {
    if (!(window.rmsDbfs < HEAR_ROOM_FLOOR_DBFS)) continue;
    const end = window.startSeconds + HEAR_ROOM_WINDOW_SECONDS;
    const hasWord = words.some((word) => word.start < end && word.end > window.startSeconds);
    if (hasWord) continue;
    const inTarget = targets.some(
      (target) => window.startSeconds < target.outSeconds && end > target.inSeconds,
    );
    if (inTarget) continue;
    if (picked === null || window.rmsDbfs < picked.rmsDbfs) picked = window;
  }
  return picked;
}

/** Reads the PCM payload of a WAV file, refusing any other format. */
function readPcm16(
  data: Uint8Array,
  sampleRate: number,
  channels: number,
): { samples: Int16Array; frames: number } {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const ascii = (offset: number, length: number): string => {
    let text = "";
    for (let index = 0; index < length; index += 1) text += String.fromCharCode(data[offset + index] ?? 0);
    return text;
  };
  if (data.length < 44 || ascii(0, 4) !== "RIFF" || ascii(8, 4) !== "WAVE") {
    throw new HearJobError("hear-failed", "A hear WAV file is not a WAV file.", 409);
  }
  let offset = 12;
  let audioFormat = 0;
  let fileChannels = 0;
  let fileRate = 0;
  let bits = 0;
  let start = -1;
  let frames = 0;
  while (offset + 8 <= data.length) {
    const id = ascii(offset, 4);
    const size = view.getUint32(offset + 4, true);
    if (id === "fmt ") {
      audioFormat = view.getUint16(offset + 8, true);
      fileChannels = view.getUint16(offset + 10, true);
      fileRate = view.getUint32(offset + 12, true);
      bits = view.getUint16(offset + 22, true);
    } else if (id === "data") {
      start = offset + 8;
      frames = Math.floor(size / ((bits || 16) / 8) / Math.max(1, fileChannels));
    }
    offset += 8 + size + (size % 2);
  }
  if (
    audioFormat !== 1 ||
    fileChannels !== channels ||
    fileRate !== sampleRate ||
    bits !== 16 ||
    start < 0
  ) {
    throw new HearJobError("hear-failed", "A hear WAV file has the wrong format.", 409);
  }
  const samples = new Int16Array(frames * channels);
  for (let index = 0; index < samples.length; index += 1) {
    samples[index] = view.getInt16(start + index * 2, true);
  }
  return { samples, frames };
}

export type HearJobRequest = HearPreparation & {
  root: string;
  heardId: string;
  /** The provider asset the Hear was prepared against; guards a swapped cache. */
  providerAssetId: string;
};

export type HearJobDeps = {
  registry: JobRegistry;
  root: string;
  store: SpeechStore;
  providerId: "minimax" | "fake";
  runner?: CommandRunner;
  clock?: () => Date;
};

export type HearJobResult = {
  heardId: string;
  assetId: string;
  providerAssetId: string;
  durationSeconds: number;
  words: SpeechWord[];
  roomTone: "bed" | "none";
};

function hearFailure(error: unknown): HearJobError {
  if (error instanceof HearJobError) return error;
  if (error instanceof SpeechStoreError) {    return new HearJobError(
      error.code === "speech-not-ready" || error.code === "stale-transcript" || error.code === "stale-revision" || error.code === "limit-duration"
        ? error.code
        : "hear-failed",
      `${error.code}: ${error.message}`,
      error.status,
    );
  }
  const message = error instanceof Error ? error.message : String(error);
  return new HearJobError("hear-failed", message, 409);
}

/** The media file a Hear reads: a project copy resolves inside the project. */
function hearMediaPath(root: string, source: { mode: string; path: string }): string {
  if (source.mode === "copy") return resolveInsideProject(root, source.path);
  if (path.isAbsolute(source.path)) return source.path;
  throw new HearJobError("hear-failed", "The source media path is not absolute.", 409);
}

async function checkedHearCache(root: string): Promise<string> {
  const realRoot = await fs.realpath(path.resolve(root));
  const directory = path.join(realRoot, "cache");
  try {
    await fs.lstat(directory);
  } catch (error) {
    if ((error as { code?: string }).code !== "ENOENT") throw error;
    await fs.mkdir(directory);
  }
  const stat = await fs.lstat(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink() || (await fs.realpath(directory)) !== directory) {
    throw new HearJobError("hear-failed", "The Hear work directory is not safe.", 409);
  }
  return directory;
}

async function createCheckedDirectory(parent: string, name: string): Promise<string> {
  const parentStat = await fs.lstat(parent);
  if (
    !parentStat.isDirectory() ||
    parentStat.isSymbolicLink() ||
    (await fs.realpath(parent)) !== parent
  ) {
    throw new HearJobError("hear-failed", "The speech asset directory is not safe.", 409);
  }
  const directory = path.join(parent, name);
  try {
    await fs.lstat(directory);
  } catch (error) {
    if ((error as { code?: string }).code !== "ENOENT") throw error;
    await fs.mkdir(directory);
  }
  const stat = await fs.lstat(directory);
  if (
    !stat.isDirectory() ||
    stat.isSymbolicLink() ||
    (await fs.realpath(parent)) !== parent ||
    (await fs.realpath(directory)) !== directory
  ) {
    throw new HearJobError("hear-failed", "The speech asset directory is not safe.", 409);
  }
  return directory;
}

function failJob(registry: JobRegistry, jobId: string, error: HearJobError): Promise<void> {
  return registry.fail(jobId, `${error.code}: ${error.message}`).then(
    () => undefined,
    () => undefined,
  );
}

/** Runs one local Hear render. No provider call is made on this path. */
export async function runHearJob(
  deps: HearJobDeps,
  input: { jobId: string; request: HearJobRequest },
): Promise<void> {
  const { registry, root, store, providerId } = deps;
  const runner = deps.runner ?? runCommand;
  const clock = deps.clock ?? (() => new Date());
  const { jobId, request } = input;
  const signal = registry.signalOf(jobId);
  const tempFiles: string[] = [];
  let tempDirectory: string | null = null;
  const temp = async (name: string): Promise<string> => {
    tempDirectory ??= await checkedHearCache(root);
    const file = path.join(tempDirectory, `hear-${request.heardId}-${name}-${randomUUID()}.wav`);
    const handle = await fs.open(file, "wx");
    await handle.close();
    tempFiles.push(file);
    return file;
  };

  try {
    if (signal === undefined) throw new Error(`job ${jobId} has no abort signal`);
    await registry.start(jobId);
    const safeRoot = requireSpeechRoot(root);
    if (path.resolve(safeRoot) !== path.resolve(root)) {
      throw new HearJobError("hear-failed", "The project root leaves its directory.", 409);
    }

    const ready = store.readyHearPart(request.requestKey);
    if (ready.durationSeconds > HEAR_MAX_CLIP_SECONDS) {
      throw new HearJobError("limit-duration", hearDurationSentence(ready.durationSeconds), 422);
    }
    if (ready.assetId !== request.providerAssetId) {
      throw new HearJobError(
        "stale-hear",
        "The speech request changed. Make a new Hear.",
        409,
      );
    }

    const db = ProjectDb.open(safeRoot);
    let mediaPath: string;
    let sourceDurationSeconds: number;
    let transcriptWords: SourceWord[];
    let keptRanges: { inSeconds: number; outSeconds: number }[];
    try {
      const view = db.view();
      if (view.sequenceId !== request.sequenceId || view.sourceId === null) {
        throw new HearJobError("stale-hear", "The source changed. Make a new Hear.", 409);
      }
      if (view.revision !== request.revision) {
        throw new HearJobError("stale-revision", "The sequence changed.", 409);
      }
      if (view.transcriptVersion !== request.transcriptVersion) {
        throw new HearJobError("stale-transcript", "The transcript changed.", 409);
      }
      const source = db.source(view.sourceId);
      const state = db.stateAt(view.sequenceId, view.revision);
      const document = db.readSourceTranscriptView();
      if (source === null || state === null || document === null) {
        throw new HearJobError("stale-hear", "The source changed. Make a new Hear.", 409);
      }
      mediaPath = hearMediaPath(safeRoot, source);
      sourceDurationSeconds = state.sourceDurationSeconds;
      keptRanges = state.items
        .filter((item) => item.kind === "clip")
        .map((item) => ({ inSeconds: item.inSeconds, outSeconds: item.outSeconds }));
      transcriptWords = document.words;
    } finally {
      db.close();
    }

    const sorted = [...request.targets].sort((a, b) => a.inSeconds - b.inSeconds);
    const firstTarget = sorted[0];
    const lastTarget = sorted[sorted.length - 1];
    if (firstTarget === undefined || lastTarget === undefined) {
      throw new HearJobError("hear-failed", "The Hear has no targets.", 409);
    }
    const providerPath = await temp("provider.wav");
    await fs.writeFile(providerPath, ready.data);

    await registry.progress(jobId, 0.2, "measuring loudness");
    if (signal.aborted) {
      await registry.cancel(jobId).catch(() => undefined);
      return;
    }
    const beforeStart = Math.max(0, firstTarget.inSeconds - HEAR_SURROUND_SECONDS);
    const beforeDuration = firstTarget.inSeconds - beforeStart;
    const afterStart = lastTarget.outSeconds;
    const afterDuration = Math.min(sourceDurationSeconds, lastTarget.outSeconds + HEAR_SURROUND_SECONDS) - afterStart;
    const measure = async (
      start: number,
      duration: number,
    ): Promise<number | null> => {
      const pieces = intersectAudioRanges(
        start,
        start + duration,
        keptRanges,
        sorted,
      );
      if (pieces.length === 0) return null;
      pieces.sort((a, b) => a.start - b.start);
      const summary = parseLoudnessSummary(
        (await runner("ffmpeg", buildKeptLoudnessArgs(mediaPath, pieces))).stderr,
      );
      return summary.integratedLufs !== null && Number.isFinite(summary.integratedLufs)
        ? summary.integratedLufs
        : null;
    };
    const before = await measure(beforeStart, beforeDuration);
    const after = await measure(afterStart, afterDuration);
    const clip = await measureProviderClip(runner, providerPath);
    let whole: number | null = null;
    if (before === null && after === null) {
      const summary = parseLoudnessSummary(
        (await runner("ffmpeg", buildLoudnessArgs(mediaPath))).stderr,
      );
      whole = summary.integratedLufs;
    }
    const surround = resolveSurroundLoudness(before, after, whole, clip.lufs);
    let gainSpeechDb = clampSpeechGainDb(surround, clip.lufs);
    if (clip.peak !== null && Number.isFinite(clip.peak)) {
      while (clip.peak + gainSpeechDb > HEAR_TRUE_PEAK_CEILING_DBTP) {
        gainSpeechDb -= 1;
      }
    }

    await registry.progress(jobId, 0.4, "searching room tone");
    if (signal.aborted) {
      await registry.cancel(jobId).catch(() => undefined);
      return;
    }
    const room = await findRoomTone(runner, temp, {
      mediaPath,
      firstTarget,
      lastTarget,
      sourceDurationSeconds,
      words: transcriptWords,
      targets: sorted,
    });

    await registry.progress(jobId, 0.6, "rendering the matched clip");
    if (signal.aborted) {
      await registry.cancel(jobId).catch(() => undefined);
      return;
    }
    const { fadeInSeconds, fadeOutSeconds } = fadeForDuration(ready.durationSeconds);
    const outputPath = await temp("matched.wav");
    let gainRoomDb = 0;
    let peakVerified = false;
    let peakSilentCandidate = false;
    for (let attempt = 0; attempt < 60; attempt += 1) {
      await runner(
        "ffmpeg",
        buildHearMixArgs({
          clipPath: providerPath,
          bedPath: room.bedPath,
          gainSpeechDb,
          gainRoomDb,
          fadeInSeconds,
          fadeOutSeconds,
          durationSeconds: ready.durationSeconds,
          outputPath,
        }),
      );
      const summary = parseLoudnessSummary(
        (await runner("ffmpeg", buildLoudnessArgs(outputPath))).stderr,
      );
      const peak = summary.truePeakDbtp;
      if (peak !== null && Number.isFinite(peak) && peak <= HEAR_TRUE_PEAK_CEILING_DBTP) {
        peakVerified = true;
        break;
      }
      if (peak === Number.NEGATIVE_INFINITY) {
        peakSilentCandidate = true;
        break;
      }
      if (peak === null || !Number.isFinite(peak)) {
        throw new HearJobError("hear-failed", "The matched clip peak could not be verified.", 409);
      }
      if (room.bedPath !== null && gainRoomDb > HEAR_MIN_ROOM_GAIN_DB) {
        gainRoomDb -= 1;
      } else {
        gainSpeechDb -= 1;
      }
      if (signal.aborted) {
        await registry.cancel(jobId).catch(() => undefined);
        return;
      }
    }

    await registry.progress(jobId, 0.8, "verifying the matched clip");
    if (tempDirectory === null) {
      throw new HearJobError("hear-failed", "The Hear work directory is missing.", 409);
    }
    const outputStat = await fs.lstat(outputPath);
    if (
      !outputStat.isFile() ||
      outputStat.isSymbolicLink() ||
      path.dirname(outputPath) !== tempDirectory ||
      (await fs.realpath(outputPath)) !== outputPath
    ) {
      throw new HearJobError("hear-failed", "The Hear output path is not safe.", 409);
    }
    const matched = new Uint8Array(await fs.readFile(outputPath));
    const { samples, frames } = readPcm16(matched, HEAR_SAMPLE_RATE, HEAR_CHANNELS);
    const digitalSilence = samples.every((sample) => sample === 0);
    if (!peakVerified && !(peakSilentCandidate && digitalSilence)) {
      throw new HearJobError("hear-failed", "The matched clip peak exceeds the ceiling.", 409);
    }
    const renderedSeconds = frames / HEAR_SAMPLE_RATE;
    if (Math.abs(renderedSeconds - ready.durationSeconds) > HEAR_DURATION_TOLERANCE_SECONDS) {
      throw new HearJobError(
        "hear-failed",
        "The matched clip changed duration during the render.",
        409,
      );
    }

    await registry.progress(jobId, 0.9, "publishing the matched clip");
    if (signal.aborted) {
      await registry.cancel(jobId).catch(() => undefined);
      return;
    }
    if (!registry.beginPublish(jobId)) return;
    try {
      await publishHearResult(safeRoot, {
        heardId: request.heardId,
        providerId,
        textHash: request.textHash,
        assetBytes: matched,
        providerAssetId: ready.assetId,
        durationSeconds: renderedSeconds,
        providerWords: ready.words,
        preparation: request,
        clock,
      });
    } finally {
      registry.endPublish(jobId);
    }

    await registry.complete(jobId, {
      heardId: request.heardId,
      assetId: sha256(matched),
      providerAssetId: ready.assetId,
      durationSeconds: renderedSeconds,
      words: ready.words,
      roomTone: room.bedPath === null ? "none" : "bed",
    } satisfies HearJobResult);
  } catch (error) {
    await failJob(registry, jobId, hearFailure(error));
  } finally {
    await Promise.all(tempFiles.map((file) => fs.unlink(file).catch(() => undefined)));
  }
}

/** Measures the provider clip: its integrated loudness and true peak. */
async function measureProviderClip(
  runner: CommandRunner,
  providerPath: string,
): Promise<{ lufs: number; peak: number | null }> {
  const summary = parseLoudnessSummary(
    (await runner("ffmpeg", buildLoudnessArgs(providerPath))).stderr,
  );
  return {
    lufs: summary.integratedLufs ?? Number.NaN,
    peak: summary.truePeakDbtp,
  };
}

type RoomToneFound = { bedPath: string | null; startSeconds: number | null };

/**
 * Finds the quietest 0.5 s pause outside the targets: backward from the first
 * target first, then forward from the last. Windows with a transcript word or
 * a target overlap never qualify. The bed is the window's own samples, so the
 * room tone plays at the source level with 0 dB gain.
 */
async function findRoomTone(
  runner: CommandRunner,
  temp: (name: string) => Promise<string>,
  input: {
    mediaPath: string;
    firstTarget: { inSeconds: number };
    lastTarget: { outSeconds: number };
    sourceDurationSeconds: number;
    words: readonly SourceWord[];
    targets: readonly { inSeconds: number; outSeconds: number }[];
  },
): Promise<RoomToneFound> {
  const regions: { start: number; duration: number }[] = [];
  const backwardStart = Math.max(0, input.firstTarget.inSeconds - HEAR_ROOM_SEARCH_SECONDS);
  if (input.firstTarget.inSeconds - backwardStart > 0) {
    regions.push({ start: backwardStart, duration: input.firstTarget.inSeconds - backwardStart });
  }
  const forwardEnd = Math.min(
    input.sourceDurationSeconds,
    input.lastTarget.outSeconds + HEAR_ROOM_SEARCH_SECONDS,
  );
  if (forwardEnd - input.lastTarget.outSeconds > 0) {
    regions.push({ start: input.lastTarget.outSeconds, duration: forwardEnd - input.lastTarget.outSeconds });
  }
  const windows: RoomToneWindow[] = [];
  for (const region of regions) {
    const regionPath = await temp("region.wav");
    await runner(
      "ffmpeg",
      buildExtractWavArgs(input.mediaPath, region.start, region.duration, regionPath, HEAR_CHANNELS),
    );
    const { samples } = readPcm16(
      new Uint8Array(await fs.readFile(regionPath)),
      HEAR_SAMPLE_RATE,
      HEAR_CHANNELS,
    );
    for (const window of roomToneWindows(samples, HEAR_SAMPLE_RATE, region.start)) {
      windows.push(window);
    }
  }
  const picked = selectRoomTone(windows, input.words, input.targets);
  if (picked === null) return { bedPath: null, startSeconds: null };
  const owner = regions.find(
    (region) =>
      picked.startSeconds >= region.start &&
      picked.startSeconds + HEAR_ROOM_WINDOW_SECONDS <= region.start + region.duration + 1e-9,
  );
  if (owner === undefined) return { bedPath: null, startSeconds: null };
  const bedPath = await temp("bed.wav");
  await runner(
    "ffmpeg",
    buildExtractBedArgs(input.mediaPath, picked.startSeconds, bedPath),
  );
  const { samples: bedSamples, frames: bedFrames } = readPcm16(
    new Uint8Array(await fs.readFile(bedPath)),
    HEAR_SAMPLE_RATE,
    HEAR_CHANNELS,
  );
  if (
    Math.abs(bedFrames / HEAR_SAMPLE_RATE - HEAR_ROOM_WINDOW_SECONDS) > 1 / HEAR_SAMPLE_RATE ||
    !(rmsDbfs(bedSamples, 0, bedFrames, HEAR_CHANNELS) < HEAR_ROOM_FLOOR_DBFS)
  ) {
    return { bedPath: null, startSeconds: null };
  }
  return { bedPath, startSeconds: picked.startSeconds };
}

/** The argv that extracts one stereo 48 kHz bed window. */
export function buildExtractBedArgs(
  inputPath: string,
  startSeconds: number,
  outputPath: string,
): string[] {
  return [
    "-v",
    "error",
    "-y",
    "-i",
    inputPath,
    "-ss",
    seconds(startSeconds),
    "-t",
    seconds(HEAR_ROOM_WINDOW_SECONDS),
    "-ar",
    String(HEAR_SAMPLE_RATE),
    "-ac",
    String(HEAR_CHANNELS),
    "-c:a",
    "pcm_s16le",
    outputPath,
  ];
}

export type HearPublication = {
  heardId: string;
  providerId: "minimax" | "fake";
  textHash: string;
  assetBytes: Uint8Array;
  providerAssetId: string;
  durationSeconds: number;
  providerWords: { text: string; startSeconds: number; endSeconds: number }[];
  preparation: HearPreparation;
  clock: () => Date;
};

/** Writes the matched asset and one Hear record in a cache transaction. */
async function publishHearResult(root: string, input: HearPublication): Promise<string> {
  const assetId = sha256(input.assetBytes);
  if (!isHexHash(assetId) || !isHexHash(input.providerAssetId)) {
    throw new HearJobError("hear-failed", "The hear asset id is invalid.", 409);
  }
  const relative = speechAssetRelativePath(assetId);
  const realRoot = await fs.realpath(path.resolve(root));
  const components = SPEECH_ASSET_DIR.split("/");
  if (components.some((component) => component === "" || component === "." || component === "..")) {
    throw new HearJobError("hear-failed", "The hear asset path leaves the project.", 409);
  }
  let directory = realRoot;
  for (const component of components) {
    directory = await createCheckedDirectory(directory, component);
  }
  const target = path.join(directory, `${assetId}.wav`);
  if (target !== path.join(realRoot, SPEECH_ASSET_DIR, `${assetId}.wav`)) {
    throw new HearJobError("hear-failed", "The hear asset path leaves the project.", 409);
  }
  const partial = path.join(directory, `.${assetId}.${randomUUID()}.part`);
  const nowIso = input.clock().toISOString();
  const expiresAt = new Date(input.clock().getTime() + HEAR_RECORD_TTL_MS).toISOString();
  const words: SourceWord[] = input.providerWords.map((word, index) => ({
    id: `heard:w${index + 1}`,
    text: word.text,
    start: word.startSeconds,
    end: word.endSeconds,
  }));
  try {
    const handle = await fs.open(partial, "wx");
    try {
      await handle.writeFile(input.assetBytes);
      await handle.sync();
    } finally {
      await handle.close();
    }
    const existing = await fs.lstat(target).catch((error: unknown) => {
      if ((error as { code?: string }).code === "ENOENT") return null;
      throw error;
    });
    if (existing === null) {
      await fs.rename(partial, target);
    } else {
      if (
        !existing.isFile() ||
        existing.isSymbolicLink() ||
        (await fs.realpath(target)) !== target ||
        sha256(new Uint8Array(await fs.readFile(target))) !== assetId
      ) {
        throw new HearJobError("hear-failed", "The existing matched asset is not valid.", 409);
      }
      await fs.unlink(partial);
    }
  } catch (error) {
    await fs.unlink(partial).catch(() => undefined);
    throw error;
  }
  const db = openSpeechDatabase(root);
  try {
    inTransaction(db, () => {
      const project = db
        .prepare("SELECT id, active_source_id FROM project")
        .get() as { id: string; active_source_id: string | null } | undefined;
      const sequence = db
        .prepare("SELECT revision, source_id FROM sequences WHERE id = ?")
        .get(input.preparation.sequenceId) as
        | { revision: number; source_id: string }
        | undefined;
      const request = db
        .prepare(
          "SELECT project_id, provider, status, asset_id FROM speech_requests WHERE request_key = ?",
        )
        .get(input.preparation.requestKey) as
        | { project_id: string; provider: string; status: string; asset_id: string | null }
        | undefined;
      const providerAsset = db
        .prepare("SELECT provider, kind FROM speech_assets WHERE asset_id = ?")
        .get(input.providerAssetId) as { provider: string; kind: string } | undefined;
      const transcript = db
        .prepare(
          "SELECT version FROM transcripts WHERE source_id = ? ORDER BY version DESC LIMIT 1",
        )
        .get(input.preparation.sourceId) as { version: number } | undefined;
      if (
        project === undefined ||
        project.id !== input.preparation.projectId ||
        project.active_source_id !== input.preparation.sourceId ||
        sequence === undefined ||
        sequence.revision !== input.preparation.revision ||
        sequence.source_id !== input.preparation.sourceId ||
        request === undefined ||
        request.project_id !== input.preparation.projectId ||
        request.provider !== input.providerId ||
        request.status !== "ready" ||
        request.asset_id !== input.providerAssetId ||
        providerAsset === undefined ||
        providerAsset.provider !== input.providerId ||
        providerAsset.kind !== "provider" ||
        transcript === undefined ||
        transcript.version !== input.preparation.transcriptVersion
      ) {
        throw new HearJobError("stale-hear", "The sequence changed. Make a new Hear.", 409);
      }
      db.prepare(
        `INSERT OR IGNORE INTO speech_assets
           (asset_id, provider, kind, path, media_type, duration_seconds, sample_rate,
            channels, created_at)
         VALUES (?, ?, 'matched', ?, 'audio/wav', ?, 48000, 2, ?)`,
      ).run(
        assetId,
        input.providerId,
        relative,
        input.durationSeconds,
        nowIso,
      );
      const publishedAsset = db.prepare(
        `SELECT provider, kind, path, media_type, duration_seconds, sample_rate, channels
         FROM speech_assets WHERE asset_id = ?`,
      ).get(assetId) as
        | {
            provider: string;
            kind: string;
            path: string;
            media_type: string;
            duration_seconds: number;
            sample_rate: number;
            channels: number;
          }
        | undefined;
      if (
        publishedAsset === undefined ||
        publishedAsset.provider !== input.providerId ||
        publishedAsset.kind !== "matched" ||
        publishedAsset.path !== relative ||
        publishedAsset.media_type !== "audio/wav" ||
        publishedAsset.duration_seconds !== input.durationSeconds ||
        publishedAsset.sample_rate !== HEAR_SAMPLE_RATE ||
        publishedAsset.channels !== HEAR_CHANNELS
      ) {
        throw new HearJobError("hear-failed", "The matched asset metadata changed.", 409);
      }
      db.prepare(
        `INSERT INTO hear_records
           (heard_id, project_id, source_id, sequence_id, transcript_version, revision,
            targets_json, card_json, text_hash, settings_hash, asset_id, provider_asset_id,
             duration_seconds, words_json, cover_source_seconds, created_at, expires_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        input.heardId,
        input.preparation.projectId,
        input.preparation.sourceId,
        input.preparation.sequenceId,
        input.preparation.transcriptVersion,
        input.preparation.revision,
        canonicalJson(input.preparation.targets),
        input.preparation.cardJson,
        input.textHash,
        input.preparation.settingsHash,
        assetId,
        input.providerAssetId,
        input.durationSeconds,
        JSON.stringify(words),
        input.preparation.coverSourceSeconds,
        nowIso,
        expiresAt,
      );
    });
  } catch (error) {
    if (error instanceof HearJobError && error.code === "stale-hear") throw error;
    if (isUniqueViolation(error)) {
      throw new HearJobError("stale-hear", "The Hear was already published.", 409);
    }
    throw error;
  }
  return assetId;
}

/** True for a SQLite unique-constraint failure on the Hear insert. */
function isUniqueViolation(error: unknown): boolean {
  const code =
    typeof error === "object" && error !== null && "code" in error
      ? (error as { code?: unknown }).code
      : undefined;
  return code === "SQLITE_CONSTRAINT_PRIMARYKEY" || code === "SQLITE_CONSTRAINT_UNIQUE";
}

/** Creates one Hear job in the registry and returns its awaited run. */
export async function startHearJob(
  input: HearJobDeps & { request: HearJobRequest },
): Promise<{ jobId: string; run: Promise<void> }> {
  const { registry, root, store, providerId, runner, clock, request } = input;
  const job = await registry.create("speech");
  return {
    jobId: job.id,
    run: runHearJob(
      {
        registry,
        root,
        store,
        providerId,
        ...(runner === undefined ? {} : { runner }),
        ...(clock === undefined ? {} : { clock }),
      },
      { jobId: job.id, request },
    ),
  };
}
