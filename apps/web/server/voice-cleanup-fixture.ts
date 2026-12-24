/**
 * What the measures of the voice clean-up share (plan task 1.1): the
 * generated fixtures, the generated speech and noises of rule 10, the chain
 * forms of spec D3 (form C), the level measure of spec D3d, the delay of spec
 * D3b, the gain of spec D3 and the clean of one recording. No product code
 * imports this file. Its measure and its `voiceChain` are a reference copy of
 * the product, written on their own; the rules of D4 walk with them. The final
 * chains that the media tests measure are the chains that ship
 * (`SHIPPED_CHAINS`, from `@verbal/compose`).
 *
 * The measure reads the recording: one audio or video file. The gain read and
 * the clean read its plain decode, a FLAC, as the product does.
 *
 * Every level is an RMS level in dBFS. The measure and the gain read every
 * channel of the recording: the level of a window is that of its loudest
 * channel, so a mono file, two equal channels and one channel with sound next
 * to a silent one read the same.
 */
import { execFile } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { promisify } from "node:util";
import { buildVoiceCleanArgs, voiceProbeChain } from "@verbal/compose";

export const RATE = 48_000;

// ---------------------------------------------------------------------------
// The fixtures
// ---------------------------------------------------------------------------

export const FIXTURE_SECONDS = 70;
export const NO_PAUSE_SECONDS = 30;

/** A burst starts each 2 s from 0, and it is on for 1.5 s. */
export const BURST = { periodSeconds: 2, onSeconds: 1.5, hertz: 220, harmonics: 3 } as const;

export const FIXTURE_LEVELS = {
  loudBurst: -12,
  quietBurst: -30,
  roomBurst: -20,
  floor: -50,
  noise: -30,
  hum: [
    { hertz: 50, level: -35 },
    { hertz: 100, level: -41 },
    { hertz: 150, level: -47 },
  ],
  rumble: { hertz: 30, level: -30 },
} as const;

/** The loud bursts end here, and the room bursts start here. */
export const LOUD_UNTIL_SECONDS = 20;
export const ROOM_FROM_SECONDS = 60;

/** The named spans, `[from, to)` in seconds. */
export const FIXTURE_SPANS = {
  room: [60, 70],
  noise: [10, 20],
  clean: [20, 30],
  hum: [40, 50],
  rumble: [50, 60],
} as const;

/** The RMS level of `anoisesrc` pink noise at amplitude 1, for each seed and length used here. */
const PINK = {
  floor: { seed: 1, seconds: FIXTURE_SECONDS, rms: -14.2138 },
  noise: { seed: 11, seconds: 10, rms: -14.3284 },
  noPause: { seed: 1, seconds: NO_PAUSE_SECONDS, rms: -14.1902 },
} as const;

/** A sine with harmonic k at 1/k of the amplitude has this RMS level for a fundamental of 1. */
function burstRms(): number {
  let power = 0;
  for (let k = 1; k <= BURST.harmonics + 1; k += 1) power += 1 / (k * k) / 2;
  return Math.sqrt(power);
}

const amplitude = (level: number, rmsAtOne: number): number => 10 ** (level / 20) / rmsAtOne;

const burstTone = (): string =>
  Array.from({ length: BURST.harmonics + 1 }, (_value, index) => {
    const k = index + 1;
    return `sin(2*PI*${BURST.hertz * k}*t)/${k}`;
  }).join("+");

const burstAmplitude = (level: number): string => amplitude(level, burstRms()).toFixed(8);

const samplesAt = (seconds: number): number => Math.round(seconds * RATE);

const pinkSource = ({ seed, seconds }: { seed: number; seconds: number }): string =>
  `anoisesrc=color=pink:seed=${seed}:amplitude=1:sample_rate=${RATE}:duration=${seconds}`;

const pinkGain = (level: number, { rms }: { rms: number }): string =>
  `volume=volume=${(level - rms).toFixed(4)}dB:precision=double`;

const STEREO = "pan=stereo|c0=c0|c1=c0";

