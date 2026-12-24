/**
 * The measure of the voice clean-up chains, form C (spec D3, D3b, D3d and D4,
 * plan task 1.1): the rules on the generated fixtures. Rule 10 is in
 * `voice-cleanup-core.measure.integration.test.ts` (generated speech) and in
 * `voice-cleanup-speech.measure.test.ts` (private recordings).
 *
 * The test makes the generated fixtures (the fixture, the file with no pause,
 * and each of them with its sound in one channel only), measures the level of
 * each recording (D3d) and the delay of each chain (D3b), walks the rules of D4 in their order
 * from the values before the measure, and prints each step as `name=value` with
 * the FFmpeg version line. Then it asserts the acceptance numbers with the final
 * chains: the chains that ship, from `VOICE_CLEANUP_CHAINS`. The walk uses the
 * reference copy of `voice-cleanup-fixture.ts`, and one test compares that
 * copy with the product. It skips only when `ffmpeg` is absent.
 *
 * Each output has the constant gain of D3, which brings the speech level back
 * to that of the recording. The measure reads the fixture; the gain read and
 * the clean read a FLAC of it (48 kHz, 16 bit), as the product does.
 *
 * How each number is taken:
 * - A span is one of the named spans: room, noise, clean, hum and rumble. In
 *   each 2 s cycle, a burst is 0.5 s to 1.4 s and a gap is 1.6 s to 1.9 s.
 * - A level is the RMS of channel 1. Several windows of one level are joined.
 * - The loud bursts of rule 5 are from 0 to 20 s, the quiet ones from 20 to
 *   40 s, where no hum or rumble is added.
 * - The steady level of a burst for its onset (rule 6a) is its RMS from 50 to
 *   150 ms: the level that the start of this burst reaches.
 * - The rise in a gap (rule 8b) is the largest climb from one 50 ms window to a
 *   later one, in steps of 10 ms.
 * - A gap counts for rules 8 and 8b when its level is less than 45 dB below the
 *   level of the bursts of its span in the same file. A quieter gap cannot be
 *   heard. Rule 8 compares each pair of counted gaps of a span.
 * - Rules 2C, 5, 6, 8, 8b and 9 also hold on the one-channel files, measured on
 *   the channel with sound. The loudest 50 ms of the silent channel of each of
 *   their outputs is -80 dBFS or less.
 * - The offset of `T` and the ratio are values of each level. The release is one
 *   value for both levels. Rules 8 and 8b raise that release.
 * - The speech change of rule 9 is over the whole second fixture.
 *
 * Rule 7 is a wall time, so it is printed and never asserted.
 */
import { execFile, execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import {
  buildVoiceCleanArgs,
  buildVoiceMeasureArgs,
  createF32leReader,
  createWindowLevels,
  measureVoiceLevels,
  speechGainFromLevels,
} from "@verbal/compose";
import { spawnProcess } from "@verbal/media";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  BURST,
  buildNoPauseFixtureArgs,
  buildOneChannelArgs,
  buildVoiceFixtureArgs,
  buildVoiceScratchArgs,
  CALL_MS,
  ffmpeg,
  FINAL_VALUES as FINAL,
  FIXTURE_LEVELS,
  FIXTURE_SECONDS,
  FIXTURE_SPANS,
  LEVELS,
  LOUD_UNTIL_SECONDS,
  measureRecording,
  probeChain,
  probeDelay,
  RATE,
  readGain,
  referenceChains,
  runPass,
  samplesOf,
  SHIPPED_CHAINS,
  START_VALUES,
  voiceChain,
  type Chains,
  type Level,
  type VoiceNoise,
  type VoiceValues,
} from "./voice-cleanup-fixture";
import { createVoiceDelayCache } from "./voice-delay";

