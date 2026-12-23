/**
 * A step file without a sound stream: right, or a loss.
 *
 * The test runs the step export with real FFmpeg on a source whose sound
 * starts at 0.5 s. A cut before that time is rightly silent. A step that lost
 * its stream, although the source has sound packets in its cut, must give a
 * warning. It skips only when `ffmpeg` or `ffprobe` is absent.
 */
import { execFile, execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rename, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { JobRegistry, createMemoryJobStore } from "@verbal/core";
import { resolvePreset, type TimelineItem } from "@verbal/media";
import { runPlainGeneratedExport } from "./plain-generated-export";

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
const FPS = 30;

async function ffmpeg(args: readonly string[]): Promise<void> {
  await execute("ffmpeg", [...args], { timeout: 60_000, killSignal: "SIGKILL", maxBuffer: 64 * 1024 * 1024 });
}

describe.skipIf(!ffmpegAvailable)("a step file without a sound stream", () => {
  let directory = "";
  let source = "";
  // The same source, with both tracks 1 s later in the file.
  let shifted = "";

  beforeAll(async () => {
    directory = await mkdtemp(path.join(process.env.TMPDIR ?? os.tmpdir(), "verbal-step-sound-"));
    source = path.join(directory, "late.mkv");
    await ffmpeg([
      "-y",
      "-f",
      "lavfi",
      "-i",
      `testsrc2=s=160x120:r=${FPS}:d=4`,
      "-itsoffset",
      "0.5",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=440:sample_rate=48000:duration=3.5",
      "-c:v",
      "mpeg4",
      "-c:a",
      "pcm_s16le",
      source,
    ]);
    shifted = path.join(directory, "shifted.mkv");
    await ffmpeg(["-y", "-i", source, "-c", "copy", "-output_ts_offset", "1", shifted]);
  }, 120_000);

  afterAll(async () => {
    if (directory !== "") await rm(directory, { recursive: true, force: true });
  });

  /** Exports the ranges; the step at `lose` loses its sound stream, as by a builder fault. */
  async function warningsOf(
    name: string,
    ranges: readonly (readonly [number, number])[],
    lose: number | null,
    mediaPath: string = source,
  ): Promise<string[]> {
    const registry = await JobRegistry.open(createMemoryJobStore(), () => new Date());
    const job = await registry.create("export");
    const items: TimelineItem[] = ranges.map(([startSeconds, endSeconds]) => ({
      kind: "video",
      startSeconds,
      endSeconds,
    }));
    const projectRoot = path.join(directory, name);
    await mkdir(projectRoot);
    await runPlainGeneratedExport({
      projectRoot,
      mediaPath,
      outputPath: path.join(directory, `${name}.mp4`),
      presetId: "web-h264",
      sequenceId: "sequence",
      revision: 1,
      items,
      generated: {},
      hasAudio: true,
      geometry: { width: 160, height: 120, fps: FPS },
      codecs: resolvePreset("web-h264").codecs,
      sourceDurationSeconds: 4,
      registry,
      jobId: job.id,
      run: async (_file, args) => {
        await ffmpeg(args);
        const target = args.at(-1)!;
        if (lose !== null && target.endsWith(`step-00${lose}.mp4`)) {
          await ffmpeg(["-y", "-i", target, "-an", "-c", "copy", `${target}.mute.mp4`]);
          await rename(`${target}.mute.mp4`, target);
        }
      },
    });
    const finished = registry.get(job.id);
    expect(finished?.status, finished?.error ?? "").toBe("done");
    return (finished?.result as { warnings?: string[] }).warnings ?? [];
  }

  it(
    "warns when the step lost the sound that its cut holds",
    async () => {
      const warnings = await warningsOf(
        "lost",
        [
          [0, 0.2],
          [1, 2],
        ],
        1,
      );
      expect(warnings).toEqual([
        "Step 2 has no sound, but the source has sound there. Check that part of the export.",
      ]);
    },
    240_000,
  );

  // In file times, 0.6 to 1.0 s holds no sound; counted from the start, it does.
  it(
    "counts the cut from the start of a source that starts after zero",
    async () => {
      const warnings = await warningsOf(
        "shifted",
        [
          [0, 0.2],
          [0.6, 1],
        ],
        1,
        shifted,
      );
      expect(warnings).toEqual([
        "Step 2 has no sound, but the source has sound there. Check that part of the export.",
      ]);
    },
    240_000,
  );

  it(
    "gives no warning for a cut before the sound starts",
    async () => {
      const warnings = await warningsOf(
        "before",
        [
          [0, 0.2],
          [1, 2],
        ],
        null,
      );
      expect(warnings).toEqual([]);
    },
    240_000,
  );
});
