/**
 * Sound packet times that jitter, and what the join makes of them.
 *
 * The join's sound call follows the packet times of a step file. A source with
 * no missing sample must get no cut and no fill inside a step: each one is a
 * click in speech. Two sources prove it: a take that real Chrome records with
 * its fake device, and a tone whose packet times jitter and drift.
 *
 * Cuts and fills are counted exactly: a ramp that numbers each sample replaces
 * the sound of a step before the filter. The join's call, which adds silence
 * only in holes, must change nothing. For comparison, the same ramp also goes
 * through a filter that follows each packet time above a limit.
 */
import { execFile, execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { chromium } from "playwright-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildStepAudioArgs, buildVideoRangeArgs, findSoundGaps, STEP_SOUND_CODEC } from "@verbal/compose";
import { readSoundFrames, resolvePreset } from "@verbal/media";
import { MIME_CANDIDATES } from "../lib/capture-recorder";
import { buildNormalizeArgs } from "./normalize-job";

const CHROME = process.env.E2E_CHROME ?? "/usr/bin/google-chrome";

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
const FPS = 30;
const RAMP = 30_000;
/** The limits of the comparison filter, in seconds. */
const LIMITS = [0.004, 0.01, 0.02] as const;

async function run(file: string, args: readonly string[]): Promise<string> {
  const { stdout } = await execute(file, [...args], {
    timeout: 120_000,
    killSignal: "SIGKILL",
    maxBuffer: 64 * 1024 * 1024,
  });
  return stdout;
}

type Range = readonly [number, number];

/** How far the sound packet times of a file are from a clock that counts its samples. */
async function clockOf(file: string): Promise<{ text: string; largestForward: number }> {
  const rows = (
    await run("ffprobe", [
      "-v",
      "error",
      "-select_streams",
      "a:0",
      "-show_entries",
      "frame=pts_time,nb_samples",
      "-of",
      "csv=p=0",
      file,
    ])
  )
    .split("\n")
    .map((line) => line.split(",").map(Number))
    .filter((row) => Number.isFinite(row[0]) && Number.isFinite(row[1]));
  let samples = 0;
  let largestForward = 0;
  let largestBack = 0;
  const apart = rows.map((row, index) => {
    const off = row[0]! - rows[0]![0]! - samples / RATE;
    samples += row[1]!;
    if (index > 0) {
      const jump = row[0]! - rows[index - 1]![0]! - rows[index - 1]![1]! / RATE;
      largestForward = Math.max(largestForward, jump);
      largestBack = Math.max(largestBack, -jump);
    }
    return Math.abs(off) * 1000;
  });
  const sorted = [...apart].sort((a, b) => a - b);
  const above = (ms: number) => apart.filter((value) => value > ms).length;
  const last = rows.at(-1)!;
  const drift = (last[0]! - rows[0]![0]! - (samples - last[1]!) / RATE) * 1000;
  return {
    largestForward,
    text:
      `${rows.length} packets, ${(samples / RATE).toFixed(1)} s | from the sample clock: largest ${sorted.at(-1)!.toFixed(2)} ms,` +
      ` 99th ${sorted[Math.ceil(sorted.length * 0.99) - 1]!.toFixed(2)} ms, above 1 / 4 / 10 ms: ${above(1)} / ${above(4)} / ${above(10)}` +
      ` | at the last packet ${drift.toFixed(2)} ms | largest jump between two packets ${(largestForward * 1000).toFixed(2)} ms later,` +
      ` ${(largestBack * 1000).toFixed(2)} ms earlier`,
  };
}

type Changes = { start: number; filled: number; cut: number; places: number };

/** The samples that were added to or taken from a ramp that numbers each sample. */
function changesIn(samples: Int16Array): Changes {
  let index = 0;
  while (index < samples.length && samples[index] === 0) index += 1;
  const changes: Changes = { start: index, filled: 0, cut: 0, places: 0 };
  let previous = 0;
  let expected = samples[index] ?? 1;
  while (index < samples.length) {
    const value = samples[index]!;
    if (value === 0) {
      let end = index;
      while (end < samples.length && samples[end] === 0) end += 1;
      // Zeros up to the end are the padding of the step, not a fill.
      if (end === samples.length) break;
      changes.filled += end - index;
      changes.places += 1;
      index = end;
      continue;
    }
    // The last sample of a step may repeat to make up a whole sample count.
    const repeated = value === previous && (samples[index + 1] ?? 0) === 0;
    if (value !== expected && !repeated) {
      changes.cut += (value - expected + RAMP) % RAMP;
      changes.places += 1;
    }
    previous = value;
    expected = (value % RAMP) + 1;
    index += 1;
  }
  return changes;
}

/**
 * Runs the join's sound call of one step on the ramp. With `limit`, the filter
 * that follows each packet time above that limit takes the place of the join's.
 */
async function changesOfStep(step: string, frames: number, limit?: number): Promise<Changes> {
  const target = `${step}.${limit ?? "join"}.wav`;
  const samples = (frames * RATE) / FPS;
  const gaps = findSoundGaps(await readSoundFrames(step));
  const args = buildStepAudioArgs(step, target, samples, samples, gaps);
  const filter = args.indexOf("-af") + 1;
  const ramp = `mod(n\\,${RAMP})/32768+1/32768`;
  expect(args[filter]).toMatch(/^asetpts=.*first_pts=0,/);
  const chain =
    limit === undefined
      ? args[filter]!
      : args[filter]!.replace(/^asetpts=.*first_pts=0/, `aresample=48000:async=1:min_hard_comp=${limit}:first_pts=0`);
  args[filter] = `aeval=${ramp}|${ramp}:c=same,${chain}`;
  await run("ffmpeg", args);
  const data = await readFile(target);
  const start = data.indexOf("data", 12, "latin1") + 8;
  const left = new Int16Array((data.length - start) >> 2);
  for (let index = 0; index < left.length; index += 1) left[index] = data.readInt16LE(start + index * 4);
  return changesIn(left);
}

/** Renders the ranges of a source with the export's step builder. */
async function renderStepFiles(source: string, folder: string, ranges: readonly Range[]): Promise<string[]> {
  await mkdir(folder, { recursive: true });
  const preset = resolvePreset("web-h264");
  const steps: string[] = [];
  for (const [index, [first, frames]] of ranges.entries()) {
    const file = path.join(folder, `step-${index}.mp4`);
    await run(
      "ffmpeg",
      buildVideoRangeArgs({
        input: source,
        startSeconds: first / FPS,
        durationSeconds: frames / FPS,
        outputPath: file,
        width: 160,
        height: 120,
        fps: FPS,
        ...preset.codecs,
        ...STEP_SOUND_CODEC,
        hasAudio: true,
      }),
    );
    steps.push(file);
  }
  return steps;
}

/** Renders the ranges and counts the changes of each filter. */
async function measureSteps(label: string, source: string, folder: string, ranges: readonly Range[]) {
  const steps = await renderStepFiles(source, folder, ranges);
  let joined: Changes[] = [];
  for (const limit of [...LIMITS, undefined]) {
    const found: Changes[] = [];
    for (const [index, step] of steps.entries()) found.push(await changesOfStep(step, ranges[index]![1], limit));
    if (limit === undefined) joined = found;
    const sum = (pick: (changes: Changes) => number) => found.reduce((total, one) => total + pick(one), 0);
    process.stdout.write(
      `[join ${label}] ${steps.length} steps, ${limit === undefined ? "holes only (the join)" : `each time above ${limit * 1000} ms`}:` +
        ` filled ${sum((one) => one.filled)} samples, cut ${sum((one) => one.cut)} samples, at ${sum((one) => one.places)} places` +
        ` | start of each step ${found.map((one) => one.start).join(", ")}\n`,
    );
  }
  return { joined, steps };
}

/** Decodes the first channel of a file's sound. */
async function leftChannel(file: string, target: string): Promise<Int16Array> {
  await run("ffmpeg", ["-y", "-i", file, "-map", "0:a", "-ac", "2", "-ar", String(RATE), "-f", "s16le", target]);
  const data = await readFile(target);
  const left = new Int16Array(data.length >> 2);
  for (let index = 0; index < left.length; index += 1) left[index] = data.readInt16LE(index * 4);
  return left;
}

/**
 * The samples of a step that do not continue the source from where the step
 * starts, up to the last codec frame of the step.
 */
function samplesOffTheSource(step: Int16Array, source: Int16Array, near: number): number {
  let from = -1;
  for (let shift = 0; shift <= 4800 && from < 0; shift += 1) {
    for (const at of [near + shift, near - shift]) {
      if (at < 0) continue;
      let same = true;
      for (let index = 2000; index < 2064 && same; index += 1) same = step[index] === source[at + index];
      if (same) {
        from = at;
        break;
      }
    }
  }
  if (from < 0) return step.length;
  // The padding at the end of a step is silence.
  let end = step.length;
  while (end > 0 && step[end - 1] === 0) end -= 1;
  end -= 1024;
  let off = 0;
  for (let index = 2000; index < end; index += 1) if (step[index] !== source[from + index]) off += 1;
  return off;
}

/** Records a take in real Chrome with the fake device and the app's recorder settings. */
async function recordTake(seconds: number): Promise<Buffer> {
  const server = createServer((_request, response) => response.end("<!doctype html><title>take</title>"));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const browser = await chromium.launch({
    executablePath: CHROME,
    headless: true,
    args: ["--no-sandbox", "--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream"],
  });
  try {
    const page = await browser.newPage();
    await page.goto(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`);
    const data = await page.evaluate(
      async ({ types, milliseconds }) => {
        const stream = await navigator.mediaDevices.getUserMedia({ video: true, audio: true });
        const mimeType = types.find((type) => MediaRecorder.isTypeSupported(type))!;
        const recorder = new MediaRecorder(stream, { mimeType });
        const chunks: Blob[] = [];
        recorder.ondataavailable = (event) => {
          if (event.data.size > 0) chunks.push(event.data);
        };
        const stopped = new Promise<void>((resolve) => (recorder.onstop = () => resolve()));
        recorder.start(1000);
        await new Promise((resolve) => setTimeout(resolve, milliseconds));
        recorder.stop();
        await stopped;
        const reader = new FileReader();
        return await new Promise<string>((resolve) => {
          reader.onload = () => resolve(String(reader.result));
          reader.readAsDataURL(new Blob(chunks, { type: mimeType }));
        });
      },
      { types: [...MIME_CANDIDATES], milliseconds: seconds * 1000 },
    );
    return Buffer.from(data.slice(data.indexOf("base64,") + 7), "base64");
  } finally {
    await browser.close();
    server.close();
  }
}

describe.skipIf(!ffmpegAvailable)("sound packet times that jitter", () => {
  let directory = "";

  beforeAll(async () => {
    directory = await mkdtemp(path.join(process.env.TMPDIR ?? os.tmpdir(), "verbal-clock-"));
  });

  afterAll(async () => {
    if (directory !== "") await rm(directory, { recursive: true, force: true });
  });

  /** 200 s of picture and noise, with no jitter and no hole. Made once. */
  async function makeTone(): Promise<string> {
    const whole = path.join(directory, "tone.nut");
    if (existsSync(whole)) return whole;
    await run("ffmpeg", [
      "-y",
      "-f",
      "lavfi",
      "-i",
      `testsrc2=s=160x120:r=${FPS}:d=200`,
      "-f",
      "lavfi",
      "-i",
      `anoisesrc=sample_rate=${RATE}:duration=200:amplitude=0.5:seed=7`,
      "-c:v",
      "mpeg4",
      "-c:a",
      "pcm_s16le",
      whole,
    ]);
    return whole;
  }

  /**
   * The tone with each packet time moved by up to 384 samples (8 ms) either way
   * and a clock that runs 100 ppm fast. `holes` adds the samples that are
   * missing before a packet. Without it, no sample is missing.
   */
  async function jitterTone(name: string, holes = ""): Promise<string> {
    const source = path.join(directory, `${name}.nut`);
    await run("ffmpeg", [
      "-y",
      "-i",
      await makeTone(),
      "-c",
      "copy",
      "-bsf:a",
      `setts=ts=TS+mod(N*(N*37+7919)+384\\,769)-384+floor(TS/10000)${holes}`,
      source,
    ]);
    return source;
  }

  it.skipIf(!existsSync(CHROME))(
    "gets no cut and no fill inside a step of a Chrome take",
    async () => {
      const raw = path.join(directory, "take.webm");
      const normalized = path.join(directory, "take.mp4");
      await writeFile(raw, await recordTake(26));
      await run("ffmpeg", buildNormalizeArgs(raw, normalized));
      process.stdout.write(`[clock chrome raw] ${(await clockOf(raw)).text}\n`);
      process.stdout.write(`[clock chrome normalized] ${(await clockOf(normalized)).text}\n`);

      const { joined } = await measureSteps("chrome take", normalized, path.join(directory, "chrome"), [
        [0, 90],
        [90, 150],
        [240, 45],
        [285, 200],
        [485, 61],
        [546, 150],
      ]);
      for (const changes of joined) {
        expect([changes.filled, changes.cut], "samples filled and cut inside a step").toEqual([0, 0]);
      }
    },
    300_000,
  );

  it(
    "gets no cut and no fill inside a step when the times jitter by 8 ms and drift",
    async () => {
      const whole = await makeTone();
      const source = await jitterTone("jitter");
      const clock = await clockOf(source);
      process.stdout.write(`[clock synthetic] ${clock.text}\n`);
      // One packet can seem later than the hole that the short-gap test fills
      // (9.5 ms), so no limit on one jump can tell the two apart.
      expect(clock.largestForward).toBeGreaterThan(0.0095);

      const ranges: Range[] = [
        [0, 90],
        [90, 150],
        [240, 30],
        [300, 4500],
        [4800, 600],
        [5400, 300],
      ];
      const { joined, steps } = await measureSteps("synthetic jitter", source, path.join(directory, "jitter"), ranges);
      for (const changes of joined) {
        expect([changes.filled, changes.cut], "samples filled and cut inside a step").toEqual([0, 0]);
      }
      // The step builder, before the join, keeps the sound in one piece too. Its
      // last frame can jump: it bounds the sound by frame times (tech debt).
      const tone = await leftChannel(whole, path.join(directory, "whole.raw"));
      const off: number[] = [];
      for (const [index, step] of steps.entries()) {
        const sound = await leftChannel(step, `${step}.raw`);
        off.push(samplesOffTheSource(sound, tone, (ranges[index]![0] * RATE) / FPS));
      }
      process.stdout.write(`[step builder synthetic jitter] samples off the source in each step ${off.join(", ")}\n`);
      expect(off, "samples off the source in each step").toEqual(ranges.map(() => 0));
    },
    300_000,
  );

  for (const [name, size] of [
    ["fills one hole of 100 ms", 4800],
    ["leaves one hole of 10 ms closed", 480],
  ] as const) {
    it(
      `${name} under the jitter, and changes nothing else`,
      async () => {
        const source = await jitterTone(`hole-${size}`, `+${size}*gte(N\\,4000)`);
        const folder = path.join(directory, `hole-${size}`);
        // One step, from 10 s to 160 s of the source. The hole is at packet 4000.
        const [step] = await renderStepFiles(source, folder, [[300, 4500]]);
        const gaps = findSoundGaps(await readSoundFrames(step!));
        const changes = await changesOfStep(step!, 4500);
        process.stdout.write(
          `[jitter with a hole of ${size} samples] found ${gaps.map((gap) => `${gap.samples} at ${gap.at}`).join(", ") || "none"}` +
            ` | filled ${changes.filled}, cut ${changes.cut}, at ${changes.places} places\n`,
        );
        if (size === 480) {
          expect(gaps).toEqual([]);
          expect([changes.filled, changes.cut]).toEqual([0, 0]);
          return;
        }
        const expected = 4000 * 1024 - 300 * (RATE / FPS);
        expect(gaps).toHaveLength(1);
        // The step file has its own packets, and its start moves with the jitter.
        expect(Math.abs(gaps[0]!.at - expected), "place of the hole").toBeLessThanOrEqual(1024 + 384);
        expect(Math.abs(gaps[0]!.samples - size), "size of the hole").toBeLessThanOrEqual(0.003 * RATE);
        expect([changes.filled, changes.cut, changes.places]).toEqual([gaps[0]!.samples, 0, 1]);
      },
      300_000,
    );
  }
});