function hasBinary(name: string): boolean {
  try {
    execFileSync(name, ["-version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

const ffmpegAvailable = hasBinary("ffmpeg");
const execute = promisify(execFile);
const TEST_MS = 900_000;

/** The chain forms of spec D3, form C, with the places of `T` and `R`. */
const PRE =
  "highpass=f=80,highpass=f=80,bandreject=f=50:width_type=h:width=4,bandreject=f=100:width_type=h:width=2," +
  "bandreject=f=150:width_type=h:width=2,bandreject=f=60:width_type=h:width=4," +
  "bandreject=f=120:width_type=h:width=2,bandreject=f=180:width_type=h:width=2";
const levelForm = (threshold: string, ratio: number): string =>
  `acompressor=threshold=${threshold}dB:ratio=${ratio}:attack=10:release=2000:knee=1:link=maximum:makeup=1,` +
  "alimiter=limit=0.891:level=0";

// ---------------------------------------------------------------------------
// The meters
// ---------------------------------------------------------------------------

type Window = readonly [from: number, to: number];
type SpanName = keyof typeof FIXTURE_SPANS;
const SPANS = Object.keys(FIXTURE_SPANS) as SpanName[];

const ONSET_WINDOW = RATE / 200;
const ONSET_HOLD = RATE / 50;
const ONSET_FILTER = "aformat=sample_fmts=dblp,bandpass=f=220:width_type=h:width=40";
const bandpass = (hertz: number): string =>
  `aformat=sample_fmts=dblp,bandpass=f=${hertz}:width_type=h:width=10`;

/** The start of each cycle inside `[from, to)`. */
function cycles([from, to]: Window): number[] {
  const starts: number[] = [];
  for (let start = from; start < to; start += BURST.periodSeconds) starts.push(start);
  return starts;
}

const bursts = (span: Window): Window[] => cycles(span).map((start) => [start + 0.5, start + 1.4]);
const gaps = (span: Window): Window[] => cycles(span).map((start) => [start + 1.6, start + 1.9]);

/** The RMS level of the joined windows, in dBFS. */
function level(samples: Float32Array, windows: readonly Window[]): number {
  let sum = 0;
  let count = 0;
  for (const [from, to] of windows) {
    for (let index = Math.round(from * RATE); index < Math.round(to * RATE); index += 1) {
      sum += (samples[index] ?? 0) ** 2;
      count += 1;
    }
  }
  return 10 * Math.log10(sum / count);
}

/** The largest climb of the 50 ms level from one window to a later one. */
function riseIn(samples: Float32Array, [from, to]: Window): number {
  let lowest = Number.POSITIVE_INFINITY;
  let rise = 0;
  for (let step = 0; from + step * 0.01 + 0.05 <= to + 1e-9; step += 1) {
    const at = level(samples, [[from + step * 0.01, from + step * 0.01 + 0.05]]);
    lowest = Math.min(lowest, at);
    rise = Math.max(rise, at - lowest);
    if (!Number.isFinite(at)) return Number.NaN;
  }
  return rise;
}

/**
 * The first sample from which the 5 ms RMS stays above the steady RMS of the
 * burst less 6 dB for 20 ms (rule 6a). `null` when the signal does not rise.
 */
function onsetOf(filtered: Float32Array, start: number): number | null {
  const threshold = 10 ** ((level(filtered, [[start + 0.05, start + 0.15]]) - 6) / 20);
  const first = Math.max(0, Math.round((start - 0.2) * RATE));
  const last = Math.round((start + 0.5) * RATE);
  const power = (index: number): number => (index < 0 ? 0 : (filtered[index] ?? 0) ** 2);
  let sum = 0;
  for (let index = first - ONSET_WINDOW; index < first; index += 1) sum += power(index);
  if (!(threshold > 0)) return null;
  let run = 0;
  for (let index = first; index < last + ONSET_HOLD; index += 1) {
    sum += power(index) - power(index - ONSET_WINDOW);
    run = Math.sqrt(Math.max(0, sum) / ONSET_WINDOW) > threshold ? run + 1 : 0;
    if (run === ONSET_HOLD) {
      const onset = index - ONSET_HOLD + 1;
      return onset === first || onset >= last ? null : onset;
    }
  }
  return null;
}

type Measure = {
  bursts: Record<SpanName, number>;
  gaps: Record<SpanName, number>;
  hum50: number;
  rumble30: number;
  loud: number;
  quiet: number;
  /** All the sound, and all the bursts. */
  total: number;
  speech: number;
  /** The level of each gap, and the rise inside each gap. */
  floors: Record<SpanName, number[]>;
  rises: Record<SpanName, number[]>;
  /** The onset of the first burst of each span, in samples. */
  onsets: Record<SpanName, number | null>;
};

const perSpan = <T>(value: (span: SpanName) => T): Record<SpanName, T> =>
  Object.fromEntries(SPANS.map((span) => [span, value(span)])) as Record<SpanName, T>;

async function measureFile(file: string): Promise<Measure> {
  const samples = await samplesOf(file);
  const hum = await samplesOf(file, bandpass(50));
  const rumble = await samplesOf(file, bandpass(30));
  const onsetBand = await samplesOf(file, ONSET_FILTER);
  const all: Window = [0, FIXTURE_SECONDS];
  return {
    bursts: perSpan((span) => level(samples, bursts(FIXTURE_SPANS[span]))),
    gaps: perSpan((span) => level(samples, gaps(FIXTURE_SPANS[span]))),
    hum50: level(hum, [FIXTURE_SPANS.hum]),
    rumble30: level(rumble, [FIXTURE_SPANS.rumble]),
    loud: level(samples, bursts([0, LOUD_UNTIL_SECONDS])),
    quiet: level(samples, bursts([LOUD_UNTIL_SECONDS, 2 * LOUD_UNTIL_SECONDS])),
    total: level(samples, [all]),
    speech: level(samples, bursts(all)),
    floors: perSpan((span) => gaps(FIXTURE_SPANS[span]).map((gap) => level(samples, [gap]))),
    rises: perSpan((span) => gaps(FIXTURE_SPANS[span]).map((gap) => riseIn(samples, gap))),
    onsets: perSpan((span) => onsetOf(onsetBand, FIXTURE_SPANS[span][0])),
  };
}

/** A gap this far below the speech of its span, or farther, cannot be heard. */
const AUDIBLE_DB = 45;

const counted = (measure: Measure, span: SpanName, gap: number): boolean =>
  measure.bursts[span] - measure.floors[span][gap]! < AUDIBLE_DB;

const countedGaps = (measure: Measure, span: SpanName): number[] =>
  measure.floors[span].map((_level, gap) => gap).filter((gap) => counted(measure, span, gap));

// ---------------------------------------------------------------------------
// The rules
// ---------------------------------------------------------------------------

type Verdict = { pass: boolean; value: number; limit: string };
type Outputs = Record<Level, Measure>;
/** The change of the speech level of the second fixture with each level. */
type NoPause = Record<Level, number>;

const finite = (...values: readonly (number | null)[]): boolean =>
  values.every((value) => value !== null && Number.isFinite(value));

function verdict(
  value: number,
  limit: string,
  holds: boolean,
  from: readonly (number | null)[],
): Verdict {
  return { pass: finite(...from) && holds, value: finite(...from) ? value : Number.NaN, limit };
}

function quieter(source: number, out: number): Verdict {
  const value = out - source;
  return verdict(value, "<=-15 dB", value <= -15, [source, out]);
}

/** How much smaller the level gap between the loud and the quiet bursts is. */
const gapSmaller = (source: Measure, out: Measure): number =>
  source.loud - source.quiet - (out.loud - out.quiet);

function levelling(source: Measure, light: Measure): Verdict {
  const value = gapSmaller(source, light);
  return verdict(value, ">=6 dB", value >= 6, [source.loud, source.quiet, light.loud, light.quiet]);
}

function strongerEvens(source: Measure, out: Outputs): Verdict {
  const value = gapSmaller(source, out.strong) - gapSmaller(source, out.light);
  return verdict(value, ">=4 dB", value >= 4, [
    source.loud,
    source.quiet,
    out.light.loud,
    out.light.quiet,
    out.strong.loud,
    out.strong.quiet,
  ]);
}

/** The largest onset move over the spans, in milliseconds. */
function place(source: Measure, out: Measure): Verdict {
  const moves = SPANS.map((span) => {
    const [was, is] = [source.onsets[span], out.onsets[span]];
    return was === null || is === null ? Number.NaN : ((is - was) / RATE) * 1000;
  });
  const value = moves.reduce((a, b) => (Math.abs(b) > Math.abs(a) || Number.isNaN(b) ? b : a));
  return verdict(value, "<=5 ms", Math.abs(value) <= 5, moves);
}

function quietChange(source: Measure, out: Measure): Verdict {
  const value = out.bursts.clean - source.bursts.clean;
  return verdict(value, "-3..+12 dB", value >= -3 && value <= 12, [
    source.bursts.clean,
    out.bursts.clean,
  ]);
}

function quietNoise(source: Measure, out: Measure): Verdict {
  const value = out.gaps.clean - source.gaps.clean;
  return verdict(value, "<=0 dB", value <= 0, [source.gaps.clean, out.gaps.clean]);
}

/**
 * How much more two counted gaps of one span differ than the same two gaps of
 * the source; 0 when no span has two counted gaps.
 */
function floorStability(source: Measure, out: Measure): Verdict {
  const excess = SPANS.flatMap((span) => {
    const gaps = countedGaps(out, span);
    return gaps.flatMap((a, index) =>
      gaps
        .slice(index + 1)
        .map(
          (b) =>
            Math.abs(out.floors[span][a]! - out.floors[span][b]!) -
            Math.abs(source.floors[span][a]! - source.floors[span][b]!),
        ),
    );
  });
  const value = Math.max(0, ...excess);
  const levels = SPANS.flatMap((span) => [...source.floors[span], ...out.floors[span]]);
  return verdict(value, "<=source+2 dB", value <= 2, levels);
}

/** The largest climb inside one counted gap over the climb of the same gap of the source. */
function breathing(source: Measure, out: Measure): Verdict {
  const excess = SPANS.flatMap((span) =>
    countedGaps(out, span).map((gap) => out.rises[span][gap]! - source.rises[span][gap]!),
  );
  const value = Math.max(0, ...excess);
  const all = SPANS.flatMap((span) => [...out.rises[span], ...out.floors[span]]);
  return verdict(value, "<=source+2 dB", value <= 2, all);
}

function noPauseSpeech(change: number): Verdict {
  return verdict(change, "-3..+0.5 dB", change >= -3 && change <= 0.5, [change]);
}

/** Each rule of D4 that the tests assert, by name. */
function judge(source: Measure, out: Outputs, noPause: NoPause): Record<string, Verdict> {
  return {
    rule2c_strong_evens_more: strongerEvens(source, out),
    rule3_hum_light: quieter(source.hum50, out.light.hum50),
    rule4_rumble_light: quieter(source.rumble30, out.light.rumble30),
    rule5_level_gap_light: levelling(source, out.light),
    rule6a_place_light: place(source, out.light),
    rule6a_place_strong: place(source, out.strong),
    rule6b_quiet_speech_light: quietChange(source, out.light),
    rule6b_quiet_speech_strong: quietChange(source, out.strong),
    rule6c_quiet_noise_light: quietNoise(source, out.light),
    rule6c_quiet_noise_strong: quietNoise(source, out.strong),
    rule8_floor_stability_light: floorStability(source, out.light),
    rule8_floor_stability_strong: floorStability(source, out.strong),
    rule8b_breathing_light: breathing(source, out.light),
    rule8b_breathing_strong: breathing(source, out.strong),
    rule9_no_pause_light: noPauseSpeech(noPause.light),
    rule9_no_pause_strong: noPauseSpeech(noPause.strong),
  };
}

/** The loudest 50 ms of the silent channel; -200 for digital silence. */
function silentChannel(loudest: number): Verdict {
  return verdict(loudest, "<=-80 dBFS", loudest <= -80, [loudest]);
}

/** Each rule that the one-channel files hold (spec D4), by name. */
function judgeOne(
  source: Measure,
  out: Outputs,
  noPause: NoPause,
  silent: Record<Level, number>,
): Record<string, Verdict> {
  return {
    one_channel_rule2c_strong_evens_more: strongerEvens(source, out),
    one_channel_rule5_level_gap_light: levelling(source, out.light),
    one_channel_rule6a_place_light: place(source, out.light),
    one_channel_rule6a_place_strong: place(source, out.strong),
    one_channel_rule6b_quiet_speech_light: quietChange(source, out.light),
    one_channel_rule6b_quiet_speech_strong: quietChange(source, out.strong),
    one_channel_rule6c_quiet_noise_light: quietNoise(source, out.light),
    one_channel_rule6c_quiet_noise_strong: quietNoise(source, out.strong),
    one_channel_rule8_floor_stability_light: floorStability(source, out.light),
    one_channel_rule8_floor_stability_strong: floorStability(source, out.strong),
    one_channel_rule8b_breathing_light: breathing(source, out.light),
    one_channel_rule8b_breathing_strong: breathing(source, out.strong),
    one_channel_rule9_no_pause_light: noPauseSpeech(noPause.light),
    one_channel_rule9_no_pause_strong: noPauseSpeech(noPause.strong),
    one_channel_silent_channel_light: silentChannel(silent.light),
    one_channel_silent_channel_strong: silentChannel(silent.strong),
  };
}

// ---------------------------------------------------------------------------
// The run
// ---------------------------------------------------------------------------

/** The window levels of one product argv that streams f32le, read as the make reads it. */
async function productLevels(args: string[], channels: number): Promise<number[]> {
  const collector = createWindowLevels(channels);
  const reader = createF32leReader((samples) => collector.push(samples));
  await spawnProcess("ffmpeg", args, {
    signal: AbortSignal.timeout(CALL_MS),
    onStdoutBytes: (chunk) => reader.push(chunk),
  });
  reader.end();
  return collector.end();
}

/** The loudest 50 ms of the second channel of one file, in dBFS. */
async function secondChannel(file: string): Promise<number> {
  const samples = await samplesOf(file, "pan=mono|c0=c1");
  let loudest = -200;
  for (let start = 0; start + 0.05 <= samples.length / RATE; start += 0.05) {
    const at = level(samples, [[start, start + 0.05]]);
    if (!(at <= loudest)) loudest = at;
  }
  return loudest;
}

function print(name: string, value: number | string): void {
  const text = typeof value === "number" && !Number.isInteger(value) ? value.toFixed(2) : value;
  process.stdout.write(`[voice] ${name}=${text}\n`);
}

const list = (values: readonly number[]): string => values.map((v) => v.toFixed(2)).join(",");

type Run = {
  file: string;
  delay: number;
  chain: string;
  gainDb: number;
  gainSeconds: number;
  seconds: number;
};

describe.skipIf(!ffmpegAvailable)("the measure of the voice clean-up chains", () => {
  let directory = "";
  let fixture = "";
  let noPauseFixture = "";
  let source: Measure;
  let noise: VoiceNoise;
  let noPauseNoise: VoiceNoise;
  let noPauseSpeechLevel = 0;
  let oneFixture = "";
  let oneNoPauseFixture = "";
  let oneSource: Measure;
  let oneNoise: VoiceNoise;
  let oneNoPauseNoise: VoiceNoise;
  let oneNoPauseSpeechLevel = 0;
  let measureSeconds = 0;
  let files = 0;
  const runs = new Map<string, Promise<Run>>();
  const delays = new Map<string, Promise<number>>();
  const measured = new Map<string, Promise<Measure>>();

  const temporary = (name: string): string => path.join(directory, `${(files += 1)}-${name}.wav`);

  beforeAll(async () => {
    directory = await mkdtemp(path.join(process.env.TMPDIR ?? os.tmpdir(), "verbal-voice-measure-"));
    fixture = temporary("fixture");
    noPauseFixture = temporary("no-pause");
    await ffmpeg(buildVoiceFixtureArgs(fixture));
    await ffmpeg(buildNoPauseFixtureArgs(noPauseFixture));
    source = await measureFile(fixture);
    const started = performance.now();
    noise = await measureRecording(fixture);
    measureSeconds = (performance.now() - started) / 1000;
    noPauseNoise = await measureRecording(noPauseFixture);
    noPauseSpeechLevel = level(await samplesOf(noPauseFixture), [[0, 30]]);
    oneFixture = temporary("one-channel");
    oneNoPauseFixture = temporary("one-channel-no-pause");
    await ffmpeg(buildOneChannelArgs(fixture, oneFixture));
    await ffmpeg(buildOneChannelArgs(noPauseFixture, oneNoPauseFixture));
    oneSource = await measureFile(oneFixture);
    oneNoise = await measureRecording(oneFixture);
    oneNoPauseNoise = await measureRecording(oneNoPauseFixture);
    oneNoPauseSpeechLevel = level(await samplesOf(oneNoPauseFixture), [[0, 30]]);
    const { stdout } = await execute("ffmpeg", ["-version"], { timeout: CALL_MS });
    print("ffmpeg_version", stdout.split("\n")[0]!);
    print("cpus", os.availableParallelism());
  }, TEST_MS);

  afterAll(async () => {
    if (directory !== "") await rm(directory, { recursive: true, force: true });
  });

  function delayOf(probe: string): Promise<number> {
    let found = delays.get(probe);
    if (found === undefined) {
      found = probeDelay(probe);
      delays.set(probe, found);
    }
    return found;
  }

  const scratches = new Map<string, Promise<string>>();

  /** The FLAC of one recording; the gain read and the clean read it. */
  function scratchOf(input: string): Promise<string> {
    let found = scratches.get(input);
    if (found === undefined) {
      const file = temporary("scratch").replace(/wav$/, "flac");
      found = ffmpeg(buildVoiceScratchArgs(input, file)).then(() => file);
      scratches.set(input, found);
    }
    return found;
  }

  /** The clean of one level over one recording with its own noise measure. */
  function run(
    input: string,
    chains: Chains,
    name: Level,
    measure: VoiceNoise,
  ): Promise<Run> {
    const unity = chains.chain(name, measure);
    const key = `${input}|${unity}`;
    let found = runs.get(key);
    if (found === undefined) {
      const file = temporary(name);
      found = (async () => {
        const delay = await delayOf(chains.probe(name));
        const scratch = await scratchOf(input);
        const started = performance.now();
        const gain = await readGain(scratch, unity, delay, measure);
        const gainSeconds = (performance.now() - started) / 1000;
        const chain = chains.chain(name, measure, gain.makeup);
        const seconds = await runPass(scratch, file, chain, delay);
        return { file, delay, chain, gainDb: gain.decibels, gainSeconds, seconds };
      })();
      runs.set(key, found);
    }
    return found;
  }

  function measureRun({ file }: Run): Promise<Measure> {
    let found = measured.get(file);
    if (found === undefined) {
      found = measureFile(file);
      measured.set(file, found);
    }
    return found;
  }

  /** Both levels over one fixture and over its file with no pause. */
  async function runCase(
    chains: Chains,
    input: string,
    measure: VoiceNoise,
    flatInput: string,
    flatMeasure: VoiceNoise,
    flatSpeech: number,
  ) {
    const passes = {} as Record<Level, Run>;
    const outputs = {} as Outputs;
    const noPause = {} as NoPause;
    const noPausePasses = {} as Record<Level, Run>;
    for (const name of LEVELS) {
      passes[name] = await run(input, chains, name, measure);
      outputs[name] = await measureRun(passes[name]);
      noPausePasses[name] = await run(flatInput, chains, name, flatMeasure);
      noPause[name] = level(await samplesOf(noPausePasses[name].file), [[0, 30]]) - flatSpeech;
    }
    return { passes, outputs, noPause, noPausePasses };
  }

  /** Both cases: the fixture, and the fixture with its sound in one channel. */
  async function runAll(chains: Chains) {
    const both = await runCase(chains, fixture, noise, noPauseFixture, noPauseNoise, noPauseSpeechLevel);
    const one = await runCase(
      chains,
      oneFixture,
      oneNoise,
      oneNoPauseFixture,
      oneNoPauseNoise,
      oneNoPauseSpeechLevel,
    );
    const silent = {} as Record<Level, number>;
    for (const name of LEVELS) {
      silent[name] = Math.max(
        await secondChannel(one.passes[name].file),
        await secondChannel(one.noPausePasses[name].file),
      );
    }
    return { ...both, one: { ...one, silent } };
  }

  /** Each rule of both cases. */
  function judgeAll(all: Awaited<ReturnType<typeof runAll>>): Record<string, Verdict> {
    return {
      ...judge(source, all.outputs, all.noPause),
      ...judgeOne(oneSource, all.one.outputs, all.one.noPause, all.one.silent),
    };
  }

  function printNoise(name: string, measure: VoiceNoise): void {
    print(`${name}.block_low_dB`, list(measure.blocks.map((block) => block.low)));
    print(`${name}.block_contrast_dB`, list(measure.blocks.map((block) => block.high - block.low)));
    print(`${name}.block_noise_N_dB`, measure.noise === null ? "no measure" : list(measure.noise));
    print(`${name}.speech_S_dB`, measure.speech);
  }

  function printMeasure(name: string, measure: Measure): void {
    for (const key of ["hum50", "rumble30", "loud", "quiet", "total", "speech"] as const) {
      print(`${name}.${key}_dB`, measure[key]);
    }
    for (const span of SPANS) {
      print(`${name}.${span}.bursts_dB`, measure.bursts[span]);
      print(`${name}.${span}.gaps_dB`, measure.gaps[span]);
      print(`${name}.${span}.each_gap_dB`, list(measure.floors[span]));
      print(`${name}.${span}.rise_in_each_gap_dB`, list(measure.rises[span]));
      print(`${name}.${span}.onset_sample`, String(measure.onsets[span]));
    }
  }

  function printVerdicts(step: string, verdicts: Record<string, Verdict>): void {
    for (const [name, { pass, value, limit }] of Object.entries(verdicts)) {
      print(`${step}.${name}`, `${value.toFixed(2)} (${limit}) ${pass ? "pass" : "FAIL"}`);
    }
  }

  /** Each gap: its level against the speech of its span, and whether it counts. */
  function printGaps(name: string, measure: Measure): void {
    for (const span of SPANS) {
      const gaps = measure.floors[span].map(
        (value, gap) =>
          `${(value - measure.bursts[span]).toFixed(1)}${counted(measure, span, gap) ? "" : "(not counted)"}`,
      );
      print(`${name}.${span}.gaps_against_speech_dB`, gaps.join(","));
    }
  }

  function printLevelGaps(step: string, from: Measure, outputs: Outputs): void {
    for (const each of LEVELS) {
      print(`${step}.${each}.level_gap_smaller_by_dB`, gapSmaller(from, outputs[each]));
    }
  }

  /** The walk of D4 from the values before the measure. */
  async function walk(): Promise<{ values: VoiceValues; stopped: string | null }> {
    const values = structuredClone(START_VALUES);
    let step = 0;
    const measure = async (label: string) => {
      const all = await runAll(referenceChains(values));
      step += 1;
      const name = `step${step}`;
      print(`${name}.change`, label);
      for (const each of LEVELS) {
        print(`${name}.${each}.chain`, all.passes[each].chain);
        print(`${name}.${each}.delay_samples`, all.passes[each].delay);
        print(`${name}.${each}.gain_G_dB`, all.passes[each].gainDb);
        print(`${name}.${each}.no_pause_gain_G_dB`, all.noPausePasses[each].gainDb);
        print(`${name}.${each}.gain_read_s`, all.passes[each].gainSeconds);
        print(`${name}.${each}.wall_s`, all.passes[each].seconds);
        printMeasure(`${name}.${each}`, all.outputs[each]);
      }
      printLevelGaps(name, source, all.outputs);
      for (const each of LEVELS) {
        printGaps(`${name}.${each}`, all.outputs[each]);
        printGaps(`${name}.one_channel.${each}`, all.one.outputs[each]);
      }
      printVerdicts(name, judgeAll(all));
      return all;
    };
    let now = await measure("none: the values before the measure");
    const change = async (label: string, apply: () => void) => {
      apply();
      now = await measure(label);
    };
    const stop = (rule: string) => ({ values, stopped: rule });

    /** The fixture, and the fixture with its sound in one channel. */
    const cases = () => [
      { name: "the fixture", source, out: now.outputs, noPause: now.noPause, flat: noPauseNoise },
      {
        name: "one channel",
        source: oneSource,
        out: now.one.outputs,
        noPause: now.one.noPause,
        flat: oneNoPauseNoise,
      },
    ];
    type Case = ReturnType<typeof cases>[number];
    const every = (holds: (one: Case) => boolean): boolean => cases().every(holds);

    /** Rule 2C. Its name when it fails at the end of its range, or `null`. */
    const rule2c = async (): Promise<string | null> => {
      const holds = () => every((one) => strongerEvens(one.source, one.out).pass);
      while (!holds() && values.strong.ratio < 6) {
        await change("rule2C: strong ratio +1", () => (values.strong.ratio += 1));
      }
      return holds() ? null : "rule2C: strong ratio at 6";
    };
    /** Rule 5, then rule 2C again. */
    const rule5 = async (): Promise<string | null> => {
      const holds = () => every((one) => levelling(one.source, one.out.light).pass);
      while (!holds() && values.light.ratio < 3) {
        await change("rule5: light ratio +0.5", () => (values.light.ratio += 0.5));
      }
      return holds() ? await rule2c() : "rule5: light ratio at 3";
    };

    const first = await rule2c();
    if (first !== null) return stop(first);
    if (!quieter(source.hum50, now.outputs.light.hum50).pass) return stop("rule3: no change remains");
    if (!quieter(source.rumble30, now.outputs.light.rumble30).pass) {
      return stop("rule4: no change remains");
    }
    const uneven = await rule5();
    if (uneven !== null) return stop(uneven);

    for (const each of LEVELS) {
      for (const one of cases()) {
        if (!place(one.source, one.out[each]).pass) return stop(`rule6a: the place of ${each}, ${one.name}`);
      }
    }

    for (const each of LEVELS) {
      while (!every((one) => !(quietChange(one.source, one.out[each]).value < -3))) {
        if (values[each].offset >= 15) return stop(`rule6b: ${each} below -3 dB at S + 15`);
        await change(`rule6b: ${each}: offset of T +2`, () => {
          values[each].offset = Math.min(15, values[each].offset + 2);
        });
        const again = await rule5();
        if (again !== null) return stop(`rule6b, then ${again}`);
      }
      if (!every((one) => quietChange(one.source, one.out[each]).pass)) return stop(`rule6b: ${each}`);
    }
    for (const each of LEVELS) {
      if (!every((one) => quietNoise(one.source, one.out[each]).pass)) {
        return stop(`rule6c: ${each}, no change remains`);
      }
    }

    const rule7 = measureSeconds + now.passes.strong.seconds;
    print("rule7.measure_s", measureSeconds);
    print("rule7.strong_pass_s", now.passes.strong.seconds);
    print("rule7.strong_gain_read_s", now.passes.strong.gainSeconds);
    print("rule7.with_gain_read_s", rule7 + now.passes.strong.gainSeconds);
    print("rule7.light_pass_s", now.passes.light.seconds);
    print("rule7.verdict", `${rule7.toFixed(2)} (<=7 s) ${rule7 <= 7 ? "pass" : "FAIL"}`);

    // Without a counted gap in the hard span and in the source, rules 8 and 8b prove nothing.
    for (const one of cases()) {
      for (const [name, measure] of [["source", one.source], ["light", one.out.light], ["strong", one.out.strong]] as const) {
        if (countedGaps(measure, "noise").length === 0) {
          return stop(`rule8: the meter proves nothing: no counted gap in the hard span of ${name}, ${one.name}`);
        }
      }
    }
    const steady = () =>
      every((one) => LEVELS.every((each) => floorStability(one.source, one.out[each]).pass));
    const calm = () =>
      every((one) => LEVELS.every((each) => breathing(one.source, one.out[each]).pass));
    for (const [rule, holds] of [
      ["rule8", steady],
      ["rule8b", () => steady() && calm()],
    ] as const) {
      while (!holds() && values.release < 4000) {
        await change(`${rule}: release +500`, () => (values.release += 500));
      }
      if (!holds()) return stop(`${rule}: release at 4000`);
    }
    for (const each of LEVELS) {
      for (const one of cases()) {
        if (one.flat.noise !== null) return stop(`rule9: the file with no pause has a measure, ${one.name}`);
        if (!noPauseSpeech(one.noPause[each]).pass) return stop(`rule9: ${each}, ${one.name}, no change remains`);
      }
    }
    for (const each of LEVELS) {
      if (!silentChannel(now.one.silent[each]).pass) return stop(`one channel: ${each} puts sound in the silent channel`);
    }
    // A later rule can change a value that an earlier rule read.
    const broken = Object.entries(judgeAll(now)).filter(([, { pass }]) => !pass);
    if (broken.length > 0) return stop(`after the walk: ${broken.map(([name]) => name).join(", ")}`);
    return { values, stopped: null };
  }

  /** Numbers that no rule covers: the level, signs of a bad sound, and the channel count. */
  async function printExtras(all: Awaited<ReturnType<typeof runAll>>): Promise<void> {
    const before = await samplesOf(fixture);
    const whole: Window = [0, FIXTURE_SECONDS];
    /** The level of one harmonic over 0.5 s, which holds whole cycles of each. */
    const harmonic = (samples: Float32Array, start: number, k: number): number => {
      let real = 0;
      let imaginary = 0;
      const first = Math.round((start + 0.5) * RATE);
      for (let index = 0; index < RATE / 2; index += 1) {
        const angle = (2 * Math.PI * BURST.hertz * k * index) / RATE;
        real += samples[first + index]! * Math.cos(angle);
        imaginary += samples[first + index]! * Math.sin(angle);
      }
      return 20 * Math.log10((Math.hypot(real, imaginary) * 2) / (RATE / 2) / Math.SQRT2);
    };
    const head = (samples: Float32Array, start: number, seconds: number): number =>
      level(samples, [[start, start + seconds]]) - level(samples, [[start + 0.5, start + 1.4]]);

    for (const each of LEVELS) {
      const after = await samplesOf(all.passes[each].file);
      const out = all.outputs[each];
      print(`level.${each}.all_sound_out_less_in_dB`, out.total - source.total);
      print(`level.${each}.all_speech_out_less_in_dB`, out.speech - source.speech);
      print(`level.${each}.level_gap_smaller_by_dB`, gapSmaller(source, out));
      for (const span of SPANS) {
        print(`level.${each}.speech_of_${span}_out_less_in_dB`, out.bursts[span] - source.bursts[span]);
      }
      print(`level.${each}.no_pause_file_out_less_in_dB`, all.noPause[each]);
      print(
        `level.${each}.peak_dBFS`,
        20 * Math.log10(after.reduce((peak, value) => Math.max(peak, Math.abs(value)), 0)),
      );
      print(`sound.${each}.samples`, after.length);
      for (const start of [2, 12, 22, 42, 52, 62]) {
        const changes = Array.from({ length: BURST.harmonics + 1 }, (_v, i) => {
          const k = i + 1;
          return harmonic(after, start, k) - harmonic(before, start, k);
        });
        print(`sound.${each}.burst${start}s.change_of_harmonics_1_to_4_dB`, list(changes));
      }
      for (const seconds of [0.03, 0.1]) {
        const heads = cycles(whole).map((start) => ({
          start,
          value: head(after, start, seconds) - head(before, start, seconds),
        }));
        const low = heads.reduce((a, b) => (b.value < a.value ? b : a));
        const high = heads.reduce((a, b) => (b.value > a.value ? b : a));
        const name = `sound.${each}.start_of_burst_${seconds * 1000}ms_against_steady`;
        print(`${name}.lowest_dB`, `${low.value.toFixed(2)} at ${low.start} s`);
        print(`${name}.highest_dB`, `${high.value.toFixed(2)} at ${high.start} s`);
      }
      const band = await samplesOf(all.passes[each].file, ONSET_FILTER);
      const bandBefore = await samplesOf(fixture, ONSET_FILTER);
      for (const start of [0, 30]) {
        const [was, is] = [onsetOf(bandBefore, start), onsetOf(band, start)];
        const moved = was === null || is === null ? "none" : (((is - was) / RATE) * 1000).toFixed(2);
        print(`sound.${each}.onset_move_at_${start}s_ms`, moved);
      }
    }
  }

  /** A copy of one file through one filter. */
  async function copy(input: string, name: string, filter: string): Promise<string> {
    const file = temporary(name);
    await ffmpeg(["-y", "-i", input, "-af", filter, "-c:a", "pcm_f32le", file]);
    return file;
  }

  /** The measure, the gain and each rule of one copy of the fixture and of the second fixture. */
  async function readOf(input: string, noPauseInput: string) {
    const measure = await measureRecording(input);
    const noPauseMeasure = await measureRecording(noPauseInput);
    const before = await measureFile(input);
    const outputs = {} as Outputs;
    const noPause = {} as NoPause;
    const gains = {} as Record<Level, number>;
    for (const each of LEVELS) {
      const passed = await run(input, SHIPPED_CHAINS, each, measure);
      outputs[each] = await measureRun(passed);
      gains[each] = passed.gainDb;
      const flat = await run(noPauseInput, SHIPPED_CHAINS, each, noPauseMeasure);
      noPause[each] =
        level(await samplesOf(flat.file), [[0, 30]]) -
        level(await samplesOf(noPauseInput), [[0, 30]]);
    }
    return { measure, before, outputs, gains, verdicts: judge(before, outputs, noPause) };
  }

  function printRead(name: string, read: Awaited<ReturnType<typeof readOf>>): void {
    printNoise(name, read.measure);
    for (const each of LEVELS) {
      print(`${name}.${each}.T_dB`, /threshold=(-?[\d.]+)dB/.exec(SHIPPED_CHAINS.chain(each, read.measure))![1]!);
      print(`${name}.${each}.gain_G_dB`, read.gains[each]);
    }
    printLevelGaps(name, read.before, read.outputs);
    for (const each of LEVELS) printGaps(`${name}.${each}`, read.outputs[each]);
    printVerdicts(name, read.verdicts);
  }

  it(
    "gives a mono file and the same sound in two equal channels the same values",
    async () => {
      const mono = await readOf(
        await copy(fixture, "mono", "pan=mono|c0=c0"),
        await copy(noPauseFixture, "mono-no-pause", "pan=mono|c0=c0"),
      );
      const stereo = await readOf(fixture, noPauseFixture);
      printRead("mono", mono);
      const same = (a: number, b: number, name: string) =>
        expect.soft(Math.abs(a - b), `${name}: mono ${a}, stereo ${b}`).toBeLessThanOrEqual(0.1);
      expect(mono.measure.channels).toBe(1);
      expect(stereo.measure.channels).toBe(2);
      same(mono.measure.speech, stereo.measure.speech, "S");
      expect(mono.measure.noise).toHaveLength(stereo.measure.noise!.length);
      mono.measure.noise!.forEach((value, block) => same(value, stereo.measure.noise![block]!, `N of block ${block}`));
      for (const each of LEVELS) same(mono.gains[each], stereo.gains[each], `${each} G`);
      let largest = 0;
      for (const [name, { value }] of Object.entries(mono.verdicts)) {
        same(value, stereo.verdicts[name]!.value, name);
        largest = Math.max(largest, Math.abs(value - stereo.verdicts[name]!.value));
      }
      print("mono_against_stereo.largest_difference_of_a_rule_value", largest);
    },
    TEST_MS,
  );

  it("makes a fixture that each meter can read", () => {
    printNoise("fixture", noise);
    printNoise("no_pause", noPauseNoise);
    printMeasure("source", source);
    printGaps("source", source);
    printNoise("one_channel", oneNoise);
    printNoise("one_channel_no_pause", oneNoPauseNoise);
    printMeasure("one_channel.source", oneSource);
    printGaps("one_channel.source", oneSource);
    expect(Math.abs(oneNoise.speech - noise.speech), "S of the one-channel file").toBeLessThanOrEqual(0.1);
    expect(oneSource.bursts.room).toBeCloseTo(source.bursts.room, 3);
    const near = (value: number, wanted: number, name: string) =>
      expect(Math.abs(value - wanted), `${name}: ${value}`).toBeLessThanOrEqual(1);
    near(source.bursts.room, FIXTURE_LEVELS.roomBurst, "room bursts");
    near(source.gaps.room, FIXTURE_LEVELS.floor, "room gaps");
    near(source.gaps.noise, FIXTURE_LEVELS.noise, "noise gaps");
    near(source.bursts.clean, FIXTURE_LEVELS.quietBurst, "clean bursts");
    near(source.gaps.clean, FIXTURE_LEVELS.floor, "clean gaps");
    near(source.hum50, FIXTURE_LEVELS.hum[0].level, "50 Hz band");
    near(source.rumble30, FIXTURE_LEVELS.rumble.level, "30 Hz band");
    near(source.loud, FIXTURE_LEVELS.loudBurst, "loud bursts");
    near(source.quiet, FIXTURE_LEVELS.quietBurst, "quiet bursts");
    near(noPauseSpeechLevel, FIXTURE_LEVELS.roomBurst, "the file with no pause");
    expect(noise.noise, "the fixture has a noise measure").not.toBeNull();
    expect(noise.blocks).toHaveLength(FIXTURE_SECONDS / 10);
    for (const span of SPANS) {
      for (const value of [...source.floors[span], ...source.rises[span]]) {
        expect(Number.isFinite(value), span).toBe(true);
      }
      // Within 20 ms of the start of the burst: the meter found this burst.
      const onset = source.onsets[span];
      expect(onset, `${span} onset`).not.toBeNull();
      expect(Math.abs(onset! / RATE - FIXTURE_SPANS[span][0]), `${span} onset`).toBeLessThan(0.02);
    }
  });

  it(
    "walks the rules of D4 in their order",
    async () => {
      const example: VoiceNoise = {
        blocks: [],
        noise: [-52.1, -32.3, -52.5],
        speech: -30.04,
        speechWindows: [],
        channels: 1,
      };
      expect(voiceChain(START_VALUES, "light", example, 1.0864)).toContain(":knee=1:link=maximum:makeup=1.0864,");
      expect(voiceChain(START_VALUES, "light", example)).toBe(`${PRE},${levelForm("-21.0", 2)}`);
      expect(voiceChain(START_VALUES, "strong", example)).toBe(`${PRE},${levelForm("-24.0", 4)}`);
      expect(voiceChain(START_VALUES, "light", { ...example, noise: null })).toBe(
        `${PRE},${levelForm("-21.0", 2)}`,
      );
      expect(voiceChain(START_VALUES, "light", { ...example, speech: -55 })).toContain("threshold=-40.0dB:");
      expect(voiceChain(START_VALUES, "strong", { ...example, speech: 0 })).toContain("threshold=-10.0dB:");
      const { values, stopped } = await walk();
      print("walk.values", JSON.stringify(values));
      print("walk.values_are_the_final_values", String(JSON.stringify(values) === JSON.stringify(FINAL)));
      print("walk.stopped", stopped ?? "no");
      expect(stopped, "a rule failed at the end of its range").toBeNull();
      expect(values, "the walk ends at the values that ship").toEqual(FINAL);
    },
    TEST_MS,
  );

  it(
    "meets the acceptance numbers with the final chains",
    async () => {
      const all = await runAll(SHIPPED_CHAINS);
      const verdicts = judgeAll(all);
      for (const each of LEVELS) {
        print(`final.${each}.chain`, all.passes[each].chain);
        print(`final.${each}.no_pause_chain`, all.noPausePasses[each].chain);
        print(`final.${each}.delay_samples`, all.passes[each].delay);
        print(`final.${each}.no_pause_delay_samples`, all.noPausePasses[each].delay);
        print(`final.${each}.pass_s`, all.passes[each].seconds);
        print(`final.${each}.gain_G_dB`, all.passes[each].gainDb);
        print(`final.${each}.no_pause_gain_G_dB`, all.noPausePasses[each].gainDb);
        print(`final.${each}.gain_read_s`, all.passes[each].gainSeconds);
        const cleaned = await measureRecording(all.passes[each].file);
        print(`final.${each}.speech_S_of_cleaned_dB`, cleaned.speech);
        printMeasure(`final.${each}`, all.outputs[each]);
      }
      print("final.measure_s", measureSeconds);
      printLevelGaps("final", source, all.outputs);
      printVerdicts("final", verdicts);
      await printExtras(all);
      for (const [name, { pass, value, limit }] of Object.entries(verdicts)) {
        expect.soft(pass, `${name}: ${value} (${limit})`).toBe(true);
      }
      expect(noPauseNoise.noise, "the second fixture has no measure").toBeNull();
      expect(oneNoPauseNoise.noise, "the one-channel file with no pause has no measure").toBeNull();
      for (const each of LEVELS) {
        print(`final.one_channel.${each}.chain`, all.one.passes[each].chain);
        print(`final.one_channel.${each}.gain_G_dB`, all.one.passes[each].gainDb);
        print(`final.one_channel.${each}.silent_channel_dBFS`, all.one.silent[each]);
        printMeasure(`final.one_channel.${each}`, all.one.outputs[each]);
        printGaps(`final.one_channel.${each}`, all.one.outputs[each]);
        printGaps(`final.${each}`, all.outputs[each]);
        for (const passed of [all.passes[each], all.noPausePasses[each]]) {
          expect(passed.chain).not.toMatch(/afftdn|arnndn|asetnsamples|asendcmd/);
        }
        for (const passed of [all.passes[each], all.noPausePasses[each]]) {
          expect(passed.delay).toBeGreaterThanOrEqual(0);
          expect(passed.delay).toBeLessThanOrEqual(4_800);
        }
        const samples = await samplesOf(all.passes[each].file);
        expect(samples.length, `${each} length`).toBe(FIXTURE_SECONDS * RATE);
      }
    },
    TEST_MS,
  );

  it(
    "reads the fixture as the product does: the same chains, delay, measure, gain and clean",
    async () => {
      const cache = createVoiceDelayCache({ dataDir: directory, run: spawnProcess });
      for (const [input, reference] of [
        [fixture, noise],
        [oneFixture, oneNoise],
      ] as const) {
        const channels = reference.channels;
        const scratch = temporary("product-scratch").replace(/wav$/, "flac");
        const levels = await productLevels(
          buildVoiceMeasureArgs({ recordingPath: input, scratchPath: scratch, channels }),
          channels,
        );
        const measure = measureVoiceLevels(levels, channels);
        expect(measure).toEqual(reference);
        for (const each of LEVELS) {
          // The reference copy and the shipped chain are one text, apart from `makeup=1`.
          expect(SHIPPED_CHAINS.chain(each, measure, 1.0864)).toBe(voiceChain(FINAL, each, reference, 1.0864));
          const delay = await cache.delay({ chain: SHIPPED_CHAINS.probe(each) });
          expect(delay).toBe(await delayOf(probeChain(FINAL, each)));

          const clean = {
            scratchPath: scratch,
            level: each,
            measure,
            delaySamples: delay,
            offsetSamples: 0,
            channels,
          };
          const gain = speechGainFromLevels(
            measure,
            await productLevels(buildVoiceCleanArgs({ ...clean, output: "measure", makeup: 1 }), channels),
          );
          const passed = await run(input, SHIPPED_CHAINS, each, reference);
          expect(gain.decibels).toBeCloseTo(passed.gainDb, 6);

          // The product writes FLAC; the reference pass writes floats of the same chain.
          const make = async (offsetSamples: number): Promise<Float32Array> => {
            const part = temporary("product").replace(/wav$/, "part");
            await spawnProcess(
              "ffmpeg",
              buildVoiceCleanArgs({ ...clean, output: part, makeup: gain.makeup, offsetSamples }),
              { signal: AbortSignal.timeout(CALL_MS) },
            );
            return samplesOf(part);
          };
          const made = await make(0);
          const wanted = await samplesOf(passed.file);
          expect(made.length).toBe(wanted.length);
          let apart = 0;
          for (let index = 0; index < made.length; index += 1) {
            apart = Math.max(apart, Math.abs(made[index]! - wanted[index]!));
          }
          print(`product.${channels}.${each}.apart_from_the_reference`, apart.toExponential(2));
          // One step of 16 bits.
          expect(apart).toBeLessThanOrEqual(1 / 32_768);

          // The start offset of 7 ms puts the same sound 336 samples later.
          const later = await make(336);
          expect(later.length).toBe(made.length + 336);
          expect(later.subarray(0, 336).every((value) => value === 0)).toBe(true);
          expect(Buffer.from(later.slice(336).buffer).equals(Buffer.from(made.buffer))).toBe(true);
        }
      }
    },
    TEST_MS,
  );

  it(
    "hears the delay of a chain that has no compensation",
    async () => {
      const scratch = await scratchOf(fixture);
      for (const each of LEVELS) {
        const passed = await run(fixture, SHIPPED_CHAINS, each, noise);
        const file = temporary(`late-${each}`);
        await ffmpeg(["-y", "-i", scratch, "-af", passed.chain, "-c:a", "pcm_f32le", file]);
        const late = await samplesOf(file);
        const right = await samplesOf(passed.file);
        /** The largest difference of a sample when `late` is read `shift` samples later. */
        const apart = (shift: number): number => {
          let most = 0;
          for (let index = 0; index + shift < late.length; index += 1) {
            most = Math.max(most, Math.abs(late[index + shift]! - right[index]!));
          }
          return most;
        };
        print(`control.no_compensation.${each}.delay_samples`, passed.delay);
        print(`control.no_compensation.${each}.apart_at_the_delay`, apart(passed.delay).toExponential(2));
        print(`control.no_compensation.${each}.apart_with_no_shift`, apart(0).toExponential(2));
        expect(passed.delay, each).toBeGreaterThan(0);
        // Without compensation the same sound comes `D` samples late, and no other change.
        expect(apart(passed.delay), each).toBeLessThan(1e-6);
        expect(apart(0), each).toBeGreaterThan(0.01);
      }
    },
    TEST_MS,
  );

  /** A copy of the fixture through one filter, measured as an output of both levels. */
  async function judged(name: string, filter: string): Promise<Record<string, Verdict>> {
    const file = temporary(name);
    await ffmpeg(["-y", "-i", fixture, "-af", filter, "-c:a", "pcm_f32le", file]);
    const out = await measureFile(file);
    const change = out.speech - source.speech;
    return judge(source, { light: out, strong: out }, { light: change, strong: change });
  }

  it(
    "hears sound in the silent channel",
    async () => {
      expect(await secondChannel(oneFixture)).toBeLessThanOrEqual(-80);
      const leak = temporary("leak");
      await ffmpeg(["-y", "-i", oneFixture, "-af", "pan=stereo|c0=c0|c1=0.01*c0", "-c:a", "pcm_f32le", leak]);
      const loudest = await secondChannel(leak);
      print("control.silent_channel_with_sound_dBFS", loudest);
      expect(silentChannel(loudest).pass).toBe(false);
    },
    TEST_MS,
  );

  it(
    "fails each rule for a muted output",
    async () => {
      for (const [name, { pass }] of Object.entries(await judged("muted", "volume=0"))) {
        expect(pass, name).toBe(false);
      }
    },
    TEST_MS,
  );

  it(
    "is not fooled by a change of level, and hears a floor that moves",
    async () => {
      const fails = (verdicts: Record<string, Verdict>, names: readonly string[]) => {
        for (const name of names) {
          print(`control.${name}`, `${verdicts[name]!.value.toFixed(2)} (${verdicts[name]!.limit})`);
          expect.soft(verdicts[name]!.pass, name).toBe(false);
        }
      };
      // All sound 10 dB quieter: no level is evened.
      const quietAll = await judged("quieter", "volume=-10dB");
      expect(Math.abs(quietAll.rule5_level_gap_light!.value)).toBeLessThan(0.01);
      fails(quietAll, [
        "rule2c_strong_evens_more",
        "rule5_level_gap_light",
        "rule6b_quiet_speech_light",
      ]);
      fails(await judged("louder", "volume=3dB"), ["rule6c_quiet_noise_light", "rule9_no_pause_light"]);
      // Each second cycle is 4.4 dB quieter: the gaps of one span differ.
      fails(
        await judged("cycles", "asetnsamples=n=480,volume=volume='if(lt(mod(t,4),2),1,0.6)':eval=frame"),
        ["rule8_floor_stability_light"],
      );
      // The gain climbs 12 dB inside each gap.
      fails(
        await judged(
          "breathing",
          "asetnsamples=n=480,volume=volume='1+3*clip((mod(t,2)-1.6)/0.3,0,1)':eval=frame",
        ),
        ["rule8b_breathing_light"],
      );
    },
    TEST_MS,
  );
});