/** The tones of the fixture as one `aevalsrc` expression: bursts, hum and rumble. */
function toneExpression(): string {
  const on = `lt(mod(n,${samplesAt(BURST.periodSeconds)}),${samplesAt(BURST.onSeconds)})`;
  const gain =
    `if(lt(n,${samplesAt(LOUD_UNTIL_SECONDS)}),${burstAmplitude(FIXTURE_LEVELS.loudBurst)},` +
    `if(lt(n,${samplesAt(ROOM_FROM_SECONDS)}),${burstAmplitude(FIXTURE_LEVELS.quietBurst)},` +
    `${burstAmplitude(FIXTURE_LEVELS.roomBurst)}))`;
  const sine = (hertz: number, level: number): string =>
    `${amplitude(level, Math.SQRT1_2).toFixed(8)}*sin(2*PI*${hertz}*t)`;
  const inside = ([from, to]: readonly [number, number]): string =>
    `gte(n,${samplesAt(from)})*lt(n,${samplesAt(to)})`;
  const hum = FIXTURE_LEVELS.hum.map(({ hertz, level }) => sine(hertz, level)).join("+");
  const rumble = sine(FIXTURE_LEVELS.rumble.hertz, FIXTURE_LEVELS.rumble.level);

  return (
    `${on}*${gain}*(${burstTone()})` +
    `+${inside(FIXTURE_SPANS.hum)}*(${hum})` +
    `+${inside(FIXTURE_SPANS.rumble)}*${rumble}`
  );
}

function lavfiArgs(inputs: readonly string[], graph: string, outputPath: string): string[] {
  return [
    "-y",
    ...inputs.flatMap((input) => ["-f", "lavfi", "-i", input]),
    "-filter_complex",
    graph,
    "-map",
    "[out]",
    "-c:a",
    "pcm_f32le",
    "-ar",
    String(RATE),
    outputPath,
  ];
}

/** The argv of the one FFmpeg call that writes the fixture (stereo WAV, float samples). */
export function buildVoiceFixtureArgs(outputPath: string): string[] {
  const [noiseFrom] = FIXTURE_SPANS.noise;
  const graph = [
    `[1:a]${pinkGain(FIXTURE_LEVELS.floor, PINK.floor)}[floor]`,
    `[2:a]${pinkGain(FIXTURE_LEVELS.noise, PINK.noise)},adelay=delays=${noiseFrom * 1000}:all=1[noise]`,
    "[0:a][floor][noise]amix=inputs=3:normalize=0:duration=longest," +
      `atrim=end_sample=${samplesAt(FIXTURE_SECONDS)},${STEREO}[out]`,
  ].join(";");
  return lavfiArgs(
    [
      `aevalsrc=exprs='${toneExpression()}':s=${RATE}:d=${FIXTURE_SECONDS}`,
      pinkSource(PINK.floor),
      pinkSource(PINK.noise),
    ],
    graph,
    outputPath,
  );
}

/** The second fixture (rule 9): the bursts at -20 with no off time, and the floor. */
export function buildNoPauseFixtureArgs(outputPath: string): string[] {
  const tone = `${burstAmplitude(FIXTURE_LEVELS.roomBurst)}*(${burstTone()})`;
  const graph = [
    `[1:a]${pinkGain(FIXTURE_LEVELS.floor, PINK.noPause)}[floor]`,
    "[0:a][floor]amix=inputs=2:normalize=0:duration=longest," +
      `atrim=end_sample=${samplesAt(NO_PAUSE_SECONDS)},${STEREO}[out]`,
  ].join(";");
  return lavfiArgs(
    [`aevalsrc=exprs='${tone}':s=${RATE}:d=${NO_PAUSE_SECONDS}`, pinkSource(PINK.noPause)],
    graph,
    outputPath,
  );
}

/** The argv that puts a fixture in the first of two channels; the second is digital silence. */
export function buildOneChannelArgs(input: string, output: string): string[] {
  return ["-y", "-i", input, "-af", "pan=stereo|c0=c0|c1=0*c0", "-c:a", "pcm_f32le", output];
}

// ---------------------------------------------------------------------------
// The noise measure of D3d
// ---------------------------------------------------------------------------

export const NOISE_WINDOW = 2_400;
export const NOISE_BLOCK_SECONDS = 10;
const CONTRAST_DB = 15;
const FULL_WINDOWS = 10;
/** A block noise at this level or lower is digital silence: there is no noise to remove. */
const SILENCE_DBFS = -120;
const SPEECH_ABOVE_NOISE_DB = 10;

