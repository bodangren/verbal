import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { probeMedia, runCommand } from "@verbal/media";
import { buildCompositeArgs, loudnessFilter, type CompositeRequest } from "./composite";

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

  it("keeps a silent mono voice encodable through loudnorm", async () => {
    // Digital silence, mono 44.1 kHz, as the fake speech provider writes it:
    // loudnorm alone turns this into NaN and the AAC encoder refuses it.
    const silent = path.join(directory, "silent.wav");
    const normalized = path.join(directory, "silent-normalized.m4a");
    await runCommand("ffmpeg", [
      "-y",
      "-f",
      "lavfi",
      "-i",
      "anullsrc=r=44100:cl=mono",
      "-t",
      "1.2",
      "-c:a",
      "pcm_s16le",
      silent,
    ]);
    await runCommand("ffmpeg", ["-y", "-i", silent, "-af", loudnessFilter(-16), "-c:a", "aac", normalized]);

    const info = await probeMedia(runCommand, normalized);
    const audio = info.streams.find((stream) => stream.kind === "audio");
    expect(audio?.sampleRate).toBe(48_000);
    expect(audio?.channels).toBe(2);
    expect(Math.abs((info.durationSeconds ?? 0) - 1.2)).toBeLessThan(0.1);
  }, 60_000);

  it("keeps a mono tone at the target loudness through the guard", async () => {
    const tone = path.join(directory, "tone.wav");
    const normalized = path.join(directory, "tone-normalized.m4a");
    await runCommand("ffmpeg", ["-y", "-f", "lavfi", "-i", "sine=frequency=440:duration=2", tone]);
    await runCommand("ffmpeg", ["-y", "-i", tone, "-af", loudnessFilter(-16), "-c:a", "aac", normalized]);
    const { stderr } = await runCommand("ffmpeg", ["-hide_banner", "-i", normalized, "-af", "ebur128", "-f", "null", "-"]);
    const match = /I:\s*(-?\d+(?:\.\d+)?)\s*LUFS(?![\s\S]*I:\s*-?\d)/.exec(stderr);
    expect(match).not.toBeNull();
    expect(Math.abs(Number(match?.[1]) + 16)).toBeLessThan(1);
  }, 60_000);
});
