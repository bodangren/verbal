import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createHash, randomUUID } from "node:crypto";
import { createProject, nodeFileSystem } from "@verbal/core";
import { ProjectDb } from "@verbal/core/project-db";
import { probeMedia, runCommand, spawnProcess } from "@verbal/media";
import { JobRegistry, createMemoryJobStore } from "@verbal/core";
import { registerProjectMedia } from "./project-sources";
import { openSpeechDatabase } from "./speech-db";
import { playbackFileFor, playbackSidecarFor, startPlaybackRender } from "./playback";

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

describe.skipIf(!ffmpegAvailable)("play edit through real ffmpeg", () => {
  let directory = "";
  let projectRoot = "";
  let sequenceId = "";
  const pendingAssetId = "m".repeat(64);
  let assetId = "";

  beforeAll(async () => {
    vi.stubEnv("SPEECH_PROVIDER", "fake");
    directory = mkdtempSync(path.join(process.env.TMPDIR ?? tmpdir(), "verbal-playback-"));
    const source = path.join(directory, "source.mp4");
    await runCommand("ffmpeg", [
      "-y",
      "-f",
      "lavfi",
      "-i",
      `testsrc=size=320x240:rate=${FPS}:duration=10`,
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

    projectRoot = path.join(directory, "project");
    await createProject(nodeFileSystem, projectRoot, { name: "Playback" });
    const registered = await registerProjectMedia(projectRoot, source, { mode: "copy" });
    sequenceId = registered.sequenceId;
    const db = ProjectDb.open(projectRoot);
    try {
      db.addTranscriptVersion(registered.source.id, {
        engine: "test",
        language: "en",
        words: [
          { id: "w0", text: "one", start: 0, end: 1 },
          { id: "w1", text: "two", start: 1, end: 2 },
          { id: "w2", text: "three", start: 2, end: 3 },
        ],
      });
    } finally {
      db.close();
    }

    mkdirSync(path.join(projectRoot, "assets", "speech"), { recursive: true });
    await runCommand("ffmpeg", [
      "-y",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=880:sample_rate=48000:duration=1",
      "-c:a",
      "pcm_s16le",
      path.join(projectRoot, "assets", "speech", `${pendingAssetId}.wav`),
    ]);
    const assetPath = path.join(projectRoot, "assets", "speech", `${pendingAssetId}.wav`);
    assetId = createHash("sha256").update(readFileSync(assetPath)).digest("hex");
    const finalPath = path.join(projectRoot, "assets", "speech", `${assetId}.wav`);
    if (assetPath !== finalPath) {
      renameSync(assetPath, finalPath);
    }
    const raw = openSpeechDatabase(projectRoot);
    try {
      raw
        .prepare(
          `INSERT INTO speech_assets
             (asset_id, provider, kind, path, media_type, duration_seconds, sample_rate,
              channels, created_at)
           VALUES (?, 'fake', 'matched', ?, 'audio/wav', 1, 48000, 2, ?)`,
        )
        .run(assetId, `assets/speech/${assetId}.wav`, new Date().toISOString());
    } finally {
      raw.close();
    }

    const punching = ProjectDb.open(projectRoot);
    try {
      const view = punching.view();
      const clip = view.items.find((item) => item.kind === "clip");
      if (clip === undefined || clip.kind !== "clip") throw new Error("no clip");
      const outcome = punching.applyOperation(
        {
          opId: randomUUID(),
          sequenceId: view.sequenceId!,
          expectedRevision: view.revision,
          op: {
            kind: "punchIn",
            targets: [{ itemId: clip.id, inSeconds: 1, outSeconds: 2 }],
            assetId,
            heardId: "heard-1",
            transcriptVersion: 1,
            heardSettingsHash: "hash",
            text: "fixed",
            cover: "keep-picture",
            assetDurationSeconds: 1,
            words: [{ id: "w0", text: "fixed", start: 0.1, end: 0.5 }],
            coverSourceSeconds: 0,
            providerAssetId: "p".repeat(64),
          },
        },
        'punch in "fixed"',
      );
      if (outcome.status !== 200) throw new Error("punch-in refused");
    } finally {
      punching.close();
    }
  }, 120000);

  afterAll(async () => {
    vi.unstubAllEnvs();
    if (directory !== "") {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("renders a short sequence with one keep-picture generated item to the cache and probes it", async () => {
    const db = ProjectDb.open(projectRoot);
    let revision = 0;
    try {
      revision = db.view().revision;
    } finally {
      db.close();
    }
    const registry = await JobRegistry.open(createMemoryJobStore(), () => new Date());
    const response = await startPlaybackRender(
      {
        registry,
        run: async (file, args, options) => {
          await spawnProcess(file, args, { signal: options.signal });
        },
      },
      { root: projectRoot, sequenceId, revision },
    );

    expect(response.status).toBe(202);
    const body = response.body as { jobId: string; playbackId: string };
    for (let attempt = 0; attempt < 200; attempt += 1) {
      const status = registry.get(body.jobId)?.status;
      if (status === "done" || status === "failed") break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    expect(registry.get(body.jobId)?.status).toBe("done");

    const cached = playbackFileFor(projectRoot, body.playbackId);
    const info = await probeMedia(runCommand, cached);
    expect(info.streams.filter((stream) => stream.kind === "video")).toHaveLength(1);
    expect(info.streams.filter((stream) => stream.kind === "audio")).toHaveLength(1);
    // 10 s of source minus the 1 s target plus the 1 s matched clip.
    expect(Math.abs((info.durationSeconds ?? 0) - 10)).toBeLessThan(0.11);
    const sidecar = JSON.parse(
      readFileSync(playbackSidecarFor(projectRoot, body.playbackId), "utf8"),
    ) as { playbackId: string };
    expect(sidecar.playbackId).toBe(body.playbackId);

    const again = await startPlaybackRender(
      { registry, run: () => { throw new Error("must not render"); } },
      { root: projectRoot, sequenceId, revision },
    );
    expect(again).toEqual({ status: 200, body: { ready: true, playbackId: body.playbackId } });
  }, 180000);
});