export type VoiceNoise = {
  /** The 10th and 90th percentile of each block, and whether the block has a measure. */
  blocks: { low: number; high: number; measured: boolean }[];
  /** The block noise `N` of each block; `null` is "no measure". */
  noise: number[] | null;
  /** The speech level `S`. */
  speech: number;
  /** The index of each window that gave `S`; the gain of D3 reads the same windows. */
  speechWindows: number[];
  /** The channel count of the read, 1 or 2; the gain read uses the same. */
  channels: number;
};

const ascending = (a: number, b: number): number => (a < b ? -1 : a > b ? 1 : 0);

/** The nearest-rank percentile of sorted values. */
const percentile = (sorted: readonly number[], share: number): number =>
  sorted[Math.max(0, Math.ceil(share * sorted.length) - 1)]!;

/** The median; an even count gives the mean of the two middle values. */
function median(values: readonly number[]): number {
  const sorted = [...values].sort(ascending);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
}

/** The RMS level of the loudest channel of each whole 50 ms window of interleaved samples. */
function windowLevels(samples: Float32Array, channels: number): number[] {
  const size = NOISE_WINDOW * channels;
  const levels: number[] = [];
  for (let start = 0; start + size <= samples.length; start += size) {
    let loudest = 0;
    for (let channel = 0; channel < channels; channel += 1) {
      let sum = 0;
      for (let index = start + channel; index < start + size; index += channels) {
        sum += samples[index]! ** 2;
      }
      loudest = Math.max(loudest, sum);
    }
    levels.push(Math.max(SILENCE_DBFS, 10 * Math.log10(loudest / NOISE_WINDOW)));
  }
  return levels;
}

/**
 * The noise and the speech level of one recording (spec D3d), from its
 * interleaved samples after the low cut and the notches. A window that is not whole does
 * not count. A percentile is the nearest rank.
 */
export function measureVoiceNoise(samples: Float32Array, channels: number): VoiceNoise {
  const windows = windowLevels(samples, channels);
  const everyWindow = windows.map((_level, index) => index);
  if (windows.length === 0) {
    return { blocks: [], noise: null, speech: SILENCE_DBFS, speechWindows: everyWindow, channels };
  }

  const perBlock = (NOISE_BLOCK_SECONDS * RATE) / NOISE_WINDOW;
  const groups: number[][] = [];
  for (let start = 0; start < windows.length; start += perBlock) {
    groups.push(windows.slice(start, start + perBlock));
  }
  const blocks = groups.map((group) => {
    const sorted = [...group].sort(ascending);
    const low = percentile(sorted, 0.1);
    const high = percentile(sorted, 0.9);
    const measured =
      group.length >= FULL_WINDOWS && high - low >= CONTRAST_DB && low > SILENCE_DBFS;
    return { low, high, measured };
  });

  if (!blocks.some((block) => block.measured)) {
    return { blocks, noise: null, speech: median(windows), speechWindows: everyWindow, channels };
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
    (index) => windows[index]! >= noise[Math.floor(index / perBlock)]! + SPEECH_ABOVE_NOISE_DB,
  );
  const speech = median(speechWindows.map((index) => windows[index]!));
  return { blocks, noise, speech, speechWindows, channels };
}

export type VoiceGain = {
  /** `G`, in dB. */
  decibels: number;
  /** `M`, the factor of `makeup`, with 4 decimals. */
  makeup: number;
};

/**
 * The constant gain of D3 from the interleaved samples of the chain with `makeup=1`:
 * it brings the speech level back to that of the recording, over the windows
 * that gave `S`.
 */
export function speechGain(measured: VoiceNoise, cleaned: Float32Array): VoiceGain {
  const windows = windowLevels(cleaned, measured.channels);
  const after = median(measured.speechWindows.map((index) => windows[index]!));
  const decibels = clamp(measured.speech - after, 0, 12);
  return { decibels, makeup: Number((10 ** (decibels / 20)).toFixed(4)) };
}

// ---------------------------------------------------------------------------
// The chains of D3
// ---------------------------------------------------------------------------

export type Level = "light" | "strong";
export const LEVELS: readonly Level[] = ["light", "strong"];

