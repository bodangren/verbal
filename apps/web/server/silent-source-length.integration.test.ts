/**
 * The length of a real export when the source has no audio stream.
 *
 * This test runs the real storyboard export (`startStoryboardExport`) and the
 * real plain export (`runPlainGeneratedExport`) with a real job registry, real
 * FFmpeg and real ffprobe. The source media is generated locally with lavfi.
 * It skips only when `ffmpeg` or `ffprobe` is absent.
 *
 * The test prints one line for each step file and one line for the joined
 * file, so the log of the job keeps the measured numbers.
 */
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { JobRegistry, createMemoryJobStore, createProject, nodeFileSystem } from "@verbal/core";
import { ProjectDb } from "@verbal/core/project-db";
import { runCommand } from "@verbal/media";
import type { TimelineItem } from "@verbal/media";
import type { SlideManifest, SlideRenderer } from "@verbal/compose";
import { STORYBOARD_SCHEMA_VERSION, type StoryboardDocument } from "@verbal/storyboard";
import { runPlainGeneratedExport } from "./plain-generated-export";
import { startStoryboardExport } from "./storyboard-api";
import { registerProjectMedia } from "./project-sources";
import { sampleWords } from "./test-project";

function hasBinary(name: string): boolean {
  try {
    execFileSync(name, ["-version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

const ffmpegAvailable = hasBinary("ffmpeg") && hasBinary("ffprobe");

/** Small frames keep each case fast; the geometry is even and in range. */
const WIDTH = 160;
const HEIGHT = 120;
/** The source is 30 fps; the export runs at 30 and at 29.97 fps. */
const SOURCE_FPS = 30;
const SOURCE_SECONDS = 14;
/** 26 words, 0.5 s apart, 0.4 s each: the scenes are about half a second. */
const WORD_TEXTS = Array.from({ length: 26 }, (_value, index) => `word ${index}`);
const WORDS = sampleWords(WORD_TEXTS, 0);
/** The inserted silence sits inside the slice of word 23. */
const GAP_AT_SECONDS = 11.75;
const GAP_SECONDS = 0.25;
const ASSET_ID = "d".repeat(64);
const PATTERN = "frame-%04d.png";
const SAMPLE_RATE = 48_000;
/** One AAC frame: the most the step audio may be shorter than its picture. */
const AAC_FRAME_SAMPLES = 1024;

const now = () => new Date("2026-12-22T00:00:00.000Z");

/** Writes real opaque PNG frames of the planned count, so no Remotion is needed. */
const pngRenderer: SlideRenderer = {
  async render(request, options): Promise<SlideManifest> {
    await mkdir(options.outputDirectory, { recursive: true });
    const frames = Math.max(1, Math.round(request.durationSeconds * request.fps));
    await runCommand("ffmpeg", [
      "-y",
      "-f",
      "lavfi",
      "-i",
      `color=c=0x222222:s=${request.width}x${request.height}:r=${request.fps}:d=${request.durationSeconds}`,
      "-frames:v",
      String(frames),
      "-start_number",
      "0",
      path.join(options.outputDirectory, PATTERN),
    ]);
    return {
      frames,
      fps: request.fps,
      width: request.width,
      height: request.height,
      hasAlpha: true,
      pattern: PATTERN,
    };
  },
};

type Probed = {
  container: number | null;
  video: number | null;
  audio: number | null;
  frames: number | null;
};

function toSeconds(value: string | undefined): number | null {
  const parsed = Number(value);
  return value === undefined || !Number.isFinite(parsed) ? null : parsed;
}

/** Decoded video frames. `-count_frames` is exact for MP4 and WebM. */
async function decodedFrames(file: string): Promise<number | null> {
  const { stdout } = await runCommand("ffprobe", [
    "-v",
    "error",
    "-count_frames",
    "-select_streams",
    "v:0",
    "-show_entries",
    "stream=nb_read_frames",
    "-print_format",
    "json",
    "-i",
    file,
  ]);
  const parsed = JSON.parse(stdout) as { streams?: { nb_read_frames?: string }[] };
  const frames = toSeconds(parsed.streams?.[0]?.nb_read_frames);
  return frames === null ? null : Math.round(frames);
}

/** Reads the container, video and audio durations and the video frame count. */
async function probeOutput(file: string): Promise<Probed> {
  const { stdout } = await runCommand("ffprobe", [
    "-v",
    "error",
    "-print_format",
    "json",
    "-show_entries",
    "format=duration:stream=codec_type,duration",
    "-i",
    file,
  ]);
  const parsed = JSON.parse(stdout) as {
    format?: { duration?: string };
    streams?: { codec_type?: string; duration?: string }[];
  };
  const video = parsed.streams?.find((stream) => stream.codec_type === "video");
  const audio = parsed.streams?.find((stream) => stream.codec_type === "audio");
  return {
    container: toSeconds(parsed.format?.duration),
    video: toSeconds(video?.duration),
    audio: toSeconds(audio?.duration),
    frames: await decodedFrames(file),
  };
}

function show(value: number | null): string {
  return value === null ? "n/a" : value.toFixed(6);
}

function sumOf(values: readonly (number | null)[]): number {
  return values.reduce<number>((total, value) => total + (value ?? 0), 0);
}

/** One difference in milliseconds and in frames. */
function difference(observed: number | null, planned: number, fps: number): string {
  if (observed === null) return "n/a";
  const milliseconds = (observed - planned) * 1000;
  const frames = (observed - planned) * fps;
  return `${milliseconds >= 0 ? "+" : ""}${milliseconds.toFixed(1)} ms (${frames >= 0 ? "+" : ""}${frames.toFixed(2)} frames)`;
}

/** The builder a step argv comes from, read from its own arguments. */
function builderOf(args: readonly string[]): string {
  const joined = args.join(" ");
  if (joined.includes("-f concat")) return "buildConcatArgs";
  if (joined.includes("color=c=black") && joined.includes("-shortest")) return "buildSilenceArgs";
  if (joined.includes("-filter_complex")) {
    if (joined.includes("concat=n=")) return "buildSliceMediaArgs";
    if (joined.includes("atrim=start=")) return "buildGeneratedStepArgs";
    return "buildCompositeArgs";
  }
  if (joined.includes("anullsrc")) return "buildVideoRangeArgs (no source audio)";
  return "buildVideoRangeArgs";
}

type StepRow = {
  index: number;
  builder: string;
  plannedFrames: number;
  plannedSeconds: number;
  probed: Probed;
};

type Measured = {
  label: string;
  fps: number;
  plannedFrames: number;
  plannedSeconds: number;
  builders: string[];
  steps: StepRow[];
  joined: Probed;
  /** Decoded samples of the joined sound at 48 kHz. */
  joinedSamples: number;
};

/** One Opus frame at 48 kHz. */
const OPUS_FRAME_SAMPLES = 960;
/** The steps of the storyboard fixture. */
const STEP_COUNT = 28;

/** The decoded length of the sound, which a container header can hide. */
async function decodedSamples(file: string): Promise<number> {
  const target = `${file}.decoded.raw`;
  await runCommand("ffmpeg", [
    "-y",
    "-i",
    file,
    "-map",
    "0:a",
    "-ac",
    "1",
    "-ar",
    String(SAMPLE_RATE),
    "-f",
    "s16le",
    target,
  ]);
  const { size } = await stat(target);
  await rm(target, { force: true });
  return size / 2;
}

/** The joined sound is as long as the plan, within one codec frame. */
function assertSoundLength(samples: number, plannedFrames: number, fps: number, frame: number): void {
  const planned = Math.round((plannedFrames / fps) * SAMPLE_RATE);
  expect(Math.abs(samples - planned), "joined sound samples from the plan").toBeLessThanOrEqual(frame);
}

/** One export case: a preset, a rate, and a source with or without audio. */
type CaseSpec = { preset: "web-h264" | "webm-vp9"; fps: number; audio: boolean };

function caseLabel(spec: CaseSpec): string {
  return `${spec.preset} ${spec.fps} fps ${spec.audio ? "with" : "without"} source audio`;
}

type Fixture = {
  root: string;
  sourcePath: string;
  sequenceId: string;
  revision: number;
  hasAudio: boolean;
};

/**
 * The step rule (spec D1): exactly the planned frames, audio not longer than
 * the picture, and audio not shorter by more than one AAC frame.
 */
function assertStepLength(probed: Probed, plannedFrames: number, fps: number): void {
  const plannedSeconds = plannedFrames / fps;
  expect(probed.frames, "step frames").toBe(plannedFrames);
  expect(probed.audio, "step audio").not.toBeNull();
  const audio = probed.audio ?? 0;
  expect(audio, "step audio is not longer than its picture").toBeLessThanOrEqual(
    plannedSeconds + 1e-6,
  );
  expect(audio, "step audio is not short by more than one AAC frame").toBeGreaterThanOrEqual(
    plannedSeconds - AAC_FRAME_SAMPLES / SAMPLE_RATE - 1e-6,
  );
}

/**
 * The length rule of this card: the planned frame count, and a duration
 * within one frame of the plan. WebM writes no video duration, so the
 * container duration is read there.
 */
function assertLengthRule(probed: Probed, plannedFrames: number, fps: number): void {
  expect(probed.frames, "export frames").toBe(plannedFrames);
  const measured = probed.video ?? probed.container;
  expect(measured, "export seconds").not.toBeNull();
  expect(Math.abs((measured ?? 0) - plannedFrames / fps), "seconds from the plan").toBeLessThanOrEqual(
    1 / fps + 1e-6,
  );
}

describe.skipIf(!ffmpegAvailable)("a silent source exports at its planned length", () => {
  let directory = "";
  const fixtures: Fixture[] = [];

  /** Creates one project on a real source with the hard storyboard. */
  async function makeFixture(hasAudio: boolean): Promise<Fixture> {
    const source = path.join(directory, hasAudio ? "source-audio.mp4" : "source-silent.mp4");
    const video = `testsrc2=s=${WIDTH}x${HEIGHT}:r=${SOURCE_FPS}:d=${SOURCE_SECONDS}`;
    const args = hasAudio
      ? [
          "-y",
          "-f",
          "lavfi",
          "-i",
          video,
          "-f",
          "lavfi",
          "-i",
          `sine=frequency=440:sample_rate=48000:duration=${SOURCE_SECONDS}`,
          "-c:v",
          "mpeg4",
          "-q:v",
          "3",
          "-c:a",
          "aac",
          "-shortest",
          source,
        ]
      : ["-y", "-f", "lavfi", "-i", video, "-c:v", "mpeg4", "-q:v", "3", source];
    await runCommand("ffmpeg", args);

    const root = path.join(directory, hasAudio ? "project-audio" : "project-silent");
    await createProject(nodeFileSystem, root, {
      name: hasAudio ? "Length audio" : "Length silent",
    });
    const registered = await registerProjectMedia(root, source, { mode: "copy" });

    // The generated-image scene reads this file through the contained path.
    const assetPath = path.join(root, "assets", "generated", ASSET_ID);
    await mkdir(path.dirname(assetPath), { recursive: true });
    await runCommand("ffmpeg", [
      "-y",
      "-f",
      "lavfi",
      "-i",
      `color=c=red:s=${WIDTH}x${HEIGHT}`,
      "-frames:v",
      "1",
      "-f",
      "image2",
      "-c:v",
      "png",
      assetPath,
    ]);

    const db = ProjectDb.open(root);
    let sequenceId = "";
    let revision = 0;
    try {
      db.addTranscriptVersion(registered.source.id, {
        engine: "test",
        language: "en",
        words: WORDS,
      });
      const view = db.view();
      if (view.sequenceId === null) throw new Error("the project has no sequence");
      sequenceId = view.sequenceId;
      const clip = view.items.find((item) => item.kind === "clip");
      if (clip === undefined || clip.kind !== "clip") throw new Error("no clip for the gap");
      const outcome = db.applyOperation(
        {
          opId: randomUUID(),
          sequenceId,
          expectedRevision: view.revision,
          op: {
            kind: "insertGap",
            at: { itemId: clip.id, atSeconds: GAP_AT_SECONDS },
            seconds: GAP_SECONDS,
          },
        },
        "test gap",
      );
      if (outcome.status !== 200) throw new Error(`gap refused with ${outcome.status}`);
      revision = outcome.view.revision;
    } finally {
      db.close();
    }

    const anchor = (wordId: string) => ({
      kind: "words" as const,
      sourceId: "",
      transcriptVersion: 0,
      startWordId: wordId,
      endWordId: wordId,
    });
    const scenes = WORDS.map((word, index) => {
      if (index === 20 || index === 21) {
        return {
          id: `s${index}`,
          anchor: anchor(word.id),
          visual: "slide" as const,
          layer: "full-frame" as const,
          template: "title",
          props: { title: `Slide ${index}` },
        };
      }
      if (index === 22) {
        return {
          id: `s${index}`,
          anchor: anchor(word.id),
          visual: "generated-image" as const,
          layer: "speaker-inset" as const,
          assetId: ASSET_ID,
        };
      }
      return {
        id: `s${index}`,
        anchor: anchor(word.id),
        visual: "talk" as const,
        layer: "full-frame" as const,
      };
    });
    const document: StoryboardDocument = {
      schemaVersion: STORYBOARD_SCHEMA_VERSION,
      scenes,
    };
    await writeFile(path.join(root, "storyboard.json"), JSON.stringify(document));
    return { root, sourcePath: source, sequenceId, revision, hasAudio };
  }

  beforeAll(async () => {
    directory = await mkdtemp(path.join(process.env.TMPDIR ?? os.tmpdir(), "verbal-silent-"));
    fixtures.push(await makeFixture(true));
    fixtures.push(await makeFixture(false));
  }, 240_000);

  afterAll(async () => {
    if (directory !== "") await rm(directory, { recursive: true, force: true });
  });

  /** Runs one real storyboard export, probes every step file and the join. */
  async function runCase(spec: CaseSpec): Promise<Measured> {
    const fixture = fixtures.find((candidate) => candidate.hasAudio === spec.audio);
    if (fixture === undefined) throw new Error("the fixture was not built");
    const label = caseLabel(spec);
    const registry = await JobRegistry.open(createMemoryJobStore(), now);
    const extension = spec.preset === "webm-vp9" ? "webm" : "mp4";
    const outputPath = path.join(
      fixture.root,
      "exports",
      `${spec.preset}-${spec.fps}-${spec.audio ? "audio" : "silent"}.${extension}`,
    );
    let plannedSeconds = Number.NaN;
    const plans = new Map<string, { frames: number; seconds: number; builder: string }>();
    const builders = new Set<string>();
    const steps: StepRow[] = [];

    const response = await startStoryboardExport(
      {
        fs: nodeFileSystem,
        registry,
        renderer: pngRenderer,
        run: async (file, args) => {
          const builder = builderOf(args);
          builders.add(builder);
          const output = args.at(-1);
          const framesAt = args.indexOf("-frames:v");
          if (output !== undefined && framesAt >= 0) {
            const frames = Number(args[framesAt + 1]);
            plans.set(output, { frames, seconds: frames / spec.fps, builder });
          }
          const listPath = args.find((argument) => argument.endsWith("concat.txt"));
          if (listPath !== undefined) {
            const list = await readFile(listPath, "utf8");
            const listed = list
              .split("\n")
              .map((line) => /^file '(.*)'$/.exec(line.trim())?.[1])
              .filter((entry): entry is string => entry !== undefined);
            for (const [index, entry] of listed.entries()) {
              const plan = plans.get(entry);
              if (plan === undefined) throw new Error(`the plan of ${entry} was not recorded`);
              steps.push({
                index: index + 1,
                builder: plan.builder,
                plannedFrames: plan.frames,
                plannedSeconds: plan.seconds,
                probed: await probeOutput(entry),
              });
            }
          }
          await runCommand(file, args);
        },
        now,
        rendererReady: () => true,
      },
      {
        root: fixture.root,
        outputPath,
        preset: spec.preset,
        brand: {
          title: { text: "T" },
          outro: { text: "" },
          contact: { name: "" },
          lowerThird: { name: "" },
          loudnessLufs: -16,
        },
        includeBrand: false,
        sequenceId: fixture.sequenceId,
        revision: fixture.revision,
        geometry: { fps: spec.fps, width: WIDTH, height: HEIGHT },
      },
      {
        onPlanned: (seconds) => {
          plannedSeconds = seconds;
        },
      },
    );
    expect(response.status).toBe(202);
    const jobId = (response.body as { id: string }).id;
    const finished = await vi.waitFor(
      () => {
        const job = registry.get(jobId);
        if (job?.status === "done" || job?.status === "failed" || job?.status === "cancelled") {
          return job;
        }
        throw new Error("export not done yet");
      },
      { timeout: 220_000, interval: 100 },
    );
    if (finished.status !== "done") {
      throw new Error(`export failed: ${finished.error ?? finished.status}`);
    }

    const plannedFrames = Math.round(plannedSeconds * spec.fps);
    for (const step of steps) {
      process.stdout.write(
        `[${label}] step ${String(step.index).padStart(3, "0")} ${step.builder}` +
          ` plan ${step.plannedFrames} frames / ${step.plannedSeconds.toFixed(6)} s` +
          ` | frames ${step.probed.frames ?? "n/a"}` +
          ` | video ${show(step.probed.video)} s | audio ${show(step.probed.audio)} s` +
          ` | container ${show(step.probed.container)} s` +
          ` | audio minus plan ${difference(step.probed.audio, step.plannedSeconds, spec.fps)}\n`,
      );
    }
    const joined = await probeOutput(outputPath);
    process.stdout.write(
      `[${label}] joined plan ${plannedFrames} frames / ${plannedSeconds.toFixed(6)} s` +
        ` | frames ${joined.frames ?? "n/a"}` +
        ` | video ${show(joined.video)} s | audio ${show(joined.audio)} s` +
        ` | container ${show(joined.container)} s` +
        ` | step sums: frames ${sumOf(steps.map((step) => step.probed.frames))}` +
        `, video ${sumOf(steps.map((step) => step.probed.video)).toFixed(6)} s` +
        `, audio ${sumOf(steps.map((step) => step.probed.audio)).toFixed(6)} s` +
        ` | builders ${[...builders].sort().join(", ")}\n`,
    );
    return {
      label,
      fps: spec.fps,
      plannedFrames,
      plannedSeconds,
      builders: [...builders].sort(),
      steps,
      joined,
      joinedSamples: await decodedSamples(outputPath),
    };
  }

  for (const preset of ["web-h264", "webm-vp9"] as const) {
    for (const fps of [30, 29.97]) {
      for (const audio of [true, false]) {
        const spec: CaseSpec = { preset, fps, audio };
        it(
          `exports ${caseLabel(spec)} at the planned length`,
          async () => {
            const result = await runCase(spec);
            // Without all its rows, the step rule below would pass on nothing.
            expect(result.steps, "probed step files").toHaveLength(STEP_COUNT);
            assertSoundLength(
              result.joinedSamples,
              result.plannedFrames,
              spec.fps,
              spec.preset === "webm-vp9" ? OPUS_FRAME_SAMPLES : AAC_FRAME_SAMPLES,
            );
            if (!spec.audio) {
              for (const step of result.steps) {
                assertStepLength(step.probed, step.plannedFrames, spec.fps);
              }
            }
            assertLengthRule(result.joined, result.plannedFrames, spec.fps);
          },
          240_000,
        );
      }
    }
  }

  /** Runs one real plain export on the silent source and probes the join. */
  async function runPlainCase(fps: number): Promise<{ plannedFrames: number; joined: Probed | null }> {
    const fixture = fixtures.find((candidate) => !candidate.hasAudio);
    if (fixture === undefined) throw new Error("the silent fixture was not built");
    const registry = await JobRegistry.open(createMemoryJobStore(), now);
    const job = await registry.create("export");
    const outputPath = path.join(fixture.root, "exports", `plain-silent-${fps}.mp4`);
    let plannedSeconds = Number.NaN;
    const joinedRows: Probed[] = [];
    const items: TimelineItem[] = [
      { kind: "video", startSeconds: 0, endSeconds: 1 },
      { kind: "video", startSeconds: 1, endSeconds: 2.5 },
      { kind: "video", startSeconds: 2.5, endSeconds: 4 },
      { kind: "video", startSeconds: 4, endSeconds: 5.5 },
      { kind: "video", startSeconds: 5.5, endSeconds: 7 },
      { kind: "video", startSeconds: 7, endSeconds: 8.5 },
    ];
    await runPlainGeneratedExport({
      projectRoot: fixture.root,
      mediaPath: fixture.sourcePath,
      outputPath,
      presetId: "web-h264",
      sequenceId: fixture.sequenceId,
      revision: fixture.revision,
      items,
      generated: {},
      hasAudio: false,
      geometry: { width: WIDTH, height: HEIGHT, fps },
      codecs: {
        videoCodec: "libx264",
        audioCodec: "aac",
        videoArgs: ["-crf", "20", "-preset", "veryfast", "-pix_fmt", "yuv420p"],
      },
      sourceDurationSeconds: SOURCE_SECONDS,
      registry,
      jobId: job.id,
      run: async (file, args) => {
        await runCommand(file, args);
        if (args.includes("concat")) {
          const partial = args.at(-1);
          if (partial !== undefined) joinedRows.push(await probeOutput(partial));
        }
      },
      onPlanned: (seconds) => {
        plannedSeconds = seconds;
      },
      probeOutput: async (file) => {
            const read = await probeOutput(file);
            return { durationSeconds: read.container, frameCount: read.frames ?? 0 };
          },
    });
    const plannedFrames = Math.round(plannedSeconds * fps);
    const joined = joinedRows[0] ?? null;
    process.stdout.write(
      `[plain export ${fps} fps without source audio] joined plan ${plannedFrames} frames / ${plannedSeconds.toFixed(6)} s` +
        ` | frames ${joined?.frames ?? "n/a"}` +
        ` | video ${show(joined?.video ?? null)} s | audio ${show(joined?.audio ?? null)} s` +
        ` | container ${show(joined?.container ?? null)} s` +
        ` | job ${registry.get(job.id)?.status}\n`,
    );
    return { plannedFrames, joined };
  }

  for (const fps of [30, 29.97]) {
    it(
      `exports a plain silent source at ${fps} fps at the planned length`,
      async () => {
        const result = await runPlainCase(fps);
        expect(result.joined, "the joined file").not.toBeNull();
        assertLengthRule(
          result.joined ?? { container: null, video: null, audio: null, frames: null },
          result.plannedFrames,
          fps,
        );
      },
      240_000,
    );
  }
});

describe("the length rule of this card", () => {
  const good: Probed = { container: 4.02, video: 4.01, audio: 4.02, frames: 120 };

  it("accepts a row at the plan and refuses a row that misses one frame", () => {
    expect(() => assertLengthRule(good, 120, 30)).not.toThrow();
    expect(() => assertLengthRule(good, 121, 30)).toThrow();
    expect(() => assertLengthRule({ ...good, video: 4.1 }, 120, 30)).toThrow();
  });

  it("refuses 120 frames that carry half a second of sound", () => {
    expect(() => assertSoundLength(192_000, 120, 30, AAC_FRAME_SAMPLES)).not.toThrow();
    expect(() => assertSoundLength(24_000, 120, 30, AAC_FRAME_SAMPLES)).toThrow();
  });
});
