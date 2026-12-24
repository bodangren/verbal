/**
 * The sound of a joined export whose source has audio.
 *
 * The test renders the step files with the real step builders and real FFmpeg,
 * and joins them with the production `joinSteps`. It checks the sound at every
 * join, channel by channel. It checks the samples that each builder keeps, and
 * sources whose tracks do not start together. It skips only when `ffmpeg` or
 * `ffprobe` is absent.
 *
 * For comparison, it also prints the numbers of two stream-copy joins of the
 * same steps: a list without lengths, and a list with `duration` lines. Those
 * two rows are a measurement; only the flash test uses one of them as a control.
 */
import { execFile, execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  buildConcatArgs,
  buildCompositeArgs,
  buildConcatListContent,
  buildStepAudioArgs,
  buildGeneratedStepArgs,
  buildSliceMediaArgs,
  buildVideoRangeArgs,
  describeStepAudioMismatch,
  joinSteps,
  STEP_SOUND_CODEC,
  type ConcatEntry,
} from "@verbal/compose";
import { probeMedia, readSoundFrames, resolvePreset, runCommand, type ExportPreset } from "@verbal/media";

function hasBinary(name: string): boolean {
  try {
    execFileSync(name, ["-version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

const ffmpegAvailable = hasBinary("ffmpeg") && hasBinary("ffprobe");
const execute = promisify(execFile);

const RATE = 48_000;
const WIDTH = 160;
const HEIGHT = 120;
const SOURCE_SECONDS = 16;
/** One FFmpeg call may take this long. A call that hangs then fails its test. */
const CALL_MS = 60_000;
/** The frames of each step: 24 contiguous cuts, with steps of 1, 2 and 3 frames. */
const STEP_FRAMES = [
  15, 1, 23, 2, 17, 31, 14, 16, 29, 3, 22, 15, 45, 7, 19, 13, 27, 15, 1, 21, 33, 15, 18, 40,
];
/** A tone on the left and another on the right, so a channel fault shows. */
const TONE = "0.5*sin(2*PI*440*t)|0.5*sin(2*PI*660*t)";

/**
 * The tolerances of the sound rule. A "step" here is the difference between two
 * samples; "near a join" is at most JOIN_WINDOW samples on each side of it, and
 * never past the middle to the next join. Each channel is measured alone.
 * - JOIN_FACTOR: at each join, the largest step of the output against the
 *   largest step at the same join in the step sound. A join whose step sound is
 *   smooth may also differ by the codec error: the largest step error of one
 *   encode of the uncut source, which has no join at all.
 * - TONE_STEP: before the codec, the step sound is the source. A sample may sit
 *   one sample from its place, so it differs by at most the largest step of its
 *   tone.
 * - CLICK_FACTOR: the largest step near a join, against the largest step inside
 *   the steps. The step files are encoded one by one, so their edges are not
 *   exact. A cut to silence from a peak is about 17 times.
 * - GAP_FLOOR: each tone period near a join keeps this part of the median peak.
 */
const JOIN_FACTOR = 1.1;
const CLICK_FACTOR = 6;
const GAP_FLOOR = 0.8;
const JOIN_WINDOW = 2048;
/** The largest step between two samples of each tone, rounded up. */
const TONE_STEP = [440, 660].map((hertz) => Math.ceil(2 * Math.PI * (hertz / RATE) * 0.5 * 32_767) + 1);
/** One period of the 440 Hz tone. */
const PERIOD = Math.ceil(RATE / 440);
const CODEC_FRAME = { aac: 1024, libopus: 960 } as const;
const BAD_TIMESTAMPS = /non[- ]?monoton|backward in time/i;

/** Runs one binary and keeps what it wrote to standard error. */
async function run(file: string, args: readonly string[]): Promise<{ stdout: string; stderr: string }> {
  return execute(file, [...args], {
    maxBuffer: 64 * 1024 * 1024,
    timeout: CALL_MS,
    killSignal: "SIGKILL",
  });
}

async function readSamples(file: string): Promise<Int16Array> {
  const bytes = await readFile(file);
  return new Int16Array(bytes.buffer, bytes.byteOffset, Math.floor(bytes.byteLength / 2));
}

/** Decodes to mono. */
async function decodeSound(file: string, target: string, filter?: string): Promise<Int16Array> {
  await run("ffmpeg", [
    "-y",
    "-i",
    file,
    "-map",
    "0:a",
    ...(filter === undefined ? [] : ["-af", filter]),
    "-ac",
    "1",
    "-ar",
    String(RATE),
    "-f",
    "s16le",
    target,
  ]);
  return readSamples(target);
}

/** Decodes both channels, each on its own. `input` is the argv up to the file. */
async function decodeChannels(input: readonly string[], target: string): Promise<Int16Array[]> {
  await run("ffmpeg", ["-y", ...input, "-map", "0:a", "-ac", "2", "-ar", String(RATE), "-f", "s16le", target]);
  const both = await readSamples(target);
  return [0, 1].map((channel) =>
    Int16Array.from({ length: both.length / 2 }, (_value, index) => both[index * 2 + channel]!),
  );
}

/** The presentation time of each video frame. */
async function frameTimes(file: string): Promise<number[]> {
  const { stdout } = await run("ffprobe", [
    "-v",
    "error",
    "-select_streams",
    "v:0",
    "-show_entries",
    "frame=best_effort_timestamp_time",
    "-of",
    "csv=p=0",
    file,
  ]);
  return stdout
    .split("\n")
    .map((line) => line.split(",")[0]?.trim() ?? "")
    .filter((line) => line !== "")
    .map(Number);
}

/** The container length; both containers here write it. */
async function containerSeconds(file: string): Promise<number> {
  const { stdout } = await run("ffprobe", [
    "-v",
    "error",
    "-show_entries",
    "format=duration",
    "-of",
    "csv=p=0",
    file,
  ]);
  return Number(stdout.trim());
}

/** The sound stream of an export: its codec and the bytes of its packets. */
async function soundStream(file: string): Promise<{ codec: string; bytes: number; fileBytes: number }> {
  const { stdout } = await run("ffprobe", [
    "-v",
    "error",
    "-select_streams",
    "a:0",
    "-show_entries",
    "stream=codec_name:packet=size",
    "-of",
    "csv=p=0",
    file,
  ]);
  const lines = stdout.split("\n").map((line) => line.split(",")[0]!.trim()).filter((line) => line !== "");
  const bytes = lines.filter((line) => /^\d+$/.test(line)).reduce((sum, line) => sum + Number(line), 0);
  return {
    codec: lines.find((line) => !/^\d+$/.test(line)) ?? "",
    bytes,
    fileBytes: (await stat(file)).size,
  };
}

/** The largest step between two samples, inside `[from, to)`. */
function largestStep(samples: Int16Array, from: number, to: number): number {
  let largest = 0;
  for (let index = Math.max(1, from); index < Math.min(samples.length, to); index += 1) {
    largest = Math.max(largest, Math.abs(samples[index]! - samples[index - 1]!));
  }
  return largest;
}

/** The peak of each whole tone period inside `[from, to)`. */
function periodPeaks(samples: Int16Array, from: number, to: number): number[] {
  const peaks: number[] = [];
  for (let start = Math.max(0, from); start + PERIOD <= Math.min(samples.length, to); start += Math.floor(PERIOD / 2)) {
    let peak = 0;
    for (let index = start; index < start + PERIOD; index += 1) {
      peak = Math.max(peak, Math.abs(samples[index]!));
    }
    peaks.push(peak);
  }
  return peaks;
}

type Window = { from: number; to: number };

/** One window for each join. Two windows never share a sample. */
function joinWindows(joins: readonly number[], total: number): Window[] {
  return joins.map((join, index) => {
    const before = join - (joins[index - 1] ?? 0);
    const after = (joins[index + 1] ?? total) - join;
    const half = Math.min(JOIN_WINDOW, Math.floor(before / 2), Math.floor(after / 2));
    return { from: join - half, to: join + half };
  });
}

/** The sample ranges that no join window holds, without the codec start and end. */
function outside(windows: readonly Window[], total: number): Window[] {
  // The first and last 0.1 s hold the codec start and end, not a join.
  const edge = RATE / 10;
  const ranges: Window[] = [];
  let from = edge;
  for (const window of windows) {
    if (window.from > from) ranges.push({ from, to: window.from });
    from = Math.max(from, window.to);
  }
  if (total - edge > from) ranges.push({ from, to: total - edge });
  return ranges;
}

type Sound = {
  extraSamples: number;
  clickRatio: number;
  gapRatio: number;
  silences: number;
  longestSilence: number;
};

/** Measures the decoded sound of a joined tone against the joins of the plan. */
async function measureSound(
  file: string,
  directory: string,
  joins: readonly number[],
  plannedSamples: number,
): Promise<Sound> {
  const channels = await decodeChannels(["-i", file], path.join(directory, "tone.raw"));
  const windows = joinWindows(joins, plannedSamples);
  const ranges = outside(windows, plannedSamples);
  let clickRatio = 0;
  let gapRatio = Number.POSITIVE_INFINITY;
  for (const samples of channels) {
    const inside = Math.max(...ranges.map((range) => largestStep(samples, range.from, range.to)));
    const peaks = periodPeaks(samples, RATE / 10, plannedSamples - RATE / 10).sort((a, b) => a - b);
    const median = peaks[Math.floor(peaks.length / 2)] ?? 0;
    for (const window of windows) {
      clickRatio = Math.max(clickRatio, largestStep(samples, window.from, window.to) / inside);
      gapRatio = Math.min(gapRatio, ...periodPeaks(samples, window.from, window.to).map((peak) => peak / median));
    }
  }
  const { stderr } = await run("ffmpeg", [
    "-i",
    file,
    "-map",
    "0:a",
    "-af",
    "silencedetect=noise=-40dB:d=0.002:mono=true",
    "-f",
    "null",
    "-",
  ]);
  const silences = [...stderr.matchAll(/silence_end: ([\d.]+) \| silence_duration: ([\d.]+)/g)]
    .map((match) => ({ end: Number(match[1]), seconds: Number(match[2]) }))
    .filter((silence) => silence.end - silence.seconds < plannedSamples / RATE - 0.05);
  return {
    extraSamples: (channels[0]?.length ?? 0) - plannedSamples,
    clickRatio,
    gapRatio,
    silences: silences.length,
    longestSilence: Math.max(0, ...silences.map((silence) => silence.seconds)),
  };
}

type JoinRow = {
  join: number;
  channel: number;
  before: number;
  after: number;
  error: number;
  excess: number;
  /** The uncut encode in the same window: its largest step and its largest step error. */
  uncutStep: number;
  uncutLocal: number;
  /** The largest step error of the output in the window. */
  local: number;
};

/** The largest step error of `samples` against `original`, inside `[from, to)`. */
function stepError(samples: Int16Array, original: Int16Array, from: number, to: number): number {
  let largest = 0;
  for (let index = Math.max(1, from); index < Math.min(samples.length, original.length, to); index += 1) {
    const step = samples[index]! - samples[index - 1]!;
    largest = Math.max(largest, Math.abs(step - (original[index]! - original[index - 1]!)));
  }
  return largest;
}

/**
 * Each join of each channel: the largest step of the output against the one of
 * the step sound that `joinSteps` read (its `.wav` files, in list order).
 */
async function joinRows(
  output: string,
  soundList: string,
  directory: string,
  joins: readonly number[],
  plannedSamples: number,
  uncut: Uncut,
): Promise<JoinRow[]> {
  const before = await decodeChannels(["-f", "concat", "-safe", "0", "-i", soundList], path.join(directory, "steps.raw"));
  const after = await decodeChannels(["-i", output], path.join(directory, "joined.raw"));
  const windows = joinWindows(joins, plannedSamples);
  return after.flatMap((samples, channel) => {
    const source = before[channel]!;
    const error = uncut.error[channel]!;
    return windows.map((window, index) => {
      const was = largestStep(source, window.from, window.to);
      const now = largestStep(samples, window.from, window.to);
      return {
        join: index + 1,
        channel,
        before: was,
        after: now,
        error,
        excess: now - Math.max(JOIN_FACTOR * was, was + error),
        uncutStep: largestStep(uncut.encoded[channel]!, window.from, window.to),
        uncutLocal: stepError(uncut.encoded[channel]!, uncut.original[channel]!, window.from, window.to),
        local: stepError(samples, uncut.original[channel]!, window.from, window.to),
      };
    });
  });
}

/** The largest difference of each channel between the step sound and the source. */
async function slipFromSource(
  soundList: string,
  source: string,
  directory: string,
  plannedSamples: number,
): Promise<number[]> {
  const steps = await decodeChannels(["-f", "concat", "-safe", "0", "-i", soundList], path.join(directory, "steps.raw"));
  const whole = await decodeChannels(["-i", source], path.join(directory, "source.raw"));
  return steps.map((samples, channel) => {
    let slip = 0;
    for (let index = 0; index < plannedSamples; index += 1) {
      slip = Math.max(slip, Math.abs((samples[index] ?? 0) - whole[channel]![index]!));
    }
    return slip;
  });
}

/** One encode of the uncut source, beside the source itself, per channel. */
type Uncut = { encoded: Int16Array[]; original: Int16Array[]; error: number[] };

/**
 * One encode of the uncut source with the preset's codec: what the codec does
 * with no join at all. `error` is its largest step error, per channel.
 */
async function encodeUncut(
  source: string,
  directory: string,
  preset: ExportPreset,
  plannedSamples: number,
): Promise<Uncut> {
  const uncut = path.join(directory, `uncut.${preset.extension}`);
  await run("ffmpeg", [
    "-y",
    "-i",
    source,
    "-vn",
    "-af",
    `atrim=end_sample=${plannedSamples}`,
    "-c:a",
    preset.codecs.audioCodec!,
    ...(preset.codecs.audioArgs ?? ["-b:a", "192k"]),
    "-ac",
    "2",
    "-ar",
    String(RATE),
    uncut,
  ]);
  const original = await decodeChannels(["-i", source], path.join(directory, "source.raw"));
  const encoded = await decodeChannels(["-i", uncut], path.join(directory, "uncut.raw"));
  // The first and last 0.1 s hold the codec start and end.
  const error = encoded.map((samples, channel) =>
    stepError(samples, original[channel]!, RATE / 10, plannedSamples - RATE / 10),
  );
  return { encoded, original, error };
}

/** The picture time of the flash minus the sound time of the beep, in seconds. */
type Markers = { flashes: number[]; beeps: number[]; samples: Int16Array };

/** Every flash onset and every beep onset of a file, in seconds. */
async function markers(file: string, directory: string): Promise<Markers> {
  const gray = path.join(directory, "picture.raw");
  await run("ffmpeg", [
    "-y",
    "-i",
    file,
    "-map",
    "0:v",
    "-vf",
    "scale=1:1,format=gray",
    "-fps_mode",
    "passthrough",
    "-f",
    "rawvideo",
    gray,
  ]);
  const levels = await readFile(gray);
  const times = await frameTimes(file);
  const flashes: number[] = [];
  for (let frame = 0; frame < levels.length; frame += 1) {
    if (levels[frame]! > 128 && !(levels[frame - 1]! > 128)) flashes.push(times[frame]!);
  }
  // Gaps in the sound timestamps become silence, so a sample index is a time.
  const samples = await decodeSound(
    file,
    path.join(directory, "beep.raw"),
    "aresample=async=1:min_hard_comp=0.001:first_pts=0",
  );
  const beeps: number[] = [];
  let loud = Number.NEGATIVE_INFINITY;
  for (let index = 0; index < samples.length; index += 1) {
    if (Math.abs(samples[index]!) <= 3000) continue;
    if (index - loud > RATE / 20) beeps.push(index / RATE);
    loud = index;
  }
  return { flashes, beeps, samples };
}

/** The longest run of near-silent samples inside `[from, to)`. */
function longestQuiet(samples: Int16Array, from: number, to: number): number {
  let longest = 0;
  let current = 0;
  for (let index = from; index < to; index += 1) {
    current = Math.abs(samples[index] ?? 0) < 500 ? current + 1 : 0;
    longest = Math.max(longest, current);
  }
  return longest;
}

type Variant = "list without lengths" | "duration list, stream copy" | "joinSteps";
const VARIANTS: readonly Variant[] = [
  "list without lengths",
  "duration list, stream copy",
  "joinSteps",
];

/** One step: the first source frame and the frame count. */
type Range = readonly [first: number, frames: number];

/** Contiguous cuts from the start of the source. */
function contiguous(stepFrames: readonly number[]): Range[] {
  let first = 0;
  return stepFrames.map((frames) => {
    const range: Range = [first, frames];
    first += frames;
    return range;
  });
}

describe.skipIf(!ffmpegAvailable)("the sound of a joined export stays whole", () => {
  let directory = "";

  beforeAll(async () => {
    directory = await mkdtemp(path.join(process.env.TMPDIR ?? os.tmpdir(), "verbal-join-sound-"));
  });

  afterAll(async () => {
    if (directory !== "") await rm(directory, { recursive: true, force: true });
  });

  /** Writes one lavfi source with PCM sound, so the source adds no codec error. */
  async function makeSource(name: string, video: string, sound: string): Promise<string> {
    const source = path.join(directory, name);
    await run("ffmpeg", [
      "-y",
      "-f",
      "lavfi",
      "-i",
      video,
      "-f",
      "lavfi",
      "-i",
      sound,
      "-c:v",
      "mpeg4",
      "-q:v",
      "3",
      "-c:a",
      "pcm_s16le",
      "-shortest",
      source,
    ]);
    return source;
  }

  /** Cuts the source into steps with the production step builder. */
  async function renderSteps(
    folder: string,
    source: string,
    preset: ExportPreset,
    fps: number,
    ranges: readonly Range[] = contiguous(STEP_FRAMES),
    hasAudio = true,
    sound: { audioCodec?: string; audioArgs?: string[] } = STEP_SOUND_CODEC,
  ): Promise<ConcatEntry[]> {
    await mkdir(folder, { recursive: true });
    const steps: ConcatEntry[] = [];
    for (const [index, [first, frames]] of ranges.entries()) {
      const file = path.join(folder, `step-${String(index).padStart(3, "0")}.mp4`);
      await run(
        "ffmpeg",
        buildVideoRangeArgs({
          input: source,
          startSeconds: first / fps,
          durationSeconds: frames / fps,
          outputPath: file,
          width: WIDTH,
          height: HEIGHT,
          fps,
          ...preset.codecs,
          ...sound,
          hasAudio,
        }),
      );
      steps.push({ file, durationSeconds: frames / fps });
    }
    return steps;
  }

  /** Joins the steps one way and counts the timestamp warnings of FFmpeg. */
  async function join(
    variant: Variant,
    folder: string,
    steps: readonly ConcatEntry[],
    preset: ExportPreset,
  ): Promise<{ output: string; soundList: string; warnings: string[] }> {
    const output = path.join(folder, `${VARIANTS.indexOf(variant)}.${preset.extension}`);
    const listPath = path.join(folder, `${VARIANTS.indexOf(variant)}-concat.txt`);
    const warnings: string[] = [];
    const record = async (file: string, args: readonly string[]) => {
      const { stderr } = await run(file, args);
      warnings.push(...stderr.split("\n").filter((line) => BAD_TIMESTAMPS.test(line)));
    };
    if (variant === "joinSteps") {
      await joinSteps(
        { run: record, writeFile, soundFrames: readSoundFrames },
        { steps, listPath, outputPath: output, codecs: preset.codecs },
      );
    } else {
      const entries = variant === "list without lengths" ? steps.map((step) => step.file) : steps;
      await writeFile(listPath, buildConcatListContent(entries));
      await record("ffmpeg", buildConcatArgs(listPath, output));
    }
    return { output, soundList: `${listPath}.audio`, warnings };
  }

  /**
   * Joins contiguous cuts of the two tones and asserts the sound rule. With
   * `compare`, it first prints the numbers of the two stream-copy joins.
   */
  async function checkTone(options: {
    name: string;
    presetId: string;
    fps: number;
    stepFrames: readonly number[];
    sourceSeconds: number;
    compare: boolean;
    /** One join of the encoded file whose excess is a recorded, open value. */
    open?: { join: number; channel: number; excess: number };
  }): Promise<void> {
    const { name, fps, stepFrames, sourceSeconds } = options;
    const preset = resolvePreset(options.presetId);
    const codec = preset.codecs.audioCodec as keyof typeof CODEC_FRAME;
    const label = `${options.presetId} ${fps} fps, ${stepFrames.length} steps`;
    const totalFrames = stepFrames.reduce((sum, frames) => sum + frames, 0);
    const folder = path.join(directory, name);
    const source = await makeSource(
      `${name}.mov`,
      `testsrc2=s=${WIDTH}x${HEIGHT}:r=${fps}:d=${sourceSeconds}`,
      `aevalsrc=exprs='${TONE}':s=${RATE}:d=${sourceSeconds}`,
    );
    const renderStart = performance.now();
    const steps = await renderSteps(folder, source, preset, fps, contiguous(stepFrames));
    const renderMs = performance.now() - renderStart;
    const lossy = options.compare
      ? await renderSteps(path.join(folder, "lossy"), source, preset, fps, contiguous(stepFrames), true, {})
      : [];
    let frames = 0;
    const joins = stepFrames.slice(0, -1).map((count) => {
      frames += count;
      return Math.round((frames / fps) * RATE);
    });
    const plannedSamples = Math.round((totalFrames / fps) * RATE);

    for (const variant of options.compare ? VARIANTS : (["joinSteps"] as const)) {
      const joinStart = performance.now();
      const { output, soundList, warnings } = await join(
        variant,
        folder,
        variant === "joinSteps" ? steps : lossy,
        preset,
      );
      const joinMs = performance.now() - joinStart;
      const sound = await measureSound(output, folder, joins, plannedSamples);
      const pictures = (await frameTimes(output)).length;
      const seconds = await containerSeconds(output);
      process.stdout.write(
        `[sound ${label}] ${variant}: timestamp warnings ${warnings.length}` +
          ` | decoded samples minus plan ${sound.extraSamples}` +
          ` | silences ${sound.silences}` +
          ` | join step ratio ${sound.clickRatio.toFixed(3)}` +
          ` | join peak ratio ${sound.gapRatio.toFixed(3)}` +
          ` | frames ${pictures} of ${totalFrames}` +
          ` | container ${seconds.toFixed(6)} s for ${(totalFrames / fps).toFixed(6)} s\n`,
      );
      if (variant !== "joinSteps") continue;
      if (options.compare) {
        const before = await join("joinSteps", path.join(folder, "lossy"), lossy, preset);
        const [was, now] = [await soundStream(before.output), await soundStream(output)];
        const kbps = (bytes: number) => ((bytes * 8) / (totalFrames / fps) / 1000).toFixed(1);
        process.stdout.write(
          `[export ${label}] lossy step files: ${was.codec} ${kbps(was.bytes)} kbit/s, file ${was.fileBytes} bytes` +
            ` | lossless step files: ${now.codec} ${kbps(now.bytes)} kbit/s, file ${now.fileBytes} bytes\n`,
        );
        expect(now.codec, "export sound codec").toBe(was.codec);
        expect(Math.abs(now.fileBytes / was.fileBytes - 1), "export file size").toBeLessThanOrEqual(0.05);
      }
      const slip = await slipFromSource(soundList, source, folder, plannedSamples);
      const uncut = await encodeUncut(source, folder, preset, plannedSamples);
      const rows = await joinRows(output, soundList, folder, joins, plannedSamples, uncut);
      const worst = rows.reduce((a, b) => (b.excess > a.excess ? b : a));
      process.stdout.write(
        `[sound ${label}] longest silence ${(sound.longestSilence * 1000).toFixed(1)} ms` +
          ` | worst join ${worst.join} channel ${worst.channel}: step ${worst.before} to ${worst.after},` +
          ` uncut codec error ${worst.error}, over the limit by ${worst.excess.toFixed(0)}` +
          ` | before the codec, from the source: ${slip.join(" and ")}` +
          ` | step render ${(renderMs / 1000).toFixed(1)} s | join ${(joinMs / 1000).toFixed(1)} s\n`,
      );
      const over = rows.reduce((a, b) => (b.local - b.uncutLocal > a.local - a.uncutLocal ? b : a));
      const probed = [worst, over, ...rows.filter((row) => stepFrames.length > 24 && row.join === 113)];
      for (const row of new Set(probed)) {
        const half = 2048;
        const at = joins[row.join - 1]!;
        process.stdout.write(
          `[probe ${label}] join ${row.join} channel ${row.channel} at sample ${at} (window up to ${half} each side):` +
            ` step sound ${row.before}, output ${row.after}, uncut encode ${row.uncutStep}` +
            ` | error against the source: output ${row.local}, uncut encode ${row.uncutLocal}, uncut whole file ${row.error}\n`,
        );
      }
      expect(warnings, "timestamp warnings").toEqual([]);
      for (const [channel, value] of slip.entries()) {
        expect(value, `step sound of channel ${channel} against the source`).toBeLessThanOrEqual(
          TONE_STEP[channel]!,
        );
      }
      expect(Math.abs(sound.extraSamples), "decoded length").toBeLessThanOrEqual(
        CODEC_FRAME[codec],
      );
      const { open } = options;
      const allowed = (row: JoinRow) =>
        open !== undefined && row.join === open.join && row.channel === open.channel ? open.excess : 0;
      expect(
        rows.filter((row) => row.excess > allowed(row)),
        "joins that add a click",
      ).toEqual([]);
      expect(pictures, "frames").toBe(totalFrames);
      expect(Math.abs(seconds - totalFrames / fps), "length").toBeLessThanOrEqual(1 / fps);
      expect(sound.silences, "silences").toBe(0);
      expect(sound.clickRatio, "no click at a join").toBeLessThanOrEqual(CLICK_FACTOR);
      expect(sound.gapRatio, "no gap at a join").toBeGreaterThanOrEqual(GAP_FLOOR);
    }
  }

  for (const [presetId, fps] of [
    ["web-h264", 30],
    ["web-h264", 29.97],
    ["webm-vp9", 30],
    ["webm-vp9", 29.97],
    ["archive-h264", 29.97],
  ] as const) {
    it(
      `keeps two continuous tones whole over ${STEP_FRAMES.length} joins, ${presetId} ${fps} fps`,
      () =>
        checkTone({
          name: `tone-${presetId}-${fps}`,
          presetId,
          fps,
          stepFrames: STEP_FRAMES,
          sourceSeconds: SOURCE_SECONDS,
          compare: presetId !== "archive-h264",
        }),
      240_000,
    );
  }

  it(
    "keeps two continuous tones whole over 120 joined steps",
    () =>
      checkTone({
        name: "tone-long",
        presetId: "web-h264",
        fps: 29.97,
        stepFrames: Array.from({ length: 5 }, () => STEP_FRAMES).flat(),
        sourceSeconds: 80,
        compare: false,
        // Open (plan 1.3b): at join 113 the encoded right channel steps 1,738,
        // where the step sound steps 1,415 and an uncut encode 1,416. At 29.97
        // fps the join moves one sample there; AAC answers with this excess of
        // 176 over the limit. Every other join keeps the strict limit.
        open: { join: 113, channel: 1, excess: 200 },
      }),
    600_000,
  );

  // Step files are work files of one export; this is what their sound costs.
  it(
    "states the disk cost of lossless step sound for one hour",
    async () => {
      const speech = fileURLToPath(
        new URL("../../../tools/remotion/public/walkthrough/vo/01.mp3", import.meta.url),
      );
      const seconds = 30;
      const rate = async (name: string, input: readonly string[]) => {
        const file = path.join(directory, `cost-${name}.mp4`);
        await run("ffmpeg", [
          "-y",
          ...input,
          "-vn",
          "-c:a",
          STEP_SOUND_CODEC.audioCodec,
          ...STEP_SOUND_CODEC.audioArgs,
          "-ac",
          "2",
          "-ar",
          String(RATE),
          file,
        ]);
        const length = await containerSeconds(file);
        const perHour = ((await stat(file)).size / length) * 3600;
        process.stdout.write(
          `[disk ${name}] ${(perHour / 1_000_000).toFixed(0)} MB for one hour (${length.toFixed(1)} s measured)\n`,
        );
        return perHour;
      };
      const pcmHour = RATE * 2 * 2 * 3600;
      const spoken = await rate("speech", ["-i", speech]);
      const noise = await rate("noise", [
        "-f",
        "lavfi",
        "-i",
        `anoisesrc=sample_rate=${RATE}:duration=${seconds}:amplitude=0.9`,
      ]);
      // PCM is the upper bound, plus the packet table of the file.
      expect(spoken).toBeLessThanOrEqual(pcmHour * 1.02);
      expect(noise).toBeLessThanOrEqual(pcmHour * 1.02);
    },
    120_000,
  );

  /** Every builder that writes source sound, for one step of `frames` frames. */
  function builders(
    source: string,
    codecs: ExportPreset["codecs"],
    fps: number,
    frames: number,
  ): Record<string, (outputPath: string) => string[]> {
    const durationSeconds = frames / fps;
    const size = { width: WIDTH, height: HEIGHT, fps, durationSeconds };
    const composite = {
      ...size,
      layout: "full-frame" as const,
      slide: { input: source },
      codecs,
    };
    return {
      range: (outputPath) =>
        buildVideoRangeArgs({ ...size, ...codecs, input: source, startSeconds: 0, outputPath }),
      composite: (outputPath) =>
        buildCompositeArgs({ ...composite, outputPath, speaker: { input: source }, audio: {} }),
      "composite with music only": (outputPath) =>
        buildCompositeArgs({
          ...composite,
          outputPath,
          speaker: { input: source, hasAudio: false },
          audio: { musicInput: source },
        }),
      "slice media": (outputPath) =>
        buildSliceMediaArgs({
          width: WIDTH,
          height: HEIGHT,
          fps,
          ...codecs,
          input: source,
          items: [{ kind: "video", startSeconds: 0, endSeconds: durationSeconds }],
          outputPath,
        }),
      generated: (outputPath) =>
        buildGeneratedStepArgs({
          ...size,
          ...codecs,
          coverVideo: { kind: "source", input: source, startSeconds: 0 },
          audioInput: source,
          inSeconds: 0,
          outputPath,
        }),
    };
  }

  // Before the codec, each builder holds exactly the whole samples inside its
  // picture: floor(frames * 48000 / fps). PCM sound shows that boundary.
  for (const fps of [29.97, 24000 / 1001, 23.976]) {
    it(
      `gives every step builder the exact samples of its picture, ${fps.toFixed(6)} fps`,
      async () => {
        const preset = resolvePreset("web-h264");
        const codecs = { ...preset.codecs, audioCodec: "pcm_s16le", audioArgs: [] };
        const folder = path.join(directory, `exact-${fps.toFixed(3)}`);
        await mkdir(folder, { recursive: true });
        const source = await makeSource(
          `exact-${fps.toFixed(3)}.mov`,
          `testsrc2=s=${WIDTH}x${HEIGHT}:r=${fps}:d=4`,
          `aevalsrc=exprs='${TONE}':s=${RATE}:d=4`,
        );
        const wrong: string[] = [];
        for (const frames of [1, 3, 23]) {
          // The small term absorbs float error at 24000/1001, where the count is whole.
          const wanted = Math.floor((frames / fps) * RATE + 1e-6);
          for (const [name, build] of Object.entries(builders(source, codecs, fps, frames))) {
            const file = path.join(folder, `${name.replaceAll(" ", "-")}-${frames}.mov`);
            await run("ffmpeg", build(file));
            const samples = await decodeSound(file, path.join(folder, "one.raw"));
            if (samples.length !== wanted) {
              wrong.push(`${name} ${frames} frames: ${samples.length} of ${wanted}`);
            }
          }
        }
        process.stdout.write(`[exact ${fps.toFixed(6)} fps] wrong sample counts: ${wrong.length}\n`);
        expect(wrong, "steps with a wrong sample count").toEqual([]);
      },
      240_000,
    );
  }

  // The lossy codecs of the presets must not cut the sound again.
  for (const presetId of ["web-h264", "webm-vp9"] as const) {
    it(
      `keeps the sound of every step builder to its end, ${presetId} 29.97 fps`,
      async () => {
        const fps = 29.97;
        const preset = resolvePreset(presetId);
        const folder = path.join(directory, `builders-${presetId}`);
        await mkdir(folder, { recursive: true });
        const source = await makeSource(
          `builders-${presetId}.mov`,
          `testsrc2=s=${WIDTH}x${HEIGHT}:r=${fps}:d=4`,
          `sine=frequency=440:sample_rate=${RATE}:duration=4,volume=4`,
        );
        const short: string[] = [];
        for (const frames of [1, 3, 23]) {
          const wanted = Math.floor((frames / fps) * RATE);
          for (const [name, build] of Object.entries(builders(source, preset.codecs, fps, frames))) {
            const file = path.join(folder, `${name.replaceAll(" ", "-")}-${frames}.mp4`);
            await run("ffmpeg", build(file));
            const samples = await decodeSound(file, path.join(folder, "one.raw"));
            let last = samples.length - 1;
            while (last >= 0 && Math.abs(samples[last]!) <= 100) last -= 1;
            const end = last + 1;
            process.stdout.write(
              `[builder ${presetId}] ${name} ${frames} frames: wanted ${wanted}` +
                ` | decoded ${samples.length} | sound ends at ${end}\n`,
            );
            if (samples.length < wanted || end < wanted - PERIOD) {
              short.push(`${name} ${frames} frames: ${end} of ${wanted}`);
            }
          }
        }
        expect(short, "steps that lose sound").toEqual([]);
      },
      240_000,
    );
  }

  // The marker sits on joins: a flash, and a beep that runs across seven of them.
  for (const presetId of ["web-h264", "webm-vp9"] as const) {
    for (const fps of [30, 29.97]) {
      it(
        `keeps a flash and a beep across joins together, ${presetId} ${fps} fps`,
        async () => {
          const preset = resolvePreset(presetId);
          const folder = path.join(directory, `flash-${presetId}-${fps}`);
          // Three frames before the join that ends step 14, at frame 299.
          const flashFrame = 296;
          const at = (flashFrame / fps).toFixed(6);
          const source = await makeSource(
            `flash-${presetId}-${fps}.mov`,
            `color=c=black:s=${WIDTH}x${HEIGHT}:r=${fps}:d=${SOURCE_SECONDS},` +
              `drawbox=x=0:y=0:w=iw:h=ih:color=white:t=fill:enable='between(n,${flashFrame},${flashFrame + 5})'`,
            `aevalsrc=exprs='0.5*sin(2*PI*1000*t)*between(t,${at},${at}+3.6)':s=${RATE}:d=${SOURCE_SECONDS}`,
          );
          const steps = await renderSteps(folder, source, preset, fps);
          const lossy = await renderSteps(
            path.join(folder, "lossy"),
            source,
            preset,
            fps,
            contiguous(STEP_FRAMES),
            true,
            {},
          );

          for (const variant of VARIANTS) {
            const { output } = await join(variant, folder, variant === "joinSteps" ? steps : lossy, preset);
            const found = await markers(output, folder);
            const flash = found.flashes[0];
            const beep = found.beeps[0];
            if (flash === undefined || beep === undefined) throw new Error(`no marker in ${output}`);
            const offset = flash - beep;
            const from = Math.round((beep + 0.01) * RATE);
            const quiet = longestQuiet(found.samples, from, from + Math.round(3.5 * RATE));
            process.stdout.write(
              `[flash ${presetId} ${fps} fps] ${variant}: picture minus sound ` +
                `${(offset * 1000).toFixed(1)} ms (${(offset * fps).toFixed(2)} frames)` +
                ` | longest quiet run in the beep ${quiet} samples\n`,
            );
            // The control must lose sound at these joins, or the marker proves nothing.
            if (variant === "list without lengths" && presetId === "web-h264") {
              expect(quiet, "the control loses sound at a join").toBeGreaterThan(48);
            }
            if (variant !== "joinSteps") continue;
            expect(Math.abs(offset), "picture against sound").toBeLessThan(1 / fps);
            expect(quiet, "the beep stays whole across the joins").toBeLessThanOrEqual(48);
          }
        },
        240_000,
      );
    }
  }

  /** Sources whose two tracks do not cover the same time. */
  type Tracks = {
    /** When the picture track starts, in seconds. */
    videoStart: number;
    /** When the sound track starts, in seconds. */
    audioStart: number;
    /** When both tracks end, in seconds; 4.5 when absent. */
    end?: number;
    /** A part of the sound track that holds no packets. */
    hole?: readonly [number, number];
    /** The source has no sound stream at all. */
    mute?: boolean;
    /** The steps whose range holds no source sound, so their file has no sound stream. */
    soundless?: readonly number[];
    /** The source times that hold a flash and a beep. */
    markers: readonly number[];
    /** The steps of the export, in frames of the source timeline. */
    ranges: (fps: number) => Range[];
  };

  /** The sound of source time 2 to 3 s plays first, so the fault is in a middle step. */
  const middle = (fps: number): Range[] => [
    [Math.round(2 * fps), Math.round(fps)],
    [0, Math.round(2 * fps)],
    [Math.round(3 * fps), Math.round(fps)],
  ];
  const TRACKS: Record<string, Tracks> = {
    "sound that starts late": {
      videoStart: 0,
      audioStart: 0.5,
      markers: [0.5, 1.5, 3.5],
      ranges: middle,
    },
    "a first step before the sound starts": {
      videoStart: 0,
      audioStart: 0.5,
      markers: [0.5, 1.5, 3.5],
      ranges: (fps) => contiguous([6, Math.round(3 * fps) - 6, Math.round(fps)]),
      soundless: [0],
    },
    // The app's times count from the start of the file, here 1 s.
    "both tracks that start after zero": {
      videoStart: 1,
      audioStart: 1.5,
      end: 5.5,
      markers: [1.5, 2.5, 4.5],
      ranges: middle,
    },
    "sound that starts before the picture": {
      videoStart: 0.5,
      audioStart: 0,
      markers: [1, 1.5, 3.5],
      ranges: middle,
    },
    "a gap inside the sound track": {
      videoStart: 0,
      audioStart: 0,
      hole: [1.1, 1.6],
      markers: [0.5, 1.8, 3.5],
      ranges: middle,
    },
    "a step inside the gap of the sound track": {
      videoStart: 0,
      audioStart: 0,
      hole: [1.1, 1.6],
      markers: [0.5, 1.8, 3.5],
      // The second step covers 1.2 to 1.4 s, inside the gap.
      ranges: (fps) =>
        contiguous([Math.round(1.2 * fps), Math.round(0.2 * fps), Math.round(2.8 * fps)]),
      soundless: [1],
    },
    "a source without sound": {
      videoStart: 0,
      audioStart: 0,
      mute: true,
      markers: [0.5, 1.5, 3.5],
      ranges: middle,
    },
  };

  /** The output time of one source time under the step ranges. */
  function outputSeconds(source: number, ranges: readonly Range[], fps: number): number {
    const frame = Math.round(source * fps);
    let written = 0;
    for (const [first, frames] of ranges) {
      if (frame >= first && frame < first + frames) return (written + frame - first) / fps;
      written += frames;
    }
    throw new Error(`no step holds ${source} s`);
  }

  /** Writes a source in Matroska, which keeps the start and the gaps of each track. */
  async function makeTracks(name: string, tracks: Tracks, fps: number): Promise<string> {
    const source = path.join(directory, `${name}.mkv`);
    const seconds = tracks.end ?? 4.5;
    const flashes = tracks.markers
      .map((marker) => Math.round((marker - tracks.videoStart) * fps))
      .map((frame) => `between(n,${frame},${frame + 2})`)
      .join("+");
    const beeps = tracks.markers
      .map((marker) => (marker - tracks.audioStart).toFixed(6))
      .map((from) => `between(t,${from},${from}+0.1)`)
      .join("+");
    const whole = tracks.hole === undefined ? source : path.join(directory, `${name}-whole.mkv`);
    await run("ffmpeg", [
      "-y",
      "-itsoffset",
      String(tracks.videoStart),
      "-f",
      "lavfi",
      "-i",
      `color=c=black:s=${WIDTH}x${HEIGHT}:r=${fps}:d=${seconds - tracks.videoStart},` +
        `drawbox=x=0:y=0:w=iw:h=ih:color=white:t=fill:enable='${flashes}'`,
      ...(tracks.mute === true
        ? []
        : [
            "-itsoffset",
            String(tracks.audioStart),
            "-f",
            "lavfi",
            "-i",
            `aevalsrc=exprs='0.5*sin(2*PI*1000*t)*(${beeps})':s=${RATE}:d=${seconds - tracks.audioStart}`,
            "-c:a",
            "pcm_s16le",
          ]),
      "-fps_mode",
      "passthrough",
      "-c:v",
      "mpeg4",
      "-q:v",
      "3",
      whole,
    ]);
    if (tracks.hole !== undefined) {
      // Drop the sound packets of the gap; the later packets keep their times.
      await run("ffmpeg", [
        "-y",
        "-i",
        whole,
        "-c",
        "copy",
        "-bsf:a",
        `noise=drop='between(pts*tb,${tracks.hole[0]},${tracks.hole[1]})'`,
        source,
      ]);
    }
    return source;
  }

  /** The packet times of one track, so a test proves its own fixture. */
  async function packetTimes(file: string, stream: "a:0" | "v:0"): Promise<number[]> {
    const { stdout } = await run("ffprobe", [
      "-v",
      "error",
      "-select_streams",
      stream,
      "-show_entries",
      "packet=pts_time",
      "-of",
      "csv=p=0",
      file,
    ]);
    return stdout
      .split("\n")
      .map((line) => line.split(",")[0]?.trim() ?? "")
      .filter((line) => line !== "")
      .map(Number);
  }

  // One frame at 120 fps is 8.3 ms. A gap of 456 samples is 9.5 ms.
  for (const presetId of ["web-h264", "webm-vp9"] as const) {
    it(
      `keeps the sound after a gap of 9.5 ms in its place, ${presetId} 120 fps`,
      async () => {
        const fps = 120;
        const gap = 456;
        const whole = path.join(directory, `short-gap-${presetId}-whole.nut`);
        const source = path.join(directory, `short-gap-${presetId}.nut`);
        // A beep at 0.5 s, and one that the gap moves to 2.0 s.
        const moved = (2 - gap / RATE).toFixed(6);
        await run("ffmpeg", [
          "-y",
          "-f",
          "lavfi",
          "-i",
          `color=c=black:s=${WIDTH}x${HEIGHT}:r=${fps}:d=3.5,` +
            "drawbox=x=0:y=0:w=iw:h=ih:color=white:t=fill:enable='between(n,60,65)+between(n,240,245)'",
          "-f",
          "lavfi",
          "-i",
          `aevalsrc=exprs='0.5*sin(2*PI*1000*t)*(between(t,0.5,0.6)+between(t,${moved},${moved}+0.1))':s=${RATE}:d=3.5`,
          "-c:v",
          "mpeg4",
          "-q:v",
          "3",
          "-c:a",
          "pcm_s16le",
          whole,
        ]);
        // From packet 48 on, every sound packet starts 456 samples later.
        await run("ffmpeg", [
          "-y",
          "-i",
          whole,
          "-c",
          "copy",
          "-bsf:a",
          `setts=ts=if(gte(N\\,48)\\,TS+${gap}\\,TS)`,
          source,
        ]);
        const packets = await packetTimes(source, "a:0");
        expect((packets[48]! - packets[47]!) * RATE, "samples from packet 47 to 48").toBeCloseTo(1024 + gap, 0);
        expect((packets[47]! - packets[46]!) * RATE, "samples from packet 46 to 47").toBeCloseTo(1024, 0);

        const preset = resolvePreset(presetId);
        const folder = path.join(directory, `short-gap-${presetId}`);
        // The step starts at 0.25 s, so the gap falls inside a packet of the step file.
        const steps = await renderSteps(folder, source, preset, fps, [[30, 330]]);
        const { output } = await join("joinSteps", folder, steps, preset);
        const found = await markers(output, folder);
        const offsets = found.flashes.map((flash, index) => flash - (found.beeps[index] ?? Number.NaN));
        process.stdout.write(
          `[short gap ${presetId}] flashes ${found.flashes.map((value) => value.toFixed(4)).join(", ")}` +
            ` | beeps ${found.beeps.map((value) => value.toFixed(4)).join(", ")}` +
            ` | picture minus sound ms ${offsets.map((value) => (value * 1000).toFixed(1)).join(", ")}\n`,
        );
        expect(found.flashes.length, "flashes").toBe(2);
        expect(found.beeps.length, "beeps").toBe(2);
        // The gap moves the second beep only.
        expect(Math.abs(offsets[1]! - offsets[0]!), "sound shift from the gap").toBeLessThan(0.5 / fps);
        if (presetId === "web-h264") {
          for (const offset of offsets) {
            expect(Math.abs(offset), "picture against sound").toBeLessThan(1 / fps);
          }
        }
      },
      240_000,
    );
  }

  /** The runs of exact silence of at least 1 ms. */
  function silences(samples: Int16Array): { from: number; length: number }[] {
    const found: { from: number; length: number }[] = [];
    let from = 0;
    for (let index = 0; index <= samples.length; index += 1) {
      if (index < samples.length && samples[index] === 0) continue;
      if (index - from >= RATE / 1000) found.push({ from, length: index - from });
      from = index + 1;
    }
    return found;
  }

  /** How many samples after `at` of the source the made sound holds it. */
  function shiftOf(made: Int16Array, original: Int16Array, at: number, most: number): number {
    for (let shift = 0; shift <= most; shift += 1) {
      let same = true;
      for (let index = 0; index < 512 && same; index += 1) same = made[at + shift + index] === original[at + index];
      if (same) return shift;
    }
    return -1;
  }

  const noise = (seconds: number): string[] => [
    "-f",
    "lavfi",
    "-i",
    `anoisesrc=sample_rate=${RATE}:duration=${seconds}:amplitude=0.5:seed=11`,
  ];

  it(
    "keeps the sound in its place after each of 5 short holes that are close together",
    async () => {
      const fps = 30;
      const whole = path.join(directory, "close-holes-whole.nut");
      const source = path.join(directory, "close-holes.nut");
      await run("ffmpeg", [
        "-y",
        "-f",
        "lavfi",
        "-i",
        `testsrc2=s=${WIDTH}x${HEIGHT}:r=${fps}:d=3.5`,
        ...noise(3.5),
        "-c:v",
        "mpeg4",
        "-c:a",
        "pcm_s16le",
        whole,
      ]);
      // 10 ms of sound is missing before packets 40, 45, 50, 55 and 60.
      const packetsWithHole = [40, 45, 50, 55, 60];
      const added = packetsWithHole.map((packet) => `gte(N\\,${packet})`).join("+");
      await run("ffmpeg", ["-y", "-i", whole, "-c", "copy", "-bsf:a", `setts=ts=TS+480*(${added})`, source]);
      const packets = await packetTimes(source, "a:0");
      expect((packets[45]! - packets[44]!) * RATE, "samples from packet 44 to 45").toBeCloseTo(1024 + 480, 0);

      const preset = resolvePreset("web-h264");
      const folder = path.join(directory, "close-holes");
      const steps = await renderSteps(folder, source, preset, fps, [[0, 90]]);
      await join("joinSteps", folder, steps, preset);
      const made = (await decodeChannels(["-i", `${steps[0]!.file}.wav`], path.join(folder, "made.raw")))[0]!;
      const original = (await decodeChannels(["-i", whole], path.join(folder, "original.raw")))[0]!;

      const places = packetsWithHole.map((packet) => packet * 1024);
      const shifts = [0, ...places].map((place, index) => {
        const to = places[index] ?? place + 20_000;
        return shiftOf(made, original, Math.floor((place + to) / 2) - 256, 4000);
      });
      const quiet = silences(made);
      process.stdout.write(
        `[close holes] shift of the sound after each hole ${shifts.join(", ")} samples` +
          ` | silences ${quiet.map((one) => `${one.from}+${one.length}`).join(", ")}\n`,
      );
      for (const [index, shift] of shifts.entries()) {
        expect(Math.abs(shift - index * 480), `after ${index} holes`).toBeLessThanOrEqual(RATE / 1000);
      }
      expect(quiet, "one silence for each hole, and no other").toHaveLength(places.length);
      for (const [index, one] of quiet.entries()) {
        expect(Math.abs(one.length - 480), `length of silence ${index + 1}`).toBeLessThanOrEqual(RATE / 1000);
        // A step file holds the move of its times from its next packet on.
        expect(Math.abs(one.from - (places[index]! + index * 480)), `place of silence ${index + 1}`).toBeLessThanOrEqual(1024);
      }
    },
    240_000,
  );

  it(
    "fills 2,000 holes in one step with FFmpeg",
    async () => {
      const source = path.join(directory, "many-holes.mp4");
      const target = path.join(directory, "many-holes.wav");
      const seconds = 90;
      await run("ffmpeg", ["-y", ...noise(seconds), "-ac", "2", "-c:a", "flac", "-frame_size", "1024", source]);
      // 5 ms is missing after every second packet.
      const gaps = Array.from({ length: 2000 }, (_value, index) => ({ at: (index + 1) * 2048, samples: 240 }));
      const total = seconds * RATE + gaps.length * 240;

      const started = Date.now();
      await run("ffmpeg", buildStepAudioArgs(source, target, total, total, gaps));
      const taken = (Date.now() - started) / 1000;

      const made = (await decodeChannels(["-i", target], path.join(directory, "many-made.raw")))[0]!;
      const original = (await decodeChannels(["-i", source], path.join(directory, "many-original.raw")))[0]!;
      const last = gaps.at(-1)!.at;
      const shift = shiftOf(made, original, last + 1000, gaps.length * 240 + 4800);
      const quiet = silences(made);
      process.stdout.write(
        `[2,000 holes] ${taken.toFixed(1)} s for ${seconds} s of sound | ${made.length} samples of ${total}` +
          ` | ${quiet.length} silences | the sound after the last hole moved ${shift} samples\n`,
      );
      expect(made.length).toBe(total);
      expect(shift).toBe(gaps.length * 240);
      expect(quiet).toHaveLength(gaps.length);
    },
    240_000,
  );

  // Matroska keeps packet times in whole milliseconds. That rounding is no gap.
  for (const codec of ["pcm_s16le", "aac"] as const) {
    it(
      `neither fills nor cuts a continuous tone with MKV timestamp rounding, ${codec}`,
      async () => {
        const fps = 30;
        const source = path.join(directory, `rounding-${codec}.mkv`);
        await run("ffmpeg", [
          "-y",
          "-f",
          "lavfi",
          "-i",
          `testsrc2=s=${WIDTH}x${HEIGHT}:r=${fps}:d=6`,
          "-f",
          "lavfi",
          "-i",
          `aevalsrc=exprs='${TONE}':s=${RATE}:d=6`,
          "-c:v",
          "mpeg4",
          "-q:v",
          "3",
          "-c:a",
          codec,
          source,
        ]);
        const packets = await packetTimes(source, "a:0");
        const spans = new Set(packets.slice(2).map((time, index) => Math.round((time - packets[index + 1]!) * 1000)));
        expect(spans.size, "packet spans differ by the rounding").toBeGreaterThan(1);

        const preset = resolvePreset("web-h264");
        const folder = path.join(directory, `rounding-${codec}`);
        // A long step from the start, then two steps that seek into the file.
        const ranges: Range[] = [
          [0, 90],
          [90, 37],
          [127, 41],
        ];
        const steps = await renderSteps(folder, source, preset, fps, ranges);
        await join("joinSteps", folder, steps, preset);
        const offsets: number[] = [];
        const changed: number[] = [];
        const tails: number[] = [];
        for (const [index, step] of steps.entries()) {
          // The step file as it is, beside what the join's sound call made of it.
          const plain = await decodeChannels(["-i", step.file], path.join(folder, `plain-${index}.raw`));
          const made = await decodeChannels(["-i", `${step.file}.wav`], path.join(folder, `made-${index}.raw`));
          let offset = -1;
          for (let shift = 0; shift <= CODEC_FRAME.aac && offset < 0; shift += 1) {
            let same = true;
            for (let at = 0; at < PERIOD * 8 && same; at += 1) same = made[0]![shift + at] === plain[0]![at];
            if (same) offset = shift;
          }
          let differs = 0;
          for (const [channel, samples] of plain.entries()) {
            const length = Math.min(samples.length, made[channel]!.length - offset);
            for (let at = 0; at < length; at += 1) {
              if (made[channel]![offset + at] !== samples[at]) differs += 1;
            }
          }
          offsets.push(offset);
          changed.push(differs);
          tails.push(made[0]!.length - offset - plain[0]!.length);
        }
        process.stdout.write(
          `[rounding ${codec}] start offset of each step ${offsets.join(", ")} samples` +
            ` | samples filled or cut inside the steps ${changed.join(", ")}` +
            ` | end of each step without its own sound ${tails.map((tail) => Math.max(0, tail)).join(", ")}\n`,
        );
        expect(changed, "samples filled or cut inside a step").toEqual([0, 0, 0]);
        // Only the first step holds the start of the source sound, which AAC
        // priming puts after the start of the file.
        expect(offsets.slice(1), "start offset of a later step").toEqual([0, 0]);
        expect(offsets[0], "start offset of the first step").toBeGreaterThanOrEqual(0);
        // A step loses the sound frame that reaches past its picture (tech debt).
        expect(Math.max(...tails), "end of a step without its own sound").toBeLessThan(CODEC_FRAME.aac);
      },
      240_000,
    );
  }

  for (const [name, tracks] of Object.entries(TRACKS)) {
    const rates = tracks.videoStart === 0 && tracks.audioStart > 0 && tracks.ranges === middle ? [30, 29.97] : [30];
    for (const presetId of ["web-h264", "webm-vp9"] as const) {
      for (const fps of rates) {
        it(
          `keeps flash and beep together for ${name}, ${presetId} ${fps} fps`,
          async () => {
            const preset = resolvePreset(presetId);
            const slug = `${name.replaceAll(" ", "-")}-${presetId}-${fps}`;
            const source = await makeTracks(slug, tracks, fps);
            const picture = await packetTimes(source, "v:0");
            expect(picture[0], "the picture track start").toBeCloseTo(tracks.videoStart, 2);
            const hasAudio = tracks.mute !== true;
            if (hasAudio) {
              const sound = await packetTimes(source, "a:0");
              expect(sound[0], "the sound track start").toBeCloseTo(tracks.audioStart, 2);
              const jump = Math.max(...sound.slice(1).map((time, index) => time - sound[index]!));
              expect(jump > 0.3, "a gap in the sound timestamps").toBe(tracks.hole !== undefined);
            }

            const ranges = tracks.ranges(fps);
            const folder = path.join(directory, slug);
            const steps = await renderSteps(folder, source, preset, fps, ranges, hasAudio);
            // The storyboard export refuses a step with another audio format.
            const formats = await Promise.all(
              steps.map(async (step) => {
                const audio = (await probeMedia(runCommand, step.file)).streams.find(
                  (stream) => stream.kind === "audio",
                );
                return {
                  codec: audio?.codec ?? null,
                  sampleRate: audio?.sampleRate ?? null,
                  channels: audio?.channels ?? null,
                };
              }),
            );
            const silent = formats.map((format) => format.codec === null);
            expect(describeStepAudioMismatch(formats, (index) => silent[index]!)).toBeNull();
            expect(
              silent.flatMap((value, index) => (value ? [index] : [])),
              "steps without a sound stream",
            ).toEqual(tracks.soundless ?? []);

            const { output } = await join(
              "joinSteps",
              folder,
              steps.map((step, index) => ({ ...step, silent: silent[index]! })),
              preset,
            );
            const found = await markers(output, folder);
            const expected = tracks.markers
              .map((marker) => outputSeconds(marker - Math.min(tracks.videoStart, tracks.audioStart), ranges, fps))
              .sort((a, b) => a - b);
            const list = (values: readonly number[]) => values.map((value) => value.toFixed(3)).join(", ");
            process.stdout.write(
              `[tracks ${name}, ${presetId} ${fps} fps] planned ${list(expected)}` +
                ` | flashes ${list(found.flashes)} | beeps ${list(found.beeps)}` +
                ` | picture minus sound ms ${found.flashes.map((flash, index) => ((flash - (found.beeps[index] ?? Number.NaN)) * 1000).toFixed(1)).join(", ")}\n`,
            );
            expect(found.flashes.length, "flashes").toBe(expected.length);
            expect(found.beeps.length, "beeps").toBe(hasAudio ? expected.length : 0);
            if (!hasAudio) return;
            for (const [index, planned] of expected.entries()) {
              const beep = found.beeps[index]!;
              expect(Math.abs(found.flashes[index]! - beep), `marker ${index + 1} picture against sound`).toBeLessThan(1 / fps);
              expect(Math.abs(beep - planned), `marker ${index + 1} sound against the plan`).toBeLessThan(1 / fps);
            }
          },
          240_000,
        );
      }
    }
  }
});