export type VoiceValues = {
  release: number;
  /** `T` is the speech level `S` plus the offset of the level; the ratio is `R`. */
  light: { offset: number; ratio: number };
  strong: { offset: number; ratio: number };
};

/** The values of spec D3, form C (owner order and planner probe, 2026-12-24). */
export const START_VALUES: VoiceValues = {
  release: 2000,
  light: { offset: 9, ratio: 2 },
  strong: { offset: 6, ratio: 4 },
};

/**
 * The values after the rules of D4 (task 1.1, run 16163, with `link=maximum`).
 * The walk must end at them, and the shipped chains hold them.
 */
export const FINAL_VALUES: VoiceValues = structuredClone(START_VALUES);

export const PRE_FILTER = [
  "highpass=f=80",
  "highpass=f=80",
  // Spec D3: the notches at 100 Hz and above are 2 Hz wide (D4 rule 10, the notch walk).
  ...[50, 100, 150, 60, 120, 180].map(
    (hertz) => `bandreject=f=${hertz}:width_type=h:width=${hertz < 100 ? 4 : 2}`,
  ),
].join(",");

const clamp = (value: number, low: number, high: number): number =>
  Math.min(high, Math.max(low, value));

const thresholdFor = (values: VoiceValues, level: Level, speech: number): string =>
  clamp(speech + values[level].offset, -40, -10).toFixed(1);

const levelFilter = (values: VoiceValues, level: Level, threshold: string, makeup = 1): string =>
  `acompressor=threshold=${threshold}dB:ratio=${values[level].ratio}:attack=10:` +
  `release=${values.release}:knee=1:link=maximum:makeup=${makeup === 1 ? "1" : makeup.toFixed(4)},` +
  "alimiter=limit=0.891:level=0";

/**
 * The chain of one level over one recording; `makeup` is `M` of its gain, 1 for
 * the gain read. With "no measure", `S` is the median of all windows.
 */
export function voiceChain(
  values: VoiceValues,
  level: Level,
  measured: VoiceNoise,
  makeup = 1,
): string {
  const threshold = thresholdFor(values, level, measured.speech);
  return `${PRE_FILTER},${levelFilter(values, level, threshold, makeup)}`;
}

/** The probe form of a chain (D3b): `T` -24 and `M` 1. */
export function probeChain(values: VoiceValues, level: Level): string {
  return `${PRE_FILTER},${levelFilter(values, level, (-24).toFixed(1))}`;
}

/** The chain forms that a clean can use: a reference copy, or the ones that ship. */
export type Chains = {
  chain(level: Level, measured: VoiceNoise, makeup?: number): string;
  probe(level: Level): string;
};

export const referenceChains = (values: VoiceValues): Chains => ({
  chain: (level, measured, makeup) => voiceChain(values, level, measured, makeup),
  probe: (level) => probeChain(values, level),
});

/** The chains of `VOICE_CLEANUP_CHAINS`, with `T` and `M` filled by the product. */
export const SHIPPED_CHAINS: Chains = {
  chain(level, measured, makeup = 1) {
    // With no delay and no offset, the `-af` value is the chain alone.
    const args = buildVoiceCleanArgs({
      scratchPath: "scratch.flac",
      output: "out.part",
      level,
      measure: measured,
      delaySamples: 0,
      makeup,
      offsetSamples: 0,
      channels: measured.channels,
    });
    return args[args.indexOf("-af") + 1]!;
  },
  probe: voiceProbeChain,
};

/** The pass filter of D3b. */
export function compensated(chain: string, delay: number): string {
  if (delay === 0) return chain;
  return `apad=pad_len=${delay},${chain},atrim=start_sample=${delay},asetpts=PTS-STARTPTS`;
}

/** The argv of the noise measure of D3d. */
export function buildVoiceMeasureArgs(input: string, channels: number): string[] {
  return [
    "-v",
    "error",
    "-i",
    `file:${input}`,
    "-map",
    "0:a:0",
    "-af",
    PRE_FILTER,
    "-ac",
    String(channels),
    "-ar",
    String(RATE),
    "-f",
    "f32le",
    "pipe:1",
  ];
}

// ---------------------------------------------------------------------------
// The calls of FFmpeg
// ---------------------------------------------------------------------------

const execute = promisify(execFile);

