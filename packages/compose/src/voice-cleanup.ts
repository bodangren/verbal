/**
 * The pure parts of the voice clean-up on the machine: the chains of spec D3
 * (form C), the FFmpeg argv of the make (D1, D3b, D3d), the level measure and
 * the gain, the clock check, and the readers of the sample streams.
 *
 * Only fixed text and finite numbers enter a `-af` value.
 */
import { createHash } from "node:crypto";

export type ComposeErrorCode =
  | "invalid-cleanup"
  | "invalid-delay"
  | "invalid-offset"
  | "invalid-channels"
  | "invalid-chain"
  | "invalid-measure"
  | "invalid-makeup"
  | "invalid-samples"
  | "voice-cleanup-failed";

/** Error raised when a voice clean-up request or its input cannot be used. */
export class ComposeError extends Error {
  readonly code: ComposeErrorCode;

  constructor(code: ComposeErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "ComposeError";
    this.code = code;
  }
}

const RATE = 48_000;

// ---------------------------------------------------------------------------
// The chains (D3) and the argv of the make
// ---------------------------------------------------------------------------

export type VoiceCleanupLevel = "light" | "strong";

/** Each change of a chain form adds 1; it is part of the key of a voice file. */
export const VOICE_CHAIN_VERSION = 1;

/** The low cut and the notches. The notches at 100 Hz and above are 2 Hz wide. */
const PRE_FILTER = [
  "highpass=f=80",
  "highpass=f=80",
  "bandreject=f=50:width_type=h:width=4",
  "bandreject=f=100:width_type=h:width=2",
  "bandreject=f=150:width_type=h:width=2",
  "bandreject=f=60:width_type=h:width=4",
  "bandreject=f=120:width_type=h:width=2",
  "bandreject=f=180:width_type=h:width=2",
].join(",");

/** `{T}` is the threshold and `{M}` the constant gain of the recording. */
const chainForm = (ratio: number): string =>
  `${PRE_FILTER},acompressor=threshold={T}dB:ratio=${ratio}:attack=10:release=2000:knee=1:link=maximum:makeup={M},` +
  "alimiter=limit=0.891:level=0";

export const VOICE_CLEANUP_CHAINS = { light: chainForm(2), strong: chainForm(4) } as const;

/** `T` is the speech level `S` plus this offset. */
const THRESHOLD_OFFSET_DB = { light: 9, strong: 6 } as const;
const THRESHOLD_MIN_DB = -40;
const THRESHOLD_MAX_DB = -10;
const PROBE_THRESHOLD_DB = -24;

/** The largest gain of D3, and the factor of `makeup` for it with 4 decimals. */
const MAX_GAIN_DB = 12;
const MAX_MAKEUP = 3.9811;

export const MAX_VOICE_DELAY_SAMPLES = 4_800;
/** 20 ms: the latest start of the sound that the clean-up takes. */
const MAX_OFFSET_SAMPLES = 960;

const clamp = (value: number, low: number, high: number): number =>
  Math.min(high, Math.max(low, value));

const fillChain = (level: VoiceCleanupLevel, threshold: number, makeup: number): string =>
  VOICE_CLEANUP_CHAINS[level]
    .replace("{T}", threshold.toFixed(1))
    .replace("{M}", makeup.toFixed(4));

/** The probe form of the chain of one level, for the delay probe (D3b): `T` -24 and `M` 1. */
export function voiceProbeChain(level: VoiceCleanupLevel): string {
  return fillChain(level, PROBE_THRESHOLD_DB, 1);
}

function assertChannels(channels: number): void {
  if (channels !== 1 && channels !== 2) {
    throw new ComposeError("invalid-channels", `the channel count must be 1 or 2, not ${channels}`);
  }
}

function assertSamples(
  value: number,
  most: number,
  code: "invalid-delay" | "invalid-offset",
): void {
  if (!Number.isInteger(value) || value < 0 || value > most) {
    throw new ComposeError(code, `${code}: ${value} is not a whole number from 0 to ${most}`);
  }
}

export type BuildVoiceCleanArgsInput = {
  scratchPath: string;
  /** A part path, or `"measure"` for the gain read of D3. */
  output: string;
  /** `"light"` or `"strong"`. */
  level: string;
  measure: VoiceNoiseMeasure;
  /** `D` of D3b. */
  delaySamples: number;
  /** `M`; the gain read uses 1, whatever this is. */
  makeup: number;
  /** The start offset `t0` at 48 kHz. */
  offsetSamples: number;
  channels: number;
};

/**
 * The clean of the scratch file (D1, step 6), or its gain read (step 5): the
 * chain with the delay compensation of D3b.
 */
