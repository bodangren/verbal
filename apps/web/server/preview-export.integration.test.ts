import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { JobRegistry, createMemoryJobStore, nodeFileSystem } from "@verbal/core";
import { hashScriptSnapshot } from "@verbal/core/project-db";
import { STORYBOARD_SCHEMA_VERSION, type StoryboardDocument } from "@verbal/storyboard";
import { splitBeats } from "@verbal/takes";
import type { SlideManifest, SlideRenderer } from "@verbal/compose";
import { runCommand } from "@verbal/media";
import { buildMeasureLoudnessArgs, parseIntegratedLoudness } from "./preview-job";
import { createResolveApi } from "./resolve-api";
import { createStoryboardApi, startStoryboardExport } from "./storyboard-api";
import { makeTestProject, sampleWords, type TestProject } from "./test-project";

function hasBinary(name: string): boolean {
  try {
    execFileSync(name, ["-version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

const ffmpegAvailable = hasBinary("ffmpeg") && hasBinary("ffprobe");
const FPS = 10;
const WIDTH = 160;
const HEIGHT = 120;
const CARD_SECONDS = 2;
const BRAND_SECONDS = 3;
// The last scene runs to the end of the 2 s synthetic source, as in a recording export.
const SCENE_SECONDS = 2;
const HASH = "a".repeat(64);
const PATTERN = "frame-%04d.png";
const now = () => new Date("2026-11-20T00:00:00.000Z");

/** Generates opaque PNG frames with ffmpeg, so no Remotion bundle is needed. */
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

async function frameCount(file: string): Promise<number> {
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
    file,
  ]);
  const parsed = JSON.parse(stdout) as { streams?: { nb_read_frames?: string }[] };
  return Number(parsed.streams?.[0]?.nb_read_frames ?? 0);
}

async function integratedLufs(file: string): Promise<number | null> {
  const { stderr } = await runCommand("ffmpeg", buildMeasureLoudnessArgs(file));
  return parseIntegratedLoudness(stderr);
}

describe.skipIf(!ffmpegAvailable)("preview export through a real ffmpeg join (V3-3)", () => {
  const projects: TestProject[] = [];
  let directory = "";

  afterAll(async () => {
    while (projects.length > 0) projects.pop()?.cleanup();
    if (directory !== "") await rm(directory, { recursive: true, force: true });
  });

  it("matches the complete preview plan in frames, audio format, loudness and output time", async () => {
    directory = await mkdtemp(path.join(process.env.TMPDIR ?? os.tmpdir(), "verbal-preview-export-"));
    const project = makeTestProject({ parent: directory });
    projects.push(project);

    const wav = path.join(project.root, "assets", "preview", "synthetic.wav");
    await mkdir(path.dirname(wav), { recursive: true });
    await runCommand("ffmpeg", [
      "-y",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=440:sample_rate=44100:duration=2",
      "-ac",
      "1",
      "-c:a",
      "pcm_s16le",
      wav,
    ]);

    const script = "Hello world";
    const beats = splitBeats(script, "en");
    const snapshotJson = JSON.stringify(beats.map((beat) => ({ beatId: beat.id, text: beat.text })));
    const scriptRevision = hashScriptSnapshot(snapshotJson);
    const mediaHash = createHash("sha256").update("synthetic").digest("hex");
    const db = project.open();
    let sourceId = "";
    let sequenceId = "";
    try {
      const added = db.addPreviewSource({
        previewIdentity: HASH,
        mediaHash,
        path: path.relative(project.root, wav),
        sizeBytes: 1,
        mtimeMs: 0,
        durationSeconds: 2,
      });
      sourceId = added.source.id;
      sequenceId = added.sequenceId;
      db.addTranscriptVersion(sourceId, {
        engine: "fake-t2a",
        language: "en",
        words: sampleWords(["Hello", "world"], 0),
      });
      db.setPreviewPointer(
        {
          sourceId,
          sequenceId,
          transcriptVersion: 1,
          scriptRevision,
          settingsHash: HASH,
          orderedKeysHash: HASH,
          beatKeysHash: HASH,
          bytesHash: HASH,
          timingHash: HASH,
          previewIdentity: HASH,
          snapshotJson,
        },
        now,
      );
    } finally {
      db.close();
    }

    const doc: StoryboardDocument = {
      schemaVersion: STORYBOARD_SCHEMA_VERSION,
      scenes: [
        {
          id: "s1",
          anchor: {
            kind: "beats",
            scriptRevision,
            startBeatId: beats[0]!.id,
            endBeatId: beats[0]!.id,
          },
          visual: "talk",
          layer: "full-frame",
        },
      ],
    };
    await writeFile(path.join(project.root, "storyboard.json"), JSON.stringify(doc));

    const plannedFrames =
      Math.round(CARD_SECONDS * FPS) +
      2 * Math.round(BRAND_SECONDS * FPS) +
      Math.round(SCENE_SECONDS * FPS);
    const sceneStartFrame = Math.round(CARD_SECONDS * FPS) + Math.round(BRAND_SECONDS * FPS);
    const loaded = await createStoryboardApi({ fs: nodeFileSystem }).load({ root: project.root });
    const storyboardVersion = (loaded.body as { version: string }).version;
    const mediaContext = {
      kind: "preview" as const,
      sourceId,
      sequenceId,
      revision: 0,
      transcriptVersion: 1,
      scriptRevision,
    };

    const resolved = await createResolveApi({ fs: nodeFileSystem }).get({
      root: project.root,
      scene: "s1",
      fps: FPS,
      context: JSON.stringify({ ...mediaContext, storyboardVersion }),
    });
    expect(resolved.status).toBe(200);
    expect(Math.round(((resolved.body as { sceneStart: number }).sceneStart ?? 0) * FPS)).toBe(sceneStartFrame);

    const registry = await JobRegistry.open(createMemoryJobStore(), now);
    const response = await startStoryboardExport(
      {
        fs: nodeFileSystem,
        registry,
        renderer: pngRenderer,
        run: async (file, args) => {
          await runCommand(file, args);
        },
        now,
        rendererReady: () => true,
      },
      {
        root: project.root,
        outputPath: path.join(project.root, "exports", "recording.mp4"),
        brand: {
          title: { text: "Title" },
          outro: { text: "Outro" },
          contact: { name: "" },
          lowerThird: { name: "" },
          loudnessLufs: -16,
        },
        geometry: { fps: FPS, width: WIDTH, height: HEIGHT },
        context: { ...mediaContext, storyboardVersion },
        sequenceId,
        revision: 0,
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
      { timeout: 240_000, interval: 100 },
    );
    if (finished.status !== "done") {
      throw new Error(`export failed: ${finished.error ?? finished.status}`);
    }
    const result = finished.result as { outputPath: string };

    expect(await frameCount(result.outputPath)).toBe(plannedFrames);

    const { stdout } = await runCommand("ffprobe", [
      "-v",
      "error",
      "-show_entries",
      "stream=codec_type,sample_rate,channels",
      "-of",
      "json",
      result.outputPath,
    ]);
    const streams = (JSON.parse(stdout) as { streams: { codec_type: string; sample_rate?: string; channels?: number }[] }).streams;
    const audio = streams.find((stream) => stream.codec_type === "audio");
    expect(audio?.sample_rate).toBe("48000");
    expect(audio?.channels).toBe(2);

    const measured = await integratedLufs(result.outputPath);
    expect(measured).not.toBeNull();
    expect(Math.abs((measured ?? 0) + 16)).toBeLessThan(1);

    const { stdout: planOut } = await runCommand("ffprobe", [
      "-v",
      "error",
      "-show_entries",
      "format=duration",
      "-of",
      "json",
      result.outputPath,
    ]);
    const duration = Number((JSON.parse(planOut) as { format: { duration: string } }).format.duration);
    expect(duration).toBeCloseTo(plannedFrames / FPS, 1);
  }, 300_000);
});