/** One FFmpeg call may take this long. A call that hangs then fails its test. */
export const CALL_MS = 120_000;

export async function ffmpeg(
  args: readonly string[],
): Promise<{ stdout: Buffer; stderr: string }> {
  const { stdout, stderr } = await execute("ffmpeg", ["-hide_banner", "-nostats", ...args], {
    encoding: "buffer",
    maxBuffer: 256 * 1024 * 1024,
    timeout: CALL_MS,
    killSignal: "SIGKILL",
  });
  return { stdout, stderr: stderr.toString("utf8") };
}

function floats(stdout: Buffer): Float32Array {
  const bytes = stdout.buffer.slice(stdout.byteOffset, stdout.byteOffset + stdout.byteLength);
  return new Float32Array(bytes as ArrayBuffer);
}

/** Channel 1 as float samples, after an optional filter. */
export async function samplesOf(file: string, filter?: string): Promise<Float32Array> {
  const { stdout } = await ffmpeg([
    "-v",
    "error",
    "-i",
    file,
    "-af",
    `${filter === undefined ? "" : `${filter},`}pan=mono|c0=c0`,
    "-f",
    "f32le",
    "-ar",
    String(RATE),
    "pipe:1",
  ]);
  return floats(stdout);
}

/** The channel count that the measure reads: 1 or 2; more than 2 gives 2. */
async function channelsOf(input: string): Promise<number> {
  const { stdout } = await execute(
    "ffprobe",
    [
      "-v",
      "error",
      "-select_streams",
      "a:0",
      "-show_entries",
      "stream=channels",
      "-of",
      "csv=p=0",
      `file:${input}`,
    ],
    { timeout: CALL_MS, killSignal: "SIGKILL" },
  );
  const channels = Number.parseInt(stdout, 10);
  if (!(channels >= 1)) throw new Error("the recording has no sound channel");
  return Math.min(channels, 2);
}

export async function measureRecording(input: string): Promise<VoiceNoise> {
  const channels = await channelsOf(input);
  const { stdout } = await ffmpeg(buildVoiceMeasureArgs(input, channels));
  return measureVoiceNoise(floats(stdout), channels);
}

/** The argv of the plain decode of a recording that the gain read and the clean read. */
export function buildVoiceScratchArgs(input: string, output: string): string[] {
  return [
    "-y",
    "-i",
    `file:${input}`,
    "-map",
    "0:a:0",
    "-ar",
    String(RATE),
    "-c:a",
    "flac",
    "-sample_fmt",
    "s16",
    output,
  ];
}

/** The delay of one chain in samples, by the probe of D3b. */
export async function probeDelay(chain: string): Promise<number> {
  const { stdout } = await ffmpeg([
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "aevalsrc=exprs=if(gte(n\\,24000)\\,0.5*sin(2*PI*1000*t)\\,0):s=48000:d=1.5",
    "-af",
    chain,
    "-f",
    "s16le",
    "-ac",
    "1",
    "-ar",
    "48000",
    "pipe:1",
  ]);
  for (let index = 0; index < stdout.length / 2; index += 1) {
    if (Math.abs(stdout.readInt16LE(index * 2)) > 328) return index - 24_000;
  }
  throw new Error("the delay probe heard no onset");
}

/** The gain read of D3: the chain with `makeup=1` and its compensation, as a stream. */
export async function readGain(
  input: string,
  chain: string,
  delay: number,
  measured: VoiceNoise,
): Promise<VoiceGain> {
  const { stdout } = await ffmpeg([
    "-v",
    "error",
    "-i",
    `file:${input}`,
    "-map",
    "0:a:0",
    "-af",
    compensated(chain, delay),
    "-ac",
    String(measured.channels),
    "-ar",
    String(RATE),
    "-f",
    "f32le",
    "pipe:1",
  ]);
  return speechGain(measured, floats(stdout));
}

/** The clean of one recording: the chain with its compensation, at 48 kHz. */
export async function runPass(
  input: string,
  output: string,
  chain: string,
  delay: number,
): Promise<number> {
  const started = performance.now();
  await ffmpeg([
    "-y",
    "-i",
    `file:${input}`,
    "-map",
    "0:a:0",
    "-af",
    compensated(chain, delay),
    "-c:a",
    "pcm_f32le",
    "-ar",
    String(RATE),
    output,
  ]);
  return (performance.now() - started) / 1000;
}