export function buildVoiceCleanArgs(input: BuildVoiceCleanArgsInput): string[] {
  const { level, delaySamples, offsetSamples, channels, measure } = input;
  if (level !== "light" && level !== "strong") {
    throw new ComposeError("invalid-cleanup", `no voice clean-up chain for the level "${level}"`);
  }
  assertSamples(delaySamples, MAX_VOICE_DELAY_SAMPLES, "invalid-delay");
  assertSamples(offsetSamples, MAX_OFFSET_SAMPLES, "invalid-offset");
  assertChannels(channels);
  if (!Number.isFinite(measure.speech)) {
    throw new ComposeError("invalid-measure", "the speech level is not a number");
  }
  const gainRead = input.output === "measure";
  const makeup = gainRead ? 1 : input.makeup;
  if (!(makeup >= 1 && makeup <= MAX_MAKEUP)) {
    throw new ComposeError("invalid-makeup", `the gain ${makeup} is not from 1 to ${MAX_MAKEUP}`);
  }
  const threshold = clamp(
    measure.speech + THRESHOLD_OFFSET_DB[level],
    THRESHOLD_MIN_DB,
    THRESHOLD_MAX_DB,
  );
  let filter = fillChain(level, threshold, makeup);
  if (delaySamples > 0) {
    filter =
      `apad=pad_len=${delaySamples},${filter},` +
      `atrim=start_sample=${delaySamples},asetpts=PTS-STARTPTS`;
  }
  if (!gainRead && offsetSamples > 0) filter += `,adelay=delays=${offsetSamples}S:all=1`;
  const head = [
    "-v",
    "error",
    "-i",
    `file:${input.scratchPath}`,
    "-map",
    "0:a:0",
    "-af",
    filter,
    "-ac",
    String(channels),
  ];
  if (gainRead) return [...head, "-f", "f32le", "pipe:1"];
  return [
    ...head,
    "-c:a",
    "flac",
    "-sample_fmt",
    "s16",
    "-f",
    "flac",
    "-progress",
    "pipe:1",
    "-nostats",
    `file:${input.output}`,
  ];
}

/**
 * The one read of a recording (D3d): the stream for the measure, and the
 * scratch file that the gain read and the clean read.
 */
export function buildVoiceMeasureArgs(input: {
  recordingPath: string;
  scratchPath: string;
  channels: number;
}): string[] {
  assertChannels(input.channels);
  const channels = String(input.channels);
  return [
    "-v",
    "error",
    "-i",
    `file:${input.recordingPath}`,
    "-map",
    "0:a:0",
    "-af",
    PRE_FILTER,
    "-ac",
    channels,
    "-ar",
    String(RATE),
    "-f",
    "f32le",
    "pipe:1",
    "-map",
    "0:a:0",
    "-ac",
    channels,
    "-ar",
    String(RATE),
    "-c:a",
    "flac",
    "-sample_fmt",
    "s16",
    "-f",
    "flac",
    `file:${input.scratchPath}`,
  ];
}

/** The tone of the delay probe starts at this sample. */
export const DELAY_PROBE_ONSET_SAMPLE = 24_000;
/** -40 dBFS in 16 bit. */
const ONSET_LEVEL = 328;

/**
 * The argv of the delay probe of one chain (D3b); it writes s16le mono. The
 * chain must be the probe chain of a level, so no other text enters `-af`.
 */
export function buildDelayProbeArgs(chain: string): string[] {
  if (chain !== voiceProbeChain("light") && chain !== voiceProbeChain("strong")) {
    throw new ComposeError("invalid-chain", "the delay probe takes a shipped chain only");
  }
  return [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    `aevalsrc=exprs=if(gte(n\\,${DELAY_PROBE_ONSET_SAMPLE})\\,0.5*sin(2*PI*1000*t)\\,0):s=${RATE}:d=1.5`,
    "-af",
    chain,
    "-f",
    "s16le",
    "-ac",
    "1",
    "-ar",
    String(RATE),
    "pipe:1",
  ];
}

/** The index of the first s16le sample above -40 dBFS, or `null`. */
export function parseOnsetSample(bytes: Uint8Array): number | null {
  if (bytes.byteLength % 2 !== 0) {
    throw new ComposeError("invalid-samples", "the probe gave half a sample");
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let index = 0; index < bytes.byteLength / 2; index += 1) {
    if (Math.abs(view.getInt16(index * 2, true)) > ONSET_LEVEL) return index;
  }
  return null;
}

