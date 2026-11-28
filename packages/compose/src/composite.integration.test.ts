import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { probeMedia, runCommand } from "@verbal/media";
import { buildCompositeArgs, type CompositeRequest } from "./composite";

function hasBinary(name: string): boolean {
  try {
    execFileSync(name, ["-version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

const ffmpegAvailable = hasBinary("ffmpeg") && hasBinary("ffprobe");

describe.skipIf(!ffmpegAvailable)("composite integration", () => {
  let directory = "";
  let slide = "";
  let speaker = "";
  let output = "";

  beforeAll(async () => {
    directory = await mkdtemp(path.join(tmpdir(), "verbal-composite-"));
    slide = path.join(directory, "slide.png");
    speaker = path.join(directory, "speaker.mp4");
    output = path.join(directory, "composite.mp4");

    await runCommand("ffmpeg", [
      "-y",
      "-f",
      "lavfi",
      "-i",
      "color=c=0x101014:s=320x180",
      "-frames:v",
      "1",
      slide,
    ]);

    await runCommand("ffmpeg", [
      "-y",
      "-f",
      "lavfi",
      "-i",
      "color=c=0x00FF00:s=320x180:d=1:r=10",
      "-f",
      "lavfi",
      "-i",
      "color=c=0x3366FF:s=80x120:d=1:r=10",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=440:duration=1",
      "-filter_complex",
      "[0:v][1:v]overlay=120:30[v]",
      "-map",
      "[v]",
      "-map",
      "2:a",
      "-c:v",
      "mpeg4",
      "-q:v",
      "5",
      "-c:a",
      "aac",
      "-shortest",
      speaker,
    ]);
  }, 60_000);

  afterAll(async () => {
    if (directory !== "") {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("composites a keyed speaker over a slide", async () => {
    const request: CompositeRequest = {
      outputPath: output,
      width: 320,
      height: 180,
      fps: 10,
      durationSeconds: 1,
      layout: "speaker-inset",
      slide: { input: slide, loop: true },
      speaker: { input: speaker },
      key: {},
      audio: { loudnessLufs: -16 },
    };

    await runCommand("ffmpeg", buildCompositeArgs(request));

    const info = await probeMedia(runCommand, output);

    expect(info.durationSeconds).not.toBeNull();
    expect(info.durationSeconds ?? 0).toBeCloseTo(1, 0);
    expect(info.streams.some((stream) => stream.kind === "video")).toBe(true);
    expect(info.streams.some((stream) => stream.kind === "audio")).toBe(true);
  }, 60_000);

  it("holds a short video asset for the whole slice", async () => {
    const shortAsset = path.join(directory, "short-asset.mp4");
    await runCommand("ffmpeg", [
      "-y",
      "-f",
      "lavfi",
      "-i",
      "color=c=0x3366FF:s=320x180:d=0.5:r=30",
      "-c:v",
      "mpeg4",
      "-q:v",
      "4",
      shortAsset,
    ]);
    const longSpeaker = path.join(directory, "speaker-25.mp4");
    await runCommand("ffmpeg", [
      "-y",
      "-f",
      "lavfi",
      "-i",
      "color=c=0x00FF00:s=320x180:d=2.5:r=30",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=440:duration=2.5",
      "-c:v",
      "mpeg4",
      "-q:v",
      "4",
      "-c:a",
      "aac",
      "-shortest",
      longSpeaker,
    ]);
    const result = path.join(directory, "short-asset-composite.mp4");

    await runCommand(
      "ffmpeg",
      buildCompositeArgs({
        outputPath: result,
        width: 320,
        height: 180,
        fps: 30,
        durationSeconds: 2.5,
        layout: "speaker-inset",
        slide: { input: shortAsset },
        speaker: { input: longSpeaker, hasAudio: true },
        key: {},
        audio: { loudnessLufs: -16 },
      }),
    );

    const frames = Number(
      (
        JSON.parse(
          (
            await runCommand("ffprobe", [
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
              result,
            ])
          ).stdout,
        ) as { streams?: { nb_read_frames?: string }[] }
      ).streams?.[0]?.nb_read_frames ?? Number.NaN,
    );
    expect(frames).toBe(75);

    const info = await probeMedia(runCommand, result);
    const audio = info.streams.find((stream) => stream.kind === "audio");
    expect(Math.abs((audio?.durationSeconds ?? 0) - 2.5)).toBeLessThan(1 / 30);
    expect(Math.abs((info.durationSeconds ?? 0) - 2.5)).toBeLessThan(1 / 30);
  }, 60_000);
});