/**
 * The clean of one recording by one shipped level, as the product does it: the level
 * measure, the FLAC decode, the delay, the gain and the pass. It writes the
 * decode to `scratch` and the cleaned sound to `output`.
 */
export async function cleanRecording(
  input: string,
  level: Level,
  scratch: string,
  output: string,
): Promise<{ chain: string; delay: number; gainDb: number }> {
  const measured = await measureRecording(input);
  await ffmpeg(buildVoiceScratchArgs(input, scratch));
  const delay = await probeDelay(SHIPPED_CHAINS.probe(level));
  const gain = await readGain(scratch, SHIPPED_CHAINS.chain(level, measured), delay, measured);
  const chain = SHIPPED_CHAINS.chain(level, measured, gain.makeup);
  await runPass(scratch, output, chain, delay);
  return { chain, delay, gainDb: gain.decibels };
}

// ---------------------------------------------------------------------------
// The generated speech and the noises of rule 10 (plan task 1.1)
// ---------------------------------------------------------------------------

/** The seeded generator mulberry32: values from 0 to 1. */
export function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

/** White noise with a normal spread and an RMS of 1. */
function white(random: () => number, length: number): Float64Array {
  return Float64Array.from({ length }, () => {
    const radius = Math.sqrt(-2 * Math.log(1 - random()));
    return radius * Math.cos(2 * Math.PI * random());
  });
}

/** A second-order Butterworth low pass or high pass. */
function butterworth(input: Float64Array, hertz: number, kind: "low" | "high"): Float64Array {
  const w = (2 * Math.PI * hertz) / RATE;
  const alpha = Math.sin(w) / Math.SQRT2;
  const cos = Math.cos(w);
  const b0 = kind === "low" ? (1 - cos) / 2 : (1 + cos) / 2;
  const b1 = kind === "low" ? 1 - cos : -(1 + cos);
  const a0 = 1 + alpha;
  const output = new Float64Array(input.length);
  let [x1, x2, y1, y2] = [0, 0, 0, 0];
  for (let index = 0; index < input.length; index += 1) {
    const x = input[index]!;
    const y = (b0 * x + b1 * x1 + b0 * x2 + 2 * cos * y1 - (1 - alpha) * y2) / a0;
    [x2, x1, y2, y1] = [x1, x, y1, y];
    output[index] = y;
  }
  return output;
}

/** A two-pole resonator with a gain of 1 at 0 Hz (Klatt). */
function resonate(input: Float64Array, hertz: number, width: number): Float64Array {
  const c = -Math.exp((-2 * Math.PI * width) / RATE);
  const b = 2 * Math.exp((-Math.PI * width) / RATE) * Math.cos((2 * Math.PI * hertz) / RATE);
  const a = 1 - b - c;
  const output = new Float64Array(input.length);
  let [y1, y2] = [0, 0];
  for (let index = 0; index < input.length; index += 1) {
    const y = a * input[index]! + b * y1 + c * y2;
    [y2, y1] = [y1, y];
    output[index] = y;
  }
  return output;
}

const rmsOf = (values: ArrayLike<number>): number => {
  let sum = 0;
  for (let index = 0; index < values.length; index += 1) sum += values[index]! ** 2;
  return Math.sqrt(sum / values.length);
};

const atRms = (values: Float64Array, rms: number): Float64Array => {
  const gain = rms / rmsOf(values);
  return values.map((value) => value * gain);
};

/** F1, F2 and F3 of six vowels (a, i, u, e, o, ae), in Hz. */
const VOWELS = [
  [730, 1090, 2440],
  [270, 2290, 3010],
  [300, 870, 2240],
  [530, 1840, 2480],
  [570, 840, 2410],
  [660, 1720, 2410],
] as const;
const FORMANT_WIDTHS = [60, 90, 150, 200, 250] as const;
const UPPER_FORMANTS = [3500, 4500] as const;