/** Turns the chunks of an f32le stream into samples; a chunk can split a sample. */
export function createF32leReader(onSamples: (samples: Float32Array) => void): {
  push(chunk: Uint8Array): void;
  end(): void;
} {
  let rest = new Uint8Array(0);
  return {
    push(chunk) {
      let bytes = chunk;
      if (rest.length > 0) {
        bytes = new Uint8Array(rest.length + chunk.length);
        bytes.set(rest);
        bytes.set(chunk, rest.length);
      }
      const count = Math.floor(bytes.length / 4);
      if (count > 0) {
        const view = new DataView(bytes.buffer, bytes.byteOffset, count * 4);
        const samples = new Float32Array(count);
        for (let index = 0; index < count; index += 1) {
          samples[index] = view.getFloat32(index * 4, true);
        }
        onSamples(samples);
      }
      // A copy, so that the chunk is not held.
      rest = new Uint8Array(bytes.subarray(count * 4));
    },
    end() {
      if (rest.length > 0) {
        throw new ComposeError("invalid-samples", `the stream ended inside a sample`);
      }
    },
  };
}

// ---------------------------------------------------------------------------
// The level measure (D3d) and the gain (D3)
// ---------------------------------------------------------------------------

const WINDOW_FRAMES = 2_400;
const WINDOWS_PER_BLOCK = 200;
const FULL_WINDOWS = 10;
const CONTRAST_DB = 15;
const SPEECH_ABOVE_NOISE_DB = 10;
/** The floor of a window; a block noise at this level is digital silence. */
const SILENCE_DBFS = -120;

export type VoiceNoiseBlock = { low: number; high: number; measured: boolean };

export type VoiceNoiseMeasure = {
  /** Blocks of 10 s from window 0; the last one can be shorter. */
  blocks: VoiceNoiseBlock[];
  /** The block noise `N` of each block; `null` is "no measure". */
  noise: number[] | null;
  /** The speech level `S` in dBFS; -120 with no window. */
  speech: number;
  /** The windows that gave `S`; the gain reads the same ones. */
  speechWindows: number[];
  /** The channel count of the read. */
  channels: number;
};

/**
 * Collects the level of each full 50 ms window of interleaved samples that
 * arrive in pieces of any length: the level of its loudest channel, floored at
 * -120 dBFS. It holds one number for each window, and no sample. A sample that
 * is not finite counts as silence.
 */
export function createWindowLevels(channels: number): {
  push(samples: Float32Array): void;
  /** The level of each full window so far. */
  end(): number[];
} {
  assertChannels(channels);
  const size = WINDOW_FRAMES * channels;
  const levels: number[] = [];
  const sums = new Float64Array(channels);
  let at = 0;
  return {
    push(samples) {
      for (let index = 0; index < samples.length; index += 1) {
        const value = samples[index]!;
        if (Number.isFinite(value)) sums[at % channels]! += value * value;
        at += 1;
        if (at === size) {
          const loudest = Math.max(...sums);
          levels.push(Math.max(SILENCE_DBFS, 10 * Math.log10(loudest / WINDOW_FRAMES)));
          sums.fill(0);
          at = 0;
        }
      }
    },
    end: () => levels,
  };
}

const ascending = (a: number, b: number): number => a - b;

/** The nearest-rank percentile of sorted values. */
const percentile = (sorted: readonly number[], share: number): number =>
  sorted[Math.max(0, Math.ceil(share * sorted.length) - 1)]!;

/** The median; an even count gives the mean of the two middle values. */
function median(values: readonly number[]): number {
  const sorted = [...values].sort(ascending);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
}

/** The noise and the speech level of one recording (D3d) from its window levels. */
export function measureVoiceLevels(
  levels: readonly number[],
  channels: number,
): VoiceNoiseMeasure {
  const everyWindow = levels.map((_level, index) => index);
  if (levels.length === 0) {
    return { blocks: [], noise: null, speech: SILENCE_DBFS, speechWindows: [], channels };
  }

  const blocks: VoiceNoiseBlock[] = [];
  for (let start = 0; start < levels.length; start += WINDOWS_PER_BLOCK) {
    const sorted = levels.slice(start, start + WINDOWS_PER_BLOCK).sort(ascending);
    const low = percentile(sorted, 0.1);
    const high = percentile(sorted, 0.9);
    const measured =
      sorted.length >= FULL_WINDOWS && high - low >= CONTRAST_DB && low > SILENCE_DBFS;
    blocks.push({ low, high, measured });
  }

  if (!blocks.some((block) => block.measured)) {
    return { blocks, noise: null, speech: median(levels), speechWindows: everyWindow, channels };
  }
  const noise = blocks.map((_block, index) => {
    for (let distance = 0; ; distance += 1) {
      // The earlier block first, so it wins at an equal distance.
      for (const near of [index - distance, index + distance]) {
        if (blocks[near]?.measured === true) return blocks[near]!.low;
      }
    }
  });
  const speechWindows = everyWindow.filter(
    (index) =>
      levels[index]! >= noise[Math.floor(index / WINDOWS_PER_BLOCK)]! + SPEECH_ABOVE_NOISE_DB,
  );
  const speech = median(speechWindows.map((index) => levels[index]!));
  return { blocks, noise, speech, speechWindows, channels };
}

