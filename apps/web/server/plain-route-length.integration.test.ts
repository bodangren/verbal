/**
 * The length of a plain export through the public route, for a silent source.
 *
 * `POST /api/export` picks the path: without a generated item it runs the
 * single-pass export, and with one it runs the step export and its join. This
 * test drives the route with a real project, real FFmpeg and real ffprobe, and
 * only replaces the job registry with one in memory. It skips only when
 * `ffmpeg` or `ffprobe` is absent.
 */
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { JobRegistry, createMemoryJobStore, createProject, nodeFileSystem } from "@verbal/core";
import { ProjectDb } from "@verbal/core/project-db";
import { runCommand } from "@verbal/media";
import type { Operation } from "@verbal/sequence";
import { registerProjectMedia } from "./project-sources";
import { openSpeechDatabase } from "./speech-db";
import { sampleWords } from "./test-project";

const shared = vi.hoisted(() => ({ registry: undefined as unknown }));

vi.mock("./registry", () => ({ getJobRegistry: async () => shared.registry }));

import handler from "../pages/api/export";

function hasBinary(name: string): boolean {
  try {
    execFileSync(name, ["-version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

const ffmpegAvailable = hasBinary("ffmpeg") && hasBinary("ffprobe");
const FPS = 30;
const SOURCE_SECONDS = 6;
const SAMPLE_RATE = 48_000;
const AAC_FRAME_SAMPLES = 1024;

function request(body: unknown): IncomingMessage {
  const message = new EventEmitter() as IncomingMessage;
  message.method = "POST";
  message.headers = { host: "127.0.0.1" };
  (message as unknown as AsyncIterable<Buffer>)[Symbol.asyncIterator] = async function* () {
    yield Buffer.from(JSON.stringify(body));
  };
  return message;
}

function response(): ServerResponse & { statusCode?: number; body?: unknown } {
  const result: {
    statusCode?: number;
    body?: unknown;
    writeHead(status: number): unknown;
    setHeader(): unknown;
    end(body: string): void;
  } = {
    writeHead(status: number) {
      result.statusCode = status;
      return result;
    },
    setHeader() {
      return result;
    },
    end(body: string) {
      result.body = JSON.parse(body);
    },
  };
  return result as unknown as ServerResponse & { statusCode?: number; body?: unknown };
}

async function probe(file: string): Promise<{ frames: number; video: number; hasAudio: boolean }> {
  const { stdout } = await runCommand("ffprobe", [
    "-v",
    "error",
    "-count_frames",
    "-print_format",
    "json",
    "-show_entries",
    "stream=codec_type,duration,nb_read_frames",
    "-i",
    file,
  ]);
  const parsed = JSON.parse(stdout) as {
    streams?: { codec_type?: string; duration?: string; nb_read_frames?: string }[];
  };
  const video = parsed.streams?.find((stream) => stream.codec_type === "video");
  return {
    frames: Number(video?.nb_read_frames),
    video: Number(video?.duration),
    hasAudio: parsed.streams?.some((stream) => stream.codec_type === "audio") === true,
  };
}

async function decodedSamples(file: string): Promise<number> {
  const target = `${file}.decoded.raw`;
  await runCommand("ffmpeg", ["-y", "-i", file, "-map", "0:a", "-ac", "1", "-ar", String(SAMPLE_RATE), "-f", "s16le", target]);
  const { size } = await stat(target);
  await rm(target, { force: true });
  return size / 2;
}

describe.skipIf(!ffmpegAvailable)("the public plain export of a silent source", () => {
  let directory = "";
  let source = "";

  beforeAll(async () => {
    directory = await mkdtemp(path.join(process.env.TMPDIR ?? os.tmpdir(), "verbal-plain-route-"));
    source = path.join(directory, "silent.mp4");
    await runCommand("ffmpeg", [
      "-y",
      "-f",
      "lavfi",
      "-i",
      `testsrc2=s=160x120:r=${FPS}:d=${SOURCE_SECONDS}`,
      "-c:v",
      "mpeg4",
      "-q:v",
      "3",
      source,
    ]);
    vi.stubEnv("SPEECH_PROVIDER", "fake");
  }, 120_000);

  afterAll(async () => {
    vi.unstubAllEnvs();
    if (directory !== "") await rm(directory, { recursive: true, force: true });
  });

  /** A project on the silent source, with its sequence edited by `edits`. */
  async function makeProject(
    name: string,
    edits: (clipId: string, root: string) => Promise<Operation>,
  ): Promise<{ root: string; sequenceId: string; revision: number }> {
    const root = path.join(directory, name);
    await createProject(nodeFileSystem, root, { name });
    const registered = await registerProjectMedia(root, source, { mode: "copy" });
    const db = ProjectDb.open(root);
    try {
      db.addTranscriptVersion(registered.source.id, {
        engine: "test",
        language: "en",
        words: sampleWords(Array.from({ length: 12 }, (_value, index) => `word ${index}`), 0),
      });
      const view = db.view();
      const clip = view.items.find((item) => item.kind === "clip");
      if (view.sequenceId === null || clip === undefined || clip.kind !== "clip") {
        throw new Error("the project has no clip");
      }
      const outcome = db.applyOperation(
        {
          opId: randomUUID(),
          sequenceId: view.sequenceId,
          expectedRevision: view.revision,
          op: await edits(clip.id, root),
        },
        "test edit",
      );
      if (outcome.status !== 200) throw new Error(`edit refused with ${outcome.status}`);
      return { root, sequenceId: view.sequenceId, revision: outcome.view.revision };
    } finally {
      db.close();
    }
  }

  /** Posts the export, waits for the job and checks the written file. */
  async function exportAndCheck(
    label: string,
    project: { root: string; sequenceId: string; revision: number },
    plannedSeconds: number,
  ): Promise<void> {
    const registry = await JobRegistry.open(createMemoryJobStore(), () => new Date());
    shared.registry = registry;
    const outputPath = path.join(project.root, "exports", "out.mp4");
    await mkdir(path.dirname(outputPath), { recursive: true });
    const reply = response();
    await handler(
      request({
        projectRoot: project.root,
        sequenceId: project.sequenceId,
        revision: project.revision,
        outputPath,
        preset: "web-h264",
      }),
      reply,
    );
    expect(reply.statusCode, JSON.stringify(reply.body)).toBe(202);
    const jobId = (reply.body as { id: string }).id;
    const finished = await vi.waitFor(
      () => {
        const job = registry.get(jobId);
        if (job?.status === "done" || job?.status === "failed" || job?.status === "cancelled") {
          return job;
        }
        throw new Error("export not done yet");
      },
      { timeout: 200_000, interval: 100 },
    );
    expect(finished.status, finished.error ?? "").toBe("done");

    const measured = await probe(outputPath);
    const planned = Math.round(plannedSeconds * FPS);
    const samples = measured.hasAudio ? await decodedSamples(outputPath) : null;
    process.stdout.write(
      `[plain route ${label}] plan ${planned} frames / ${plannedSeconds.toFixed(6)} s` +
        ` | frames ${measured.frames} | video ${measured.video.toFixed(6)} s` +
        ` | decoded sound samples ${samples ?? "no sound stream"} | job ${finished.status}\n`,
    );
    expect(measured.frames, "export frames").toBe(planned);
    expect(Math.abs(measured.video - planned / FPS), "seconds from the plan").toBeLessThanOrEqual(1 / FPS + 1e-6);
    if (samples !== null) {
      expect(Math.abs(samples - Math.round((planned / FPS) * SAMPLE_RATE)), "sound samples from the plan").toBeLessThanOrEqual(
        AAC_FRAME_SAMPLES,
      );
    }
  }

  it(
    "keeps the planned length without a generated item",
    async () => {
      const project = await makeProject("no-generated", async (clipId) => ({
        kind: "insertGap",
        at: { itemId: clipId, atSeconds: 2 },
        seconds: 0.5,
      }));
      await exportAndCheck("without a generated item", project, SOURCE_SECONDS + 0.5);
    },
    240_000,
  );

  it(
    "keeps the planned length with a generated item",
    async () => {
      const assetSeconds = 1;
      const project = await makeProject("generated", async (clipId, root) => {
        const matched = path.join(directory, "matched.wav");
        await runCommand("ffmpeg", [
          "-y",
          "-f",
          "lavfi",
          "-i",
          `sine=frequency=440:sample_rate=${SAMPLE_RATE}:duration=${assetSeconds}`,
          "-ac",
          "2",
          matched,
        ]);
        const bytes = await readFile(matched);
        const assetId = createHash("sha256").update(bytes).digest("hex");
        await mkdir(path.join(root, "assets", "speech"), { recursive: true });
        await writeFile(path.join(root, "assets", "speech", `${assetId}.wav`), bytes);
        const speech = openSpeechDatabase(root);
        try {
          speech
            .prepare(
              `INSERT INTO speech_assets
                 (asset_id, provider, kind, path, media_type, duration_seconds, sample_rate,
                  channels, created_at)
               VALUES (?, 'fake', 'matched', ?, 'audio/wav', ?, 48000, 2, ?)`,
            )
            .run(assetId, `assets/speech/${assetId}.wav`, assetSeconds, new Date().toISOString());
        } finally {
          speech.close();
        }
        return {
          kind: "punchIn",
          targets: [{ itemId: clipId, inSeconds: 2, outSeconds: 3 }],
          assetId,
          heardId: "heard-1",
          transcriptVersion: 1,
          heardSettingsHash: "hash",
          text: "fixed",
          cover: "keep-picture",
          assetDurationSeconds: assetSeconds,
          words: [{ id: "x", text: "fixed", start: 0.1, end: 0.9 }],
          coverSourceSeconds: 2,
          providerAssetId: "p".repeat(64),
        };
      });
      await exportAndCheck("with a generated item", project, SOURCE_SECONDS);
    },
    240_000,
  );
});