/** The band of each noise consonant, in Hz, and its level against a vowel, in dB. */
const FRICATIVES = {
  s: { low: 4500, high: 10_000, level: -8 },
  sh: { low: 2200, high: 6500, level: -6 },
  f: { low: 1500, high: 12_000, level: -18 },
} as const;
const STOPS = {
  t: { low: 3000, high: 8000, level: -10 },
  k: { low: 1500, high: 4000, level: -10 },
  p: { low: 1500, high: 6000, level: -10 },
} as const;
const BREATH_DB = -20;
const CONSONANTS = ["none", "s", "sh", "f", "t", "k", "p"] as const;
const VOWEL_RMS = 0.1;
const EDGE = RATE / 200;

/** A 5 ms fade at each end. */
function faded(values: Float64Array): Float64Array {
  const edge = Math.min(EDGE, Math.floor(values.length / 2));
  return values.map((value, index) => {
    const near = Math.min(index, values.length - 1 - index);
    return near < edge ? value * (near / edge) : value;
  });
}

function noiseBurst(
  random: () => number,
  samples: number,
  { low, high }: { low: number; high: number },
  level: number,
): Float64Array {
  const band = butterworth(
    butterworth(butterworth(butterworth(white(random, samples), low, "high"), low, "high"), high, "low"),
    high,
    "low",
  );
  return faded(atRms(band, VOWEL_RMS * 10 ** (level / 20)));
}

/**
 * The generated speech of rule 10: pauses of 0.4 to 1.5 s of digital silence
 * and phrases of 2 to 4.5 s, the first pause first. A syllable is an optional
 * consonant (each of the seven choices as often) and a vowel of 80 to 220 ms: a
 * pulse train through five resonators in a row. A fricative is 60 to 140 ms.
 *
 * With `held`, the pulses stay at `f0` on one clock over the whole sound. Else
 * the pitch moves as in speech: over each phrase it falls from 1.1 to 0.88
 * times `f0`, each vowel bends it by `1 + m sin(pi x)` with `m` from -0.08 to
 * 0.08, and each period is off by up to 1 %. The pitch has its own seeded
 * generator, so both kinds have the same syllables. Its speech level (the median of the 50 ms windows that are 30 dB or
 * less below the median of all windows) is -20 dBFS.
 */
export function generatedSpeech(
  seed: number,
  f0: number,
  { held = false, seconds = 60 }: { held?: boolean; seconds?: number } = {},
): Float32Array {
  const random = mulberry32(seed);
  const pitch = mulberry32(seed + 1000);
  const between = (low: number, high: number): number => low + (high - low) * random();
  const length = seconds * RATE;
  const output = new Float64Array(length);
  const period = Math.round(RATE / f0);
  let at = 0;
  const add = (part: Float64Array) => {
    for (let index = 0; index < part.length && at + index < length; index += 1) {
      output[at + index] = part[index]!;
    }
    at += part.length;
  };
  const silence = (time: number) => {
    at += Math.round(time * RATE);
  };
  while (at < length) {
    silence(between(0.4, 1.5));
    const start = at;
    const end = at + Math.round(between(2, 4.5) * RATE);
    while (at < Math.min(end, length)) {
      const consonant = CONSONANTS[Math.floor(random() * CONSONANTS.length)]!;
      if (consonant === "s" || consonant === "sh" || consonant === "f") {
        const form = FRICATIVES[consonant];
        add(noiseBurst(random, Math.round(between(0.06, 0.14) * RATE), form, form.level));
      } else if (consonant !== "none") {
        const form = STOPS[consonant];
        silence(0.04);
        add(noiseBurst(random, Math.round(0.008 * RATE), form, form.level));
        add(noiseBurst(random, Math.round(0.03 * RATE), { low: 1500, high: 12_000 }, BREATH_DB));
      }
      const formants = VOWELS[Math.floor(random() * VOWELS.length)]!;
      const samples = Math.round(between(0.08, 0.22) * RATE);
      let voiced: Float64Array<ArrayBufferLike> = new Float64Array(samples);
      if (held) {
        for (let index = 0; index < samples; index += 1) {
          if ((at + index) % period === 0) voiced[index] = 1;
        }
      } else {
        const bend = 0.16 * pitch() - 0.08;
        for (let position = 0; position < samples; ) {
          voiced[Math.floor(position)] = 1;
          const inPhrase = Math.min(1, (at + position - start) / (end - start));
          const hertz = f0 * (1.1 - 0.22 * inPhrase) * (1 + bend * Math.sin((Math.PI * position) / samples));
          position += (RATE / hertz) * (1 + 0.01 * (2 * pitch() - 1));
        }
      }
      [...formants, ...UPPER_FORMANTS].forEach((hertz, index) => {
        voiced = resonate(voiced, hertz, FORMANT_WIDTHS[index]!);
      });
      add(faded(atRms(voiced, VOWEL_RMS)));
    }
  }
  const levels: number[] = [];
  for (let start = 0; start + NOISE_WINDOW <= length; start += NOISE_WINDOW) {
    const rms = rmsOf(output.subarray(start, start + NOISE_WINDOW));
    levels.push(Math.max(SILENCE_DBFS, 20 * Math.log10(rms)));
  }
  const middle = median(levels);
  const gain = 10 ** ((-20 - median(levels.filter((value) => value >= middle - 30))) / 20);
  return Float32Array.from(output, (value) => value * gain);
}

