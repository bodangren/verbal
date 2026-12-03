import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { writeFile } from "node:fs/promises";
import { probeMedia, runCommand } from "@verbal/media";
import { buildConcatArgs, buildConcatListContent } from "./assemble";
import { buildGeneratedStepArgs } from "./slice-media";
import { buildSilenceArgs, buildVideoRangeArgs } from "./video-range";

function hasBinary(name: string): boolean {
  try {
    execFileSync(name, ["-version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

const ffmpegAvailable = hasBinary("ffmpeg") && hasBinary("ffprobe");
const WIDTH = 160;
const HEIGHT = 120;
const FPS = 10;

describe.skipIf(!ffmpegAvailable)("generated step integration", () => {
  let directory = "";
  let source = "";
  let matched = "";
  let frames = "";

  beforeAll(async () => {
    directory = await mkdtemp(path.join(tmpdir(), "verbal-generated-step-"));
    source = path.join(directory, "source.mp4");
    matched = path.join(directory, "matched.wav");
    frames = path.join(directory, "cover-%04d.png");

    await runCommand("ffmpeg", [
      "-y",
      "-f",
      "lavfi",
      "-i",
      `testsrc=size=${WIDTH}x${HEIGHT}:rate=${FPS}:duration=10`,
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=440:sample_rate=48000:duration=10",
      "-c:v",
      "libx264",
      "-c:a",
      "aac",
      "-shortest",
      source,
    ]);
    await runCommand("ffmpeg", [
      "-y",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=880:sample_rate=48000:duration=5",
      "-c:a",
      "pcm_s16le",
      matched,
    ]);
    await runCommand("ffmpeg", [
      "-y",
      "-f",
      "lavfi",
      "-i",
      `color=c=0x222222:s=${WIDTH}x${HEIGHT}:r=${FPS}:d=2`,
      "-frames:v",
      "20",
      frames,
    ]);
  });

  afterAll(async () => {
    if (directory !== "") {
      await rm(directory, { recursive: true, force: true });
    }
  });

  async function streams(output: string) {
    const info = await probeMedia(runCommand, output);
    return {
      video: info.streams.filter((stream) => stream.kind === "video"),
      audio: info.streams.filter((stream) => stream.kind === "audio"),
      durationSeconds: info.durationSeconds ?? 0,
    };
  }

  it("renders a keep-picture step with the matched audio and frozen source picture", async () => {
    const output = path.join(directory, "keep.mp4");
    await runCommand(
      "ffmpeg",
      buildGeneratedStepArgs({
        coverVideo: { kind: "source", input: source, startSeconds: 2 },
        audioInput: matched,
        inSeconds: 0.4,
        durationSeconds: 1.2,
        outputPath: output,
        width: WIDTH,
        height: HEIGHT,
        fps: FPS,
        sourceDurationSeconds: 10,
      }),
    );

    const rendered = await streams(output);
    expect(rendered.video).toHaveLength(1);
    expect(rendered.audio).toHaveLength(1);
    expect(Math.abs(rendered.durationSeconds - 1.2)).toBeLessThan(0.1);
  });

  it("freezes the last frame when the cover start is past the source end", async () => {
    const output = path.join(directory, "past-end.mp4");
    await runCommand(
      "ffmpeg",
      buildGeneratedStepArgs({
        coverVideo: { kind: "source", input: source, startSeconds: 10 },
        audioInput: matched,
        inSeconds: 0,
        durationSeconds: 0.3,
        outputPath: output,
        width: WIDTH,
        height: HEIGHT,
        fps: FPS,
        sourceDurationSeconds: 10,
      }),
    );

    const rendered = await streams(output);
    expect(rendered.video).toHaveLength(1);
    expect(Math.abs(rendered.durationSeconds - 0.3)).toBeLessThan(0.1);
  });

  it("renders a frames cover for a 0.3 s clip", async () => {
    const output = path.join(directory, "frames.mp4");
    await runCommand(
      "ffmpeg",
      buildGeneratedStepArgs({
        coverVideo: { kind: "frames", pattern: frames, frameRate: FPS },
        audioInput: matched,
        inSeconds: 0,
        durationSeconds: 0.3,
        outputPath: output,
        width: WIDTH,
        height: HEIGHT,
        fps: FPS,
      }),
    );

    const { stdout } = await runCommand("ffprobe", [
      "-v",
      "error",
      "-count_frames",
      "-select_streams",
      "v:0",
      "-show_entries",
      "stream=nb_read_frames",
      "-of",
      "json",
      output,
    ]);
    const parsed = JSON.parse(stdout) as { streams?: { nb_read_frames?: string }[] };
    expect(Number(parsed.streams?.[0]?.nb_read_frames ?? 0)).toBe(3);
  });

  it.each([
    ["stereo silence", "anullsrc=r=48000:cl=stereo:d=0.5"],
    ["mono silence", "anullsrc=r=48000:cl=mono:d=0.5"],
    ["a mono tone", "sine=f=440:r=48000:d=0.5"],
  ])("renders a loudness-normalised generated clip from %s", async (name, source) => {
    const slug = name.replace(/ /g, "-");
    const input = path.join(directory, `${slug}.wav`);
    const output = path.join(directory, `${slug}-generated.mp4`);
    await runCommand("ffmpeg", ["-y", "-f", "lavfi", "-i", source, "-c:a", "pcm_s16le", input]);
    await runCommand(
      "ffmpeg",
      buildGeneratedStepArgs({
        coverVideo: { kind: "frames", pattern: frames, frameRate: FPS },
        audioInput: input,
        inSeconds: 0,
        durationSeconds: 0.5,
        outputPath: output,
        width: 1280,
        height: 720,
        fps: 30,
        loudnessLufs: -16,
        videoArgs: ["-crf", "20", "-preset", "veryfast"],
      }),
    );

    const rendered = await streams(output);
    expect(rendered.video).toHaveLength(1);
    expect(rendered.audio).toHaveLength(1);
    expect(Math.abs(rendered.durationSeconds - 0.5)).toBeLessThan(0.1);
  });

  it("concatenates a source range, a keep-picture step and silence with one audio format", async () => {
    const range = path.join(directory, "join-range.mp4");
    await runCommand(
      "ffmpeg",
      buildVideoRangeArgs({
        input: source,
        startSeconds: 0,
        durationSeconds: 1,
        outputPath: range,
        width: WIDTH,
        height: HEIGHT,
        fps: FPS,
      }),
    );
    const generated = path.join(directory, "join-generated.mp4");
    await runCommand(
      "ffmpeg",
      buildGeneratedStepArgs({
        coverVideo: { kind: "source", input: source, startSeconds: 2 },
        audioInput: matched,
        inSeconds: 0,
        durationSeconds: 1.2,
        outputPath: generated,
        width: WIDTH,
        height: HEIGHT,
        fps: FPS,
        sourceDurationSeconds: 10,
      }),
    );
    const silence = path.join(directory, "join-silence.mp4");
    await runCommand(
      "ffmpeg",
      buildSilenceArgs({
        durationSeconds: 0.5,
        outputPath: silence,
        width: WIDTH,
        height: HEIGHT,
        fps: FPS,
      }),
    );

    for (const file of [range, generated, silence]) {
      const info = await probeMedia(runCommand, file);
      const audio = info.streams.filter((stream) => stream.kind === "audio");
      expect(audio).toHaveLength(1);
      expect(audio[0]?.sampleRate).toBe(48000);
      expect(audio[0]?.channels).toBe(2);
    }

    const list = path.join(directory, "join-concat.txt");
    await writeFile(list, buildConcatListContent([range, generated, silence]));
    const joined = path.join(directory, "join-joined.mp4");
    await runCommand("ffmpeg", buildConcatArgs(list, joined));

    const info = await probeMedia(runCommand, joined);
    expect(info.streams.filter((stream) => stream.kind === "video")).toHaveLength(1);
    expect(info.streams.filter((stream) => stream.kind === "audio")).toHaveLength(1);
    expect(Math.abs((info.durationSeconds ?? 0) - 2.7)).toBeLessThan(0.11);
  });
});