/** The level measure of samples that are all in memory. */
export function measureVoiceNoise(samples: Float32Array, channels: number): VoiceNoiseMeasure {
  const collector = createWindowLevels(channels);
  collector.push(samples);
  return measureVoiceLevels(collector.end(), channels);
}

/**
 * The constant gain of D3, from the window levels of the gain read: it brings
 * the speech level back to that of the recording, over the windows that gave
 * `S`. The chain only lowers, so the gain is from 0 to 12 dB.
 */
export function speechGainFromLevels(
  measured: VoiceNoiseMeasure,
  cleanedLevels: readonly number[],
): { decibels: number; makeup: number } {
  const same = measured.speechWindows
    .filter((index) => index < cleanedLevels.length)
    .map((index) => cleanedLevels[index]!);
  const decibels =
    same.length === 0 ? 0 : clamp(measured.speech - median(same), 0, MAX_GAIN_DB);
  return { decibels, makeup: Number((10 ** (decibels / 20)).toFixed(4)) };
}

/** The gain from the samples of the gain read, when they are all in memory. */
export function speechGain(
  measured: VoiceNoiseMeasure,
  cleaned: Float32Array,
): { decibels: number; makeup: number } {
  const collector = createWindowLevels(measured.channels);
  collector.push(cleaned);
  return speechGainFromLevels(measured, collector.end());
}

// ---------------------------------------------------------------------------
// The clock check and the key of a voice file (D1)
// ---------------------------------------------------------------------------

export type VoiceClockFrame = { time: number; samples: number };

export type VoiceClockResult =
  | { ok: true; t0: number; maxLateness: number }
  | { ok: false; reason: "late" | "gaps"; t0: number | null; maxLateness: number | null };

/** The largest start offset, and the largest lateness of a frame: 20 ms. */
const CLOCK_LIMIT_SECONDS = 0.02;
/** The bounds pass exactly: 1.02 - 1.0 is 0.020000000000000018. */
const CLOCK_TOLERANCE = 1e-6;

/**
 * Whether the decoded sound frames of a recording have one steady clock that
 * starts at most 20 ms after the container (D1, "The clock check"). `t0` is the
 * time of the first frame less the container start; no start counts as 0.
 */
export function checkVoiceClock(
  frames: readonly VoiceClockFrame[],
  sampleRate: number,
  containerStart: number | null,
): VoiceClockResult {
  const noClock = { ok: false, reason: "gaps", t0: null, maxLateness: null } as const;
  const first = frames[0];
  const start = containerStart ?? 0;
  if (
    first === undefined ||
    !(sampleRate > 0) ||
    !Number.isFinite(start) ||
    !frames.every((each) => Number.isFinite(each.time) && Number.isFinite(each.samples))
  ) {
    return noClock;
  }
  const offset = first.time - start;
  if (offset < -CLOCK_TOLERANCE) return { ok: false, reason: "gaps", t0: offset, maxLateness: null };
  const t0 = Math.max(0, offset);
  if (t0 > CLOCK_LIMIT_SECONDS + CLOCK_TOLERANCE) {
    return { ok: false, reason: "late", t0, maxLateness: null };
  }
  let before = 0;
  let maxLateness = 0;
  for (const each of frames) {
    const lateness = each.time - first.time - before / sampleRate;
    maxLateness = Math.max(maxLateness, Math.abs(lateness));
    before += each.samples;
  }
  if (maxLateness > CLOCK_LIMIT_SECONDS + CLOCK_TOLERANCE) {
    return { ok: false, reason: "gaps", t0, maxLateness };
  }
  return { ok: true, t0, maxLateness };
}

/** The key of one voice file (D1): 64 lower-case hex characters. */
export function voiceFileKey(input: {
  fingerprint: string;
  level: VoiceCleanupLevel;
  chainVersion: number;
  ffmpegVersionLine: string;
}): string {
  const { fingerprint, level, chainVersion, ffmpegVersionLine } = input;
  return createHash("sha256")
    .update(JSON.stringify([fingerprint, level, chainVersion, ffmpegVersionLine]))
    .digest("hex");
}