export const NOISE_KINDS = ["pink", "brown", "fan", "hiss"] as const;
export type NoiseKind = (typeof NOISE_KINDS)[number];
const FAN_TONES = [50, 100, 150, 120, 240] as const;
/** The level of each tone of the fan against its broad noise, in dB. */
const FAN_TONE_DB = -10;

/** White noise through the pink filter of Paul Kellet. */
function pink(input: Float64Array): Float64Array {
  let [b0, b1, b2, b3, b4, b5, b6] = [0, 0, 0, 0, 0, 0, 0];
  return input.map((x) => {
    b0 = 0.99886 * b0 + x * 0.0555179;
    b1 = 0.99332 * b1 + x * 0.0750759;
    b2 = 0.969 * b2 + x * 0.153852;
    b3 = 0.8665 * b3 + x * 0.3104856;
    b4 = 0.55 * b4 + x * 0.5329522;
    b5 = -0.7616 * b5 - x * 0.016898;
    const y = b0 + b1 + b2 + b3 + b4 + b5 + b6 + x * 0.5362;
    b6 = x * 0.115926;
    return y;
  });
}

/**
 * One noise of rule 10 with an RMS of 1. Brown noise is a leaky sum (corner
 * 20 Hz). The fan is pink noise plus noise through a resonance at 400 Hz (both
 * at one level) and tones at 50, 100, 150, 120 and 240 Hz. The hiss is white
 * noise through a fourth-order high pass at 3 kHz.
 */
export function generatedNoise(kind: NoiseKind, seed: number, length: number): Float32Array {
  const random = mulberry32(seed);
  let noise: Float64Array<ArrayBufferLike>;
  if (kind === "pink") {
    noise = pink(white(random, length));
  } else if (kind === "brown") {
    const leak = Math.exp((-2 * Math.PI * 20) / RATE);
    let sum = 0;
    noise = white(random, length).map((x) => (sum = leak * sum + x));
  } else if (kind === "hiss") {
    noise = butterworth(butterworth(white(random, length), 3000, "high"), 3000, "high");
  } else {
    const falling = atRms(pink(white(random, length)), 1);
    const bump = atRms(resonate(white(random, length), 400, 150), 1);
    const broad = atRms(falling.map((value, index) => value + bump[index]!), 1);
    const amplitude = Math.SQRT2 * 10 ** (FAN_TONE_DB / 20);
    noise = broad.map((value, index) =>
      FAN_TONES.reduce((sum, hertz) => sum + amplitude * Math.sin((2 * Math.PI * hertz * index) / RATE), value),
    );
  }
  return Float32Array.from(atRms(noise, 1));
}

/** A mono WAV file of 32-bit floats at 48 kHz. */
export async function writeFloatWav(file: string, samples: Float32Array): Promise<void> {
  const header = Buffer.alloc(44);
  const bytes = samples.length * 4;
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + bytes, 4);
  header.write("WAVEfmt ", 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(3, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(RATE, 24);
  header.writeUInt32LE(RATE * 4, 28);
  header.writeUInt16LE(4, 32);
  header.writeUInt16LE(32, 34);
  header.write("data", 36);
  header.writeUInt32LE(bytes, 40);
  const data = Buffer.from(samples.buffer, samples.byteOffset, bytes);
  await writeFile(file, Buffer.concat([header, data]));
}
