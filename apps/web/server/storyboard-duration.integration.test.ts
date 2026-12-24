/**
 * L1: the length of a real storyboard export with many short steps.
 *
 * This test runs the real export path (`startStoryboardExport`) with a real
 * job registry, real FFmpeg and real ffprobe. The source media is generated
 * locally with lavfi. It skips only when `ffmpeg` or `ffprobe` is absent.
 *
 * The fixture is hard for the length rule on purpose: 26 scenes of about half
 * a second, lengths that do not fall on whole frames at 29.97 fps, and source
 * audio whose step lengths do not fall on whole AAC or Opus frames. The mix is
 * talk ranges, rendered slides, one generated image and one inserted silence.
 */
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { JobRegistry, createMemoryJobStore, createProject, nodeFileSystem } from "@verbal/core";
import { ProjectDb } from "@verbal/core/project-db";
import { runCommand, ExportError } from "@verbal/media";
import type { SlideManifest, SlideRenderer } from "@verbal/compose";
import { STORYBOARD_SCHEMA_VERSION, type StoryboardDocument } from "@verbal/storyboard";
import { startStoryboardExport } from "./storyboard-api";
import { assertPlannedOutputDuration as assertPresentOutputDuration } from "./plain-generated-export";
import { registerProjectMedia } from "./project-sources";
import { sampleWords } from "./test-project";

/**
 * The corrected FR9 length rule, from the L1 measurements.
 *
 * The joined video must carry exactly the planned frame count: a missing step
 * removes its frames. Its duration must stay within 1/fps of the plan, read
 * from the video stream. WebM writes no video stream duration, so the
 * container duration is read there.
 *
 * The measured good exports are 428, 427, 428 and 427 frames, with video
 * durations of -0.7 ms and -5.0 ms from the plan, and WebM container
 * durations of +14.3 and +14.4 ms. A source with no audio stream meets the same
 * rule since `silent_audio_length_20261222`. Before that track, the join dropped
 * 2 frames at 30 fps, and the container was 681.5 ms over the plan at 29.97 fps.
 */
export function assertPlannedOutputDuration(
  observed: { containerSeconds: number | null; videoSeconds: number | null; frameCount: number | null },
  plannedFrames: number,
  fps: number,
): void {
  if (observed.frameCount !== plannedFrames) {
    throw new ExportError(
      "output-failed",
      `the rendered export has ${observed.frameCount ?? "no"} video frames, the plan has ${plannedFrames}`,
    );
  }
  const measuredSeconds = observed.videoSeconds ?? observed.containerSeconds;
  if (
    measuredSeconds === null ||
    !Number.isFinite(measuredSeconds) ||
    Math.abs(measuredSeconds - plannedFrames / fps) > 1 / fps
  ) {
    throw new ExportError(
      "output-failed",
      "the rendered export does not match the planned duration",
    );
  }
}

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

/** One difference in milliseconds and in output frames. */
function difference(observed: number | null, planned: number, fps: number): string {
  if (observed === null) return "n/a";
  const milliseconds = (observed - planned) * 1000;
  const frames = (observed - planned) * fps;
  return `${milliseconds >= 0 ? "+" : ""}${milliseconds.toFixed(1)} ms (${frames >= 0 ? "+" : ""}${frames.toFixed(2)} frames)`;
}

type Fixture = {
  root: string;
  sequenceId: string;
  revision: number;
  hasAudio: boolean;
};

type CaseSpec = { preset: "web-h264" | "webm-vp9"; fps: number; audio: boolean };

function caseLabel(spec: CaseSpec): string {
  return `${spec.preset} ${spec.fps} fps ${spec.audio ? "with" : "without"} source audio`;
}

