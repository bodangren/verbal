import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { JobRegistry, createMemoryJobStore } from "@verbal/core";
import { runCommand } from "@verbal/media";
import exportHandler from "../pages/api/storyboard/export";
import { setJobRegistry } from "./registry";
import { makeTestProject, sampleWords, type TestProject } from "./test-project";

/**
 * The export that a daily video needs: a narration track, two slide templates
 * with word cues, a title card and an outro card, H.264 and AAC. The request
 * goes over HTTP to the export route, and Remotion renders the slides.
 */

const FPS = 30;
const WIDTH = 640;
const HEIGHT = 360;
const NARRATION_SECONDS = 4;
/** `planAssembly` gives each brand card 3 seconds. */
const CARD_SECONDS = 3;
const TOTAL_SECONDS = CARD_SECONDS + NARRATION_SECONDS + CARD_SECONDS;

function hasBinary(name: string): boolean {
  try {
    execFileSync(name, ["-version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

const enabled = process.env.VERBAL_REMOTION_TEST === "1";
const runnable =
  enabled && existsSync(path.resolve("tools/remotion/render.mjs")) && hasBinary("ffmpeg") && hasBinary("ffprobe");

type Probe = {
  streams: {
    codec_type: string;
    codec_name: string;
    width?: number;
    height?: number;
    r_frame_rate?: string;
    nb_read_frames?: string;
    sample_rate?: string;
    channels?: number;
  }[];
  format: { duration: string };
};

async function probe(file: string): Promise<Probe> {
  const { stdout } = await runCommand("ffprobe", [
    "-v",
    "error",
    "-count_frames",
    "-show_entries",
    "stream=codec_type,codec_name,width,height,r_frame_rate,nb_read_frames,sample_rate,channels:format=duration",
    "-of",
    "json",
    file,
  ]);
  return JSON.parse(stdout) as Probe;
}

/** The difference between the darkest and the brightest pixel of one frame. */
async function lumaRange(file: string, seconds: number, directory: string): Promise<number> {
  const target = path.join(directory, `frame-${seconds.toFixed(2)}.gray`);
  await runCommand("ffmpeg", [
    "-v",
    "error",
    "-y",
    "-i",
    file,
    "-ss",
    seconds.toFixed(3),
    "-frames:v",
    "1",
    "-pix_fmt",
    "gray",
    "-f",
    "rawvideo",
    target,
  ]);
  const bytes = await readFile(target);
  expect(bytes.length).toBe(WIDTH * HEIGHT);
  let low = 255;
  let high = 0;
  for (const value of bytes) {
    low = Math.min(low, value);
    high = Math.max(high, value);
  }
  return high - low;
}

/** The mean volume of one time range, in dB. */
async function meanVolume(file: string, from: number, seconds: number): Promise<number> {
  const { stderr } = await runCommand("ffmpeg", [
    "-hide_banner",
    "-nostats",
    "-ss",
    from.toFixed(3),
    "-t",
    seconds.toFixed(3),
    "-i",
    file,
    "-vn",
    "-af",
    "volumedetect",
    "-f",
    "null",
    "-",
  ]);
  const found = /mean_volume: (-?[\d.]+|-inf) dB/.exec(stderr)?.[1];
  expect(found).toBeDefined();
  return found === "-inf" ? Number.NEGATIVE_INFINITY : Number(found);
}

describe.skipIf(!runnable)("daily video export over HTTP with the real slide renderer", () => {
  let directory = "";
  let project: TestProject;
  let registry: JobRegistry;
  let server: Server;

  beforeAll(async () => {
    directory = await mkdtemp(path.join(process.env.TMPDIR ?? tmpdir(), "verbal-daily-"));
    const narration = path.join(directory, "narration.mp4");
    // A plain picture with a mono tone as the narration track.
    await runCommand("ffmpeg", [
      "-v",
      "error",
      "-y",
      "-f",
      "lavfi",
      "-i",
      `color=c=0x101018:s=${WIDTH}x${HEIGHT}:r=${FPS}:d=${NARRATION_SECONDS}`,
      "-f",
      "lavfi",
      "-i",
      `sine=frequency=330:sample_rate=32000:duration=${NARRATION_SECONDS}`,
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuv420p",
      "-c:a",
      "aac",
      "-shortest",
      narration,
    ]);
    project = makeTestProject({
      parent: directory,
      name: "Daily export",
      media: { fileName: "narration.mp4", bytes: await readFile(narration), durationSeconds: NARRATION_SECONDS },
      words: sampleWords(["one", "two", "three", "four", "five", "six", "seven", "eight"]),
    });
    const anchor = (startWordId: string, endWordId: string) => ({
      kind: "words",
      sourceId: "",
      transcriptVersion: 0,
      startWordId,
      endWordId,
    });
    await writeFile(
      path.join(project.root, "storyboard.json"),
      `${JSON.stringify({
        schemaVersion: 1,
        scenes: [
          {
            id: "steps",
            anchor: anchor("w0", "w3"),
            visual: "slide",
            layer: "full-frame",
            template: "timeline",
            props: {
              title: "Three small steps",
              events: [
                { time: "09:00", label: "Open the box", cueWordId: "w1" },
                { time: "10:00", label: "Count the parts", cueWordId: "w3" },
              ],
            },
          },
          {
            id: "count",
            anchor: anchor("w4", "w7"),
            visual: "slide",
            layer: "full-frame",
            template: "stat-counter",
            props: { value: 42, label: "paper boats", countCue: { cueWordId: "w5" } },
          },
        ],
      })}\n`,
    );
    await mkdir(path.join(project.root, "exports"), { recursive: true });

    registry = await JobRegistry.open(createMemoryJobStore());
    setJobRegistry(registry);
    server = createServer((request, response) => {
      void exportHandler(request, response);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  }, 60_000);

  afterAll(async () => {
    setJobRegistry(undefined);
    await new Promise<void>((resolve) => {
      if (server === undefined) resolve();
      else server.close(() => resolve());
    });
    if (directory !== "") await rm(directory, { recursive: true, force: true });
  });

  it("writes the planned frames, H.264, AAC 48 kHz stereo, slide pictures and narration sound", async () => {
    const output = path.join(project.root, "exports", "daily.mp4");
    const { port } = server.address() as AddressInfo;
    const response = await fetch(`http://127.0.0.1:${port}/api/storyboard/export`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        root: project.root,
        outputPath: output,
        sequenceId: project.sequenceId,
        revision: 0,
        brand: {
          title: { text: "A made-up daily note" },
          outro: { text: "The end" },
          contact: { name: "" },
          lowerThird: { name: "" },
          loudnessLufs: -16,
        },
        includeBrand: true,
        geometry: { fps: FPS, width: WIDTH, height: HEIGHT },
      }),
    });
    const started = (await response.json()) as { id: string };
    expect(response.status, JSON.stringify(started)).toBe(202);

    const job = await waitFor(registry, started.id);
    expect(job.status, job.error ?? "").toBe("done");

    const info = await probe(output);
    const video = info.streams.find((stream) => stream.codec_type === "video");
    const audio = info.streams.find((stream) => stream.codec_type === "audio");
    expect(video).toMatchObject({
      codec_name: "h264",
      width: WIDTH,
      height: HEIGHT,
      r_frame_rate: `${FPS}/1`,
    });
    expect(Number(video?.nb_read_frames)).toBe(TOTAL_SECONDS * FPS);
    expect(audio).toMatchObject({ codec_name: "aac", sample_rate: "48000", channels: 2 });
    expect(Math.abs(Number(info.format.duration) - TOTAL_SECONDS)).toBeLessThanOrEqual(1 / FPS);

    // Each word cue found its word.
    const provenance = JSON.parse(await readFile(`${output}.provenance.json`, "utf8")) as {
      droppedCues: unknown[];
    };
    expect(provenance.droppedCues).toEqual([]);

    // One late frame of each slide holds text on its background.
    expect(await lumaRange(output, CARD_SECONDS + 1.9, directory)).toBeGreaterThan(100);
    expect(await lumaRange(output, CARD_SECONDS + 3.9, directory)).toBeGreaterThan(100);

    // Both narration scenes have sound; the title card has none.
    expect(await meanVolume(output, CARD_SECONDS + 0.5, 1)).toBeGreaterThan(-35);
    expect(await meanVolume(output, CARD_SECONDS + 2.5, 1)).toBeGreaterThan(-35);
    expect(await meanVolume(output, 0.5, 1)).toBeLessThan(-60);
  }, 300_000);
});

async function waitFor(registry: JobRegistry, id: string) {
  const deadline = Date.now() + 280_000;
  for (;;) {
    const job = registry.get(id);
    if (job !== undefined && ["done", "failed", "cancelled"].includes(job.status)) {
      return job;
    }
    if (Date.now() > deadline) {
      throw new Error(`export job ${id} did not finish`);
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}
