import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { probeMedia, runCommand } from "@verbal/media";
import { buildConcatArgs, buildConcatListContent } from "./assemble";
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
const RATE = 48_000;
const geometry = { width: 160, height: 120, fps: 30 };

/** Decodes the output's audio as mono 16-bit samples. */
async function decodeMono(directory: string, file: string): Promise<Int16Array> {
  const raw = path.join(directory, "decoded.raw");
  await runCommand("ffmpeg", ["-y", "-i", file, "-map", "0:a", "-ac", "1", "-ar", String(RATE), "-f", "s16le", raw]);
  const bytes = await readFile(raw);
  return new Int16Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 2);
}

/** The tone frequency of a window, from its zero crossings. */
function toneHz(samples: Int16Array, fromSeconds: number, toSeconds: number): number {
  const from = Math.round(fromSeconds * RATE);
  const to = Math.round(toSeconds * RATE);
  let crossings = 0;
  for (let index = from + 1; index < to; index += 1) {
    if ((samples[index - 1]! < 0) !== (samples[index]! < 0)) {
      crossings += 1;
    }
  }
  return crossings / 2 / (toSeconds - fromSeconds);
}

/** The largest absolute sample of a window. */
function peak(samples: Int16Array, fromSeconds: number, toSeconds: number): number {
  let largest = 0;
  for (let index = Math.round(fromSeconds * RATE); index < Math.round(toSeconds * RATE); index += 1) {
    largest = Math.max(largest, Math.abs(samples[index]!));
  }
  return largest;
}

describe.skipIf(!ffmpegAvailable)("step audio format", () => {
  let directory = "";
  let source = "";

  beforeAll(async () => {
    directory = await mkdtemp(path.join(tmpdir(), "verbal-step-audio-"));
    source = path.join(directory, "stereo-source.mp4");
    await runCommand("ffmpeg", [
      "-y",
      "-f",
      "lavfi",
      "-i",
      "testsrc=size=160x120:rate=30:duration=4",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=440:duration=4,aformat=channel_layouts=stereo",
      "-c:v",
      "libx264",
      "-c:a",
      "aac",
      "-shortest",
      source,
    ]);
  }, 60_000);

  afterAll(async () => {
    if (directory !== "") {
      await rm(directory, { recursive: true, force: true });
    }
  });

  // The YouTube recut broke here: stereo talk, a mono gap step, stereo talk,
  // joined by stream copy, played noise for the rest of the video.
  it("keeps a stereo source's sound intact across a silent step", async () => {
    const files = [0, 1, 2].map((index) => path.join(directory, `step-${index}.mp4`));
    await runCommand(
      "ffmpeg",
      buildVideoRangeArgs({ input: source, startSeconds: 0, durationSeconds: 1, outputPath: files[0]!, ...geometry }),
    );
    await runCommand("ffmpeg", buildSilenceArgs({ durationSeconds: 0.5, outputPath: files[1]!, ...geometry }));
    await runCommand(
      "ffmpeg",
      buildVideoRangeArgs({ input: source, startSeconds: 1, durationSeconds: 2, outputPath: files[2]!, ...geometry }),
    );

    // Every step carries one audio format, so the stream-copy join is valid.
    for (const file of files) {
      const audio = (await probeMedia(runCommand, file)).streams.find((stream) => stream.kind === "audio");
      expect(audio?.channels, file).toBe(2);
      expect(audio?.sampleRate, file).toBe(RATE);
    }

    const listPath = path.join(directory, "list.txt");
    const output = path.join(directory, "joined.mp4");
    await writeFile(listPath, buildConcatListContent(files));
    await runCommand("ffmpeg", buildConcatArgs(listPath, output));

    const samples = await decodeMono(directory, output);
    expect(toneHz(samples, 0.1, 0.9)).toBeGreaterThan(430);
    expect(toneHz(samples, 0.1, 0.9)).toBeLessThan(450);
    expect(peak(samples, 1.1, 1.4)).toBeLessThan(50);
    // The tone after the silent step is still the source's 440 Hz, not noise.
    expect(toneHz(samples, 1.7, 3.3)).toBeGreaterThan(430);
    expect(toneHz(samples, 1.7, 3.3)).toBeLessThan(450);
  }, 120_000);
});