describe.skipIf(!ffmpegAvailable)("the length of a real storyboard export (L1)", () => {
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
    return { root, sequenceId, revision, hasAudio };
  }

  beforeAll(async () => {
    directory = await mkdtemp(path.join(process.env.TMPDIR ?? os.tmpdir(), "verbal-l1-"));
    fixtures.push(await makeFixture(true));
    fixtures.push(await makeFixture(false));
  }, 240_000);

  afterAll(async () => {
    if (directory !== "") await rm(directory, { recursive: true, force: true });
  });

  type Measured = {
    label: string;
    fps: number;
    plannedSeconds: number;
    plannedFrames: number;
    steps: number;
    probed: Probed;
    outputPath: string;
    presentRule: "pass" | "refused";
  };

  const measured: Measured[] = [];

  /** Runs one real export and probes it. */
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
    let steps = 0;
    const response = await startStoryboardExport(
      {
        fs: nodeFileSystem,
        registry,
        renderer: pngRenderer,
        run: async (file, args) => {
          const listPath = args.find((argument) => argument.endsWith("concat.txt"));
          if (listPath !== undefined) {
            const list = await readFile(listPath, "utf8");
            steps = list.split("\n").filter((line) => line.trim() !== "").length;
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
    const probed = await probeOutput(outputPath);
    let presentRule: "pass" | "refused" = "pass";
    try {
      assertPresentOutputDuration(probed.container, plannedSeconds, spec.fps);
    } catch {
      presentRule = "refused";
    }
    const result: Measured = {
      label,
      fps: spec.fps,
      plannedSeconds,
      plannedFrames,
      steps,
      probed,
      outputPath,
      presentRule,
    };
    measured.push(result);
    process.stdout.write(
      `[${label}] steps=${steps} plan=${plannedFrames} frames/${plannedSeconds.toFixed(6)} s` +
        ` | container=${show(probed.container)} s` +
        ` | video=${show(probed.video)} s (${probed.frames ?? "n/a"} frames)` +
        ` | audio=${show(probed.audio)} s` +
        ` | diff container: ${difference(probed.container, plannedSeconds, spec.fps)}` +
        `, video: ${difference(probed.video, plannedSeconds, spec.fps)}` +
        `, audio: ${difference(probed.audio, plannedSeconds, spec.fps)}` +
        ` | present rule: ${presentRule}\n`,
    );
    return result;
  }

  for (const preset of ["web-h264", "webm-vp9"] as const) {
    for (const fps of [30, 29.97]) {
      for (const audio of [true, false]) {
        const spec: CaseSpec = { preset, fps, audio };
        it(
          `measures ${caseLabel(spec)}`,
          async () => {
            const result = await runCase(spec);
            assertPlannedOutputDuration(
              { containerSeconds: result.probed.container, videoSeconds: result.probed.video, frameCount: result.probed.frames },
              result.plannedFrames,
              spec.fps,
            );
          },
          240_000,
        );
      }
    }
  }

  it(
    "refuses an export that misses one short step",
    async () => {
      // The shortest step the storyboard format allows is one frame: 1/fps,
      // 33.33 ms at 30 fps and 33.37 ms at 29.97 fps. A rule that only allows
      // 1/fps of error cannot refuse it, so this case pins the exact frame.
      const good = measured.find((entry) => entry.label === caseLabel({ preset: "web-h264", fps: 30, audio: true }));
      if (good === undefined) throw new Error("the first case did not run");
      const shortFile = path.join(path.dirname(good.outputPath), "one-frame-short.mp4");
      await runCommand("ffmpeg", [
        "-y",
        "-i",
        good.outputPath,
        "-map",
        "0",
        "-c",
        "copy",
        "-frames:v",
        String(good.plannedFrames - 1),
        shortFile,
      ]);
      const short = await probeOutput(shortFile);
      let presentRule = "accepted";
      try {
        assertPresentOutputDuration(short.container, good.plannedSeconds, good.fps);
      } catch {
        presentRule = "refused";
      }
      // The shortest step that the storyboard format allows is one frame:
      // 1/fps, 33.33 ms at 30 fps and 33.37 ms at 29.97 fps. The corrected
      // rule must refuse a file that misses it.
      expect(() =>
        assertPlannedOutputDuration(
          { containerSeconds: short.container, videoSeconds: short.video, frameCount: short.frames },
          good.plannedFrames,
          good.fps,
        ),
      ).toThrow(/rendered export/);
      process.stdout.write(
        `[one frame short] the shortest step is one frame (${(1000 / good.fps).toFixed(2)} ms at ${good.fps} fps)` +
          ` | plan=${good.plannedFrames} frames | container=${show(short.container)} s` +
          ` | video=${show(short.video)} s (${short.frames ?? "n/a"} frames)` +
          ` | diff container: ${difference(short.container, good.plannedSeconds, good.fps)}` +
          `, video: ${difference(short.video, good.plannedSeconds, good.fps)}` +
          ` | present rule: ${presentRule}, corrected rule: refused\n`,
      );
    },
    240_000,
  );
});
