import { createHash, randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { STORYBOARD_SCHEMA_VERSION, serializeStoryboard } from "@verbal/storyboard";
import { JobRegistry, createMemoryJobStore } from "@verbal/core";
import type { MediaInfo } from "@verbal/media";
import { makeTestProject, type TestProject } from "./test-project";
import { openSpeechDatabase } from "./speech-db";
const { playbackRenderer } = vi.hoisted(() => ({
  playbackRenderer: {
    render: vi.fn(async () => ({
      frames: 10,
      fps: 10,
      width: 320,
      height: 180,
      hasAlpha: true,
      pattern: "frame-%04d.png",
    })),
  },
}));
vi.mock("./remotion-renderer", () => ({
  RENDERER_MISSING_MESSAGE:
    "Cannot find package '@remotion/bundler': the slide renderer is not installed in tools/remotion",
  createStoryboardRenderer: () => playbackRenderer,
  rendererDependenciesInstalled: () => true,
  resolveRendererPath: () => "/renderer",
}));
import {
  playbackFileFor,
  playbackIdFor,
  playbackSidecarFor,
  startPlaybackRender,
  type PlaybackInputs,
  type StartPlaybackDeps,
} from "./playback";

const WORDS = [
  { id: "w0", text: "one", start: 0, end: 1 },
  { id: "w1", text: "two", start: 1, end: 2 },
  { id: "w2", text: "three", start: 2, end: 3 },
];

const projects: TestProject[] = [];

beforeEach(() => {
  vi.stubEnv("SPEECH_PROVIDER", "fake");
  playbackRenderer.render.mockClear();
});

afterEach(() => {
  vi.unstubAllEnvs();
  while (projects.length > 0) {
    projects.pop()?.cleanup();
  }
  vi.restoreAllMocks();
});

function seeded(): TestProject {
  const project = makeTestProject({
    media: { fileName: "take.mp4", durationSeconds: 10 },
    words: WORDS,
  });
  projects.push(project);
  return project;
}

/** Inserts a matched speech row and punches in directly with the stored facts. */
function punch(
  project: TestProject,
  options: {
    withRow?: boolean;
    assetId?: string;
    cover?: "auto" | "keep-picture";
    bytes?: Buffer;
    targetStart?: number;
  } = {},
): { assetId: string; itemId: string } {
  const bytes = options.bytes ?? Buffer.from("matched-bytes");
  const assetId = options.assetId ?? createHash("sha256").update(bytes).digest("hex");
  if (options.withRow !== false) {
    mkdirSync(path.join(project.root, "assets", "speech"), { recursive: true });
    writeFileSync(path.join(project.root, "assets", "speech", `${assetId}.wav`), bytes);
    const raw = openSpeechDatabase(project.root);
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
  }
  const db = project.open();
  try {
    const view = db.view();
    const targetStart = options.targetStart ?? 1;
    const clip = view.items.find(
      (item) => item.kind === "clip" && item.inSeconds <= targetStart && item.outSeconds >= targetStart + 1,
    );
    if (clip === undefined || clip.kind !== "clip") throw new Error("no clip");
    const outcome = db.applyOperation(
      {
        opId: randomUUID(),
        sequenceId: view.sequenceId!,
        expectedRevision: view.revision,
        op: {
          kind: "punchIn",
          targets: [{ itemId: clip.id, inSeconds: targetStart, outSeconds: targetStart + 1 }],
          assetId,
          heardId: "heard-1",
          transcriptVersion: 1,
          heardSettingsHash: "hash",
          text: "fixed",
          cover: options.cover ?? "keep-picture",
          assetDurationSeconds: 1,
          words: [{ id: "w0", text: "fixed", start: 0.1, end: 0.5 }],
          coverSourceSeconds: 0,
          providerAssetId: "p".repeat(64),
        },
      },
      'punch in "fixed"',
    );
    expect(outcome.status, JSON.stringify(outcome)).toBe(200);
    const after = db.view();
    const generated = after.items.find((item) => item.kind === "generated");
    if (generated === undefined) throw new Error("no generated item");
    return { assetId, itemId: generated.id };
  } finally {
    db.close();
  }
}

function cutFirstSecond(project: TestProject): void {
  const db = project.open();
  try {
    const view = db.view();
    const clip = view.items.find((item) => item.kind === "clip");
    if (clip === undefined || clip.kind !== "clip") throw new Error("no clip");
    const outcome = db.applyOperation(
      {
        opId: randomUUID(),
        sequenceId: view.sequenceId!,
        expectedRevision: view.revision,
        op: { kind: "cut", targets: [{ itemId: clip.id, inSeconds: 0, outSeconds: 0.5 }] },
      },
      "cut",
    );
    expect(outcome.status).toBe(200);
  } finally {
    db.close();
  }
}

function probeMedia(durationSeconds: number): (file: string) => Promise<MediaInfo> {
  return async () => ({
    durationSeconds,
    formatName: "mov",
    sizeBytes: 1,
    streams: [
      { index: 0, kind: "video", codec: "h264", width: 1280, height: 720, frameRate: 30, durationSeconds },
      { index: 1, kind: "audio", codec: "aac", channels: 2, sampleRate: 48000 },
    ],
  });
}

function emulateFfmpeg(run: ReturnType<typeof vi.fn>): void {
  run.mockImplementation(async (_file: string, args: string[]) => {
    const output = args[args.length - 1];
    if (output !== undefined) {
      writeFileSync(output, "x");
    }
  });
}

async function testDeps(options: { probeDuration?: number } = {}): Promise<{
  deps: StartPlaybackDeps;
  run: ReturnType<typeof vi.fn>;
  registry: JobRegistry;
}> {
  const registry = await JobRegistry.open(createMemoryJobStore(), () => new Date());
  const run = vi.fn();
  return {
    deps: {
      registry,
      run,
      probe: probeMedia(options.probeDuration ?? 10),
    },
    run,
    registry,
  };
}

async function waitForJob(registry: JobRegistry, jobId: string) {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const status = registry.get(jobId)?.status;
    if (status === "done" || status === "failed" || status === "cancelled") {
      return status;
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return registry.get(jobId)?.status;
}

function currentSequence(project: TestProject): { sequenceId: string; revision: number } {
  const db = project.open();
  try {
    const view = db.view();
    if (view.sequenceId === null) throw new Error("no sequence");
    return { sequenceId: view.sequenceId, revision: view.revision };
  } finally {
    db.close();
  }
}

describe("play edit", () => {
  it("resolves slide cues before rendering an automatic cover", async () => {
    const project = seeded();
    punch(project, { cover: "auto" });
    const db = project.open();
    const source = db.activeSource();
    db.close();
    if (source === null) throw new Error("no source");
    writeFileSync(
      path.join(project.root, "storyboard.json"),
      serializeStoryboard({
        schemaVersion: STORYBOARD_SCHEMA_VERSION,
        scenes: [
          {
            id: "slide-cues",
            anchor: {
              kind: "words",
              sourceId: source.id,
              transcriptVersion: 1,
              startWordId: "w0",
              endWordId: "w2",
            },
            visual: "slide",
            layer: "full-frame",
            template: "title",
            props: {
              title: "Scene cover",
              card: { cueWordId: "w2" },
              dropped: { cueWordId: "not-in-transcript" },
            },
          },
        ],
      }),
    );
    const { deps, run, registry } = await testDeps();
    deps.rendererReady = () => true;
    emulateFfmpeg(run);
    const { sequenceId, revision } = currentSequence(project);
    const response = await startPlaybackRender(deps, { root: project.root, sequenceId, revision });
    expect(response.status).toBe(202);
    const body = response.body as { jobId: string };
    expect(await waitForJob(registry, body.jobId)).toBe("done");
    expect(playbackRenderer.render).toHaveBeenCalledWith(
      expect.objectContaining({
        template: "title",
        props: {
          title: "Scene cover",
          card: { cueWordId: "w2", cueSeconds: 0 },
          droppedSuppressed: true,
        },
      }),
      expect.anything(),
    );
  });

  it("records a missing scene picture warning in the Play edit job result", async () => {
    const project = seeded();
    punch(project, { cover: "auto" });
    const db = project.open();
    const source = db.activeSource();
    db.close();
    if (source === null) throw new Error("no source");
    const missingAssetId = "e".repeat(64);
    writeFileSync(
      path.join(project.root, "storyboard.json"),
      serializeStoryboard({
        schemaVersion: STORYBOARD_SCHEMA_VERSION,
        scenes: [
          {
            id: "missing-picture",
            anchor: {
              kind: "words",
              sourceId: source.id,
              transcriptVersion: 1,
              startWordId: "w0",
              endWordId: "w2",
            },
            visual: "generated-image",
            layer: "full-frame",
            assetId: missingAssetId,
          },
        ],
      }),
    );
    const { deps, run, registry } = await testDeps();
    deps.rendererReady = () => true;
    emulateFfmpeg(run);
    const { sequenceId, revision } = currentSequence(project);
    const response = await startPlaybackRender(deps, { root: project.root, sequenceId, revision });
    expect(response.status).toBe(202);
    const body = response.body as { jobId: string };
    expect(await waitForJob(registry, body.jobId)).toBe("done");
    expect(registry.get(body.jobId)?.result).toMatchObject({
      warnings: [
        `The scene picture ${missingAssetId} is missing. A text card is shown instead.`,
      ],
    });
  });

  it("plays a plain recording when the unrelated storyboard is invalid", async () => {
    const project = seeded();
    writeFileSync(path.join(project.root, "storyboard.json"), "{ invalid");
    const { deps, run, registry } = await testDeps();
    emulateFfmpeg(run);
    const { sequenceId, revision } = currentSequence(project);
    const response = await startPlaybackRender(deps, { root: project.root, sequenceId, revision });
    expect(response.status).toBe(202);
    const body = response.body as { jobId: string };
    expect(await waitForJob(registry, body.jobId)).toBe("done");
  });

  it("renders a miss into the cache and publishes it", async () => {
    const project = seeded();
    punch(project);
    writeFileSync(path.join(project.root, "storyboard.json"), "{ invalid");
    const { deps, run, registry } = await testDeps();
    emulateFfmpeg(run);
    const { sequenceId, revision } = currentSequence(project);

    const response = await startPlaybackRender(deps, { root: project.root, sequenceId, revision });

    expect(response.status).toBe(202);
    const body = response.body as { jobId: string; playbackId: string };
    expect(body.playbackId).toMatch(/^[0-9a-f]{64}$/);
    expect(await waitForJob(registry, body.jobId)).toBe("done");
    expect(run).toHaveBeenCalled();
    const sidecar = JSON.parse(
      readFileSync(playbackSidecarFor(project.root, body.playbackId), "utf8"),
    ) as { playbackId: string; durationSeconds: number };
    expect(sidecar).toMatchObject({ playbackId: body.playbackId, durationSeconds: 10 });
  });

  it("returns a hit without a new render", async () => {
    const project = seeded();
    punch(project);
    const { deps, run, registry } = await testDeps();
    emulateFfmpeg(run);
    const { sequenceId, revision } = currentSequence(project);

    const first = await startPlaybackRender(deps, { root: project.root, sequenceId, revision });
    expect(first.status).toBe(202);
    const firstBody = first.body as { jobId: string; playbackId: string };
    expect(await waitForJob(registry, firstBody.jobId)).toBe("done");
    const calls = run.mock.calls.length;
    const jobs = registry.list().length;

    const second = await startPlaybackRender(deps, { root: project.root, sequenceId, revision });

    expect(second).toEqual({ status: 200, body: { ready: true, playbackId: firstBody.playbackId } });
    expect(run.mock.calls.length).toBe(calls);
    expect(registry.list().length).toBe(jobs);
  });

  it("gives a revision change a new key", async () => {
    const project = seeded();
    punch(project);
    const { deps, run, registry } = await testDeps();
    emulateFfmpeg(run);
    const { sequenceId, revision } = currentSequence(project);

    const first = await startPlaybackRender(deps, { root: project.root, sequenceId, revision });
    expect(first.status).toBe(202);
    const firstId = (first.body as { playbackId: string }).playbackId;
    expect(await waitForJob(registry, (first.body as { jobId: string }).jobId)).toBe("done");

    cutFirstSecond(project);
    const { revision: next } = currentSequence(project);
    expect(next).toBeGreaterThan(revision);
    deps.probe = probeMedia(9.5);
    const second = await startPlaybackRender(deps, { root: project.root, sequenceId, revision: next });

    expect(second.status).toBe(202);
    const secondBody = second.body as { jobId: string; playbackId: string };
    expect(secondBody.playbackId).not.toBe(firstId);
    const secondStatus = await waitForJob(registry, secondBody.jobId);
    expect(secondStatus, registry.get(secondBody.jobId)?.error ?? undefined).toBe("done");
  });

  it("gives a different matched asset a new key", async () => {
    const project = seeded();
    punch(project);
    const { deps, run, registry } = await testDeps();
    emulateFfmpeg(run);
    const { sequenceId, revision } = currentSequence(project);

    const first = await startPlaybackRender(deps, { root: project.root, sequenceId, revision });
    expect(first.status).toBe(202);
    const firstId = (first.body as { playbackId: string }).playbackId;
    expect(await waitForJob(registry, (first.body as { jobId: string }).jobId)).toBe("done");

    punch(project, { bytes: Buffer.from("different-matched-bytes"), targetStart: 2.5 });
    const second = await startPlaybackRender(deps, {
      root: project.root,
      sequenceId,
      revision: currentSequence(project).revision,
    });

    expect(second.status).toBe(202);
    const secondBody = second.body as { jobId: string; playbackId: string };
    expect(secondBody.playbackId).not.toBe(firstId);
    expect(await waitForJob(registry, secondBody.jobId)).toBe("done");
  });

  it("refuses bytes changed in place with the D10 missing-asset response", async () => {
    const project = seeded();
    const { assetId, itemId } = punch(project);
    const { deps, run, registry } = await testDeps();
    writeFileSync(path.join(project.root, "assets", "speech", `${assetId}.wav`), "changed-bytes");
    const { sequenceId, revision } = currentSequence(project);
    const response = await startPlaybackRender(deps, { root: project.root, sequenceId, revision });
    expect(response).toEqual({
      status: 409,
      body: {
        code: "asset-missing",
        error: `The generated clip in ${itemId} is missing. Undo the punch-in.`,
        itemId,
      },
    });
    expect(registry.list()).toHaveLength(0);
    expect(run).not.toHaveBeenCalled();
  });

  it("refuses a missing matched asset before any job with the one sentence", async () => {
    const project = seeded();
    const { itemId } = punch(project, { assetId: "n".repeat(64), withRow: false });
    const { deps, registry } = await testDeps();
    const { sequenceId, revision } = currentSequence(project);

    const response = await startPlaybackRender(deps, { root: project.root, sequenceId, revision });

    expect(response.status).toBe(409);
    expect(response.body).toEqual({
      code: "asset-missing",
      error: `The generated clip in ${itemId} is missing. Undo the punch-in.`,
      itemId,
    });
    expect(registry.list()).toHaveLength(0);
  });

  it("answers 422 for an unknown revision", async () => {
    const project = seeded();
    punch(project);
    const { deps, registry } = await testDeps();
    const { sequenceId } = currentSequence(project);

    const response = await startPlaybackRender(deps, {
      root: project.root,
      sequenceId,
      revision: 999,
    });

    expect(response.status).toBe(422);
    expect(response.body).toEqual({ code: "unknown-revision", error: "revision 999 does not exist" });
    expect(registry.list()).toHaveLength(0);
  });

  it("never publishes a private file that fails the duration probe", async () => {
    const project = seeded();
    punch(project);
    const { deps, run, registry } = await testDeps({ probeDuration: 1 });
    emulateFfmpeg(run);
    const { sequenceId, revision } = currentSequence(project);

    const response = await startPlaybackRender(deps, { root: project.root, sequenceId, revision });

    expect(response.status).toBe(202);
    const body = response.body as { jobId: string; playbackId: string };
    expect(await waitForJob(registry, body.jobId)).toBe("failed");
    expect(registry.get(body.jobId)?.error).toContain("playback-off-plan");
    const { readdir } = await import("node:fs/promises");
    const leftovers = await readdir(path.join(project.root, "cache", "playback")).catch(
      () => [] as string[],
    );
    expect(leftovers.filter((name) => name.endsWith(".render.mp4"))).toEqual([]);
    expect(leftovers.includes(`${body.playbackId}.mp4`)).toBe(false);
  });

  it("refuses a symlinked cache directory", async () => {
    const project = seeded();
    punch(project);
    const { deps, registry } = await testDeps();
    const { sequenceId, revision } = currentSequence(project);
    const outside = mkdtempSync(path.join(tmpdir(), "verbal-playback-outside-"));
    try {
      mkdirSync(path.join(project.root, "cache"), { recursive: true });
      symlinkSync(outside, path.join(project.root, "cache", "playback"));

      const response = await startPlaybackRender(deps, { root: project.root, sequenceId, revision });

      expect(response.status).toBe(409);
      expect(response.body).toEqual({
        code: "playback-cache-invalid",
        error: "the playback cache is not a directory inside the project",
      });
      expect(registry.list()).toHaveLength(0);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it("refuses a symlinked cache file", async () => {
    const project = seeded();
    punch(project);
    const { deps, run, registry } = await testDeps();
    emulateFfmpeg(run);
    const { sequenceId, revision } = currentSequence(project);

    const first = await startPlaybackRender(deps, { root: project.root, sequenceId, revision });
    expect(first.status).toBe(202);
    const firstBody = first.body as { jobId: string; playbackId: string };
    expect(await waitForJob(registry, firstBody.jobId)).toBe("done");

    const cached = playbackFileFor(project.root, firstBody.playbackId);
    const outside = mkdtempSync(path.join(tmpdir(), "verbal-playback-evil-"));
    try {
      rmSync(cached);
      writeFileSync(path.join(outside, "secret.mp4"), "secret");
      symlinkSync(path.join(outside, "secret.mp4"), cached);

      const second = await startPlaybackRender(deps, { root: project.root, sequenceId, revision });

      expect(second.status).toBe(409);
      expect(second.body).toEqual({
        code: "playback-cache-invalid",
        error: "the playback cache is not a directory inside the project",
      });
      expect(lstatSync(cached).isSymbolicLink()).toBe(true);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it("binds the key to the revision, the source and the matched content", () => {
    const base: PlaybackInputs = {
      sequenceId: "seq",
      revision: 1,
      sourceId: "src",
      sourceContentHash: "hash",
      transcriptVersion: 1,
      geometry: { width: 1280, height: 720, fps: 30 },
      videoDurationSeconds: 10,
      preset: "web-h264",
      renderer: "1",
      matchedAssets: {},
    };
    const same = playbackIdFor(base);
    expect(same).toMatch(/^[0-9a-f]{64}$/);
    expect(playbackIdFor({ ...base })).toBe(same);
    expect(playbackIdFor({ ...base, revision: 2 })).not.toBe(same);
    expect(playbackIdFor({ ...base, sourceContentHash: "other" })).not.toBe(same);
    expect(playbackIdFor({ ...base, transcriptVersion: 2 })).not.toBe(same);
    expect(
      playbackIdFor({ ...base, matchedAssets: { asset: "changed" } }),
    ).not.toBe(same);
  });
});

describe("play edit renderer gate", () => {
  it("answers 503 without a job when a text card needs the missing renderer", async () => {
    const project = seeded();
    punch(project, { cover: "auto" });
    const registry = await JobRegistry.open(createMemoryJobStore(), () => new Date());
    const run = vi.fn();
    const { sequenceId, revision } = currentSequence(project);

    const response = await startPlaybackRender(
      { registry, run, rendererReady: () => false, probe: probeMedia(10) },
      { root: project.root, sequenceId, revision },
    );

    expect(response.status).toBe(503);
    expect(response.body).toEqual({
      error: "Cannot find package '@remotion/bundler': the slide renderer is not installed in tools/remotion",
    });
    expect(registry.list()).toHaveLength(0);
    expect(run).not.toHaveBeenCalled();
  });
});

describe("play edit job kind", () => {
  it("creates the render as a playback job, never as an export", async () => {
    const project = seeded();
    punch(project);
    const { deps, run, registry } = await testDeps();
    emulateFfmpeg(run);
    const { sequenceId, revision } = currentSequence(project);

    const response = await startPlaybackRender(deps, { root: project.root, sequenceId, revision });

    expect(response.status).toBe(202);
    expect(registry.list()).toHaveLength(1);
    expect(registry.list()[0]?.kind).toBe("playback");
    expect(await waitForJob(registry, registry.list()[0]!.id)).toBe("done");
  });
});

describe("play edit matched asset containment", () => {
  function seedRow(project: TestProject, assetId: string, relative: string): void {
    const raw = openSpeechDatabase(project.root);
    try {
      raw
        .prepare(
          `INSERT INTO speech_assets
             (asset_id, provider, kind, path, media_type, duration_seconds, sample_rate,
              channels, created_at)
           VALUES (?, 'fake', 'matched', ?, 'audio/wav', 1, 48000, 2, ?)`,
        )
        .run(assetId, relative, new Date().toISOString());
    } finally {
      raw.close();
    }
  }

  function punchWith(project: TestProject, assetId: string): string {
    const db = project.open();
    try {
      const view = db.view();
      const clip = view.items.find((item) => item.kind === "clip");
      if (clip === undefined || clip.kind !== "clip") throw new Error("no clip");
      const outcome = db.applyOperation(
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
      expect(outcome.status).toBe(200);
      const after = db.view();
      const generated = after.items.find((item) => item.kind === "generated");
      if (generated === undefined) throw new Error("no generated item");
      return generated.id;
    } finally {
      db.close();
    }
  }

  it("answers 409 with the one sentence when the matched file is missing", async () => {
    const project = seeded();
    const assetId = "q".repeat(64);
    seedRow(project, assetId, `assets/speech/${assetId}.wav`);
    const itemId = punchWith(project, assetId);
    const { deps, registry } = await testDeps();
    const { sequenceId, revision } = currentSequence(project);

    const response = await startPlaybackRender(deps, { root: project.root, sequenceId, revision });

    expect(response.status).toBe(409);
    expect(response.body).toEqual({
      code: "asset-missing",
      error: `The generated clip in ${itemId} is missing. Undo the punch-in.`,
      itemId,
    });
    expect(registry.list()).toHaveLength(0);
  });

  it("refuses a matched asset symlinked outside the project before any job", async () => {
    const project = seeded();
    const assetId = "r".repeat(64);
    const outside = mkdtempSync(path.join(tmpdir(), "verbal-playback-evil-asset-"));
    try {
      const target = path.join(outside, "secret.wav");
      writeFileSync(target, "outside bytes");
      mkdirSync(path.join(project.root, "assets", "speech"), { recursive: true });
      symlinkSync(target, path.join(project.root, "assets", "speech", `${assetId}.wav`));
      seedRow(project, assetId, `assets/speech/${assetId}.wav`);
      punchWith(project, assetId);
      const { deps, run, registry } = await testDeps();
      const { sequenceId, revision } = currentSequence(project);

      const response = await startPlaybackRender(deps, { root: project.root, sequenceId, revision });

      const itemId = (project.open().view().items.find((item) => item.kind === "generated"))!.id;
      expect(response.status).toBe(409);
      expect(response.body).toEqual({
        code: "asset-missing",
        error: `The generated clip in ${itemId} is missing. Undo the punch-in.`,
        itemId,
      });
      expect(registry.list()).toHaveLength(0);
      expect(run).not.toHaveBeenCalled();
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it("refuses a matched asset from another provider before any job", async () => {
    const project = seeded();
    const { assetId, itemId } = punch(project);
    const raw = openSpeechDatabase(project.root);
    try {
      raw.prepare("UPDATE speech_assets SET provider = 'minimax' WHERE asset_id = ?").run(assetId);
    } finally {
      raw.close();
    }
    const { deps, run, registry } = await testDeps();
    const { sequenceId, revision } = currentSequence(project);
    const response = await startPlaybackRender(deps, { root: project.root, sequenceId, revision });
    expect(response).toEqual({
      status: 409,
      body: {
        code: "asset-missing",
        error: `The generated clip in ${itemId} is missing. Undo the punch-in.`,
        itemId,
      },
    });
    expect(registry.list()).toHaveLength(0);
    expect(run).not.toHaveBeenCalled();
  });
});

describe("play edit cache pruning", () => {
  function seedEntry(
    project: TestProject,
    id: string,
    sequenceId: string,
    mtimeMs: number,
  ): void {
    const dir = path.join(project.root, "cache", "playback");
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, `${id}.mp4`), `bytes of ${id}`);
    const sidecar = path.join(dir, `${id}.json`);
    writeFileSync(sidecar, JSON.stringify({ playbackId: id, sequenceId, durationSeconds: 10 }));
    const atime = new Date(mtimeMs);
    utimesSync(sidecar, atime, atime);
  }

  it("keeps the newest three of one sequence and touches nothing else", async () => {
    const project = seeded();
    punch(project);
    const { deps, run, registry } = await testDeps();
    emulateFfmpeg(run);
    const { sequenceId, revision } = currentSequence(project);

    const first = await startPlaybackRender(deps, { root: project.root, sequenceId, revision });
    expect(first.status).toBe(202);
    const firstBody = first.body as { jobId: string; playbackId: string };
    expect(await waitForJob(registry, firstBody.jobId)).toBe("done");

    const base = Date.now();
    const manualIds = ["1", "2", "3", "4"].map((n) => n.repeat(64));
    manualIds.forEach((id, index) => {
      seedEntry(project, id, sequenceId, base - (60 - index * 10) * 1000);
    });
    const otherId = "o".repeat(64);
    seedEntry(project, otherId, "seq_other", base - 1000);
    const outside = mkdtempSync(path.join(tmpdir(), "verbal-playback-prune-"));
    const linkTarget = path.join(outside, "secret.mp4");
    const linkId = "f".repeat(64);
    try {
      writeFileSync(linkTarget, "outside bytes");
      mkdirSync(path.join(project.root, "cache", "playback"), { recursive: true });
      symlinkSync(
        linkTarget,
        path.join(project.root, "cache", "playback", `${linkId}.mp4`),
      );
      writeFileSync(
        path.join(project.root, "cache", "playback", `${linkId}.json`),
        JSON.stringify({ playbackId: linkId, sequenceId, durationSeconds: 10 }),
      );

      punch(project, { bytes: Buffer.from("new-pruned-asset"), targetStart: 2.5 });
      const latest = currentSequence(project);
      const second = await startPlaybackRender(deps, {
        root: project.root,
        sequenceId,
        revision: latest.revision,
      });
      expect(second.status).toBe(202);
      const secondBody = second.body as { jobId: string; playbackId: string };
      expect(await waitForJob(registry, secondBody.jobId)).toBe("done");

      const remaining = readFileSync(
        path.join(project.root, "cache", "playback", `${manualIds[3]}.mp4`),
        "utf8",
      );
      expect(remaining).toBe(`bytes of ${manualIds[3]}`);
      expect(registry.get(secondBody.jobId)?.status).toBe("done");

      const kept = (readdirSync(path.join(project.root, "cache", "playback")) as string[])
        .filter((name) => name.endsWith(".mp4"))
        .sort();
      expect(kept).toEqual(
        [`${secondBody.playbackId}.mp4`, `${firstBody.playbackId}.mp4`, `${manualIds[3]}.mp4`, `${otherId}.mp4`, `${linkId}.mp4`].sort(),
      );
      expect(existsSync(playbackSidecarFor(project.root, manualIds[0]!))).toBe(false);
      expect(existsSync(playbackFileFor(project.root, otherId))).toBe(true);
      expect(lstatSync(path.join(project.root, "cache", "playback", `${linkId}.mp4`)).isSymbolicLink()).toBe(true);
      expect(readFileSync(linkTarget, "utf8")).toBe("outside bytes");
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it("keeps both concurrent publishes for one sequence and prunes to three", async () => {
    const project = seeded();
    punch(project);
    const { deps, run, registry } = await testDeps();
    const { sequenceId } = currentSequence(project);
    const base = Date.now() - 10_000;
    const previous = ["a", "b", "c"].map((letter) => letter.repeat(64));
    previous.forEach((id, index) => seedEntry(project, id, sequenceId, base + index * 1000));
    let calls = 0;
    let release = (): void => undefined;
    const bothRendering = new Promise<void>((resolve) => {
      release = resolve;
    });
    run.mockImplementation(async (_file: string, args: string[]) => {
      calls += 1;
      if (calls === 2) release();
      await bothRendering;
      const output = args[args.length - 1];
      if (output !== undefined) writeFileSync(output, "x");
    });
    const initial = currentSequence(project);
    const first = await startPlaybackRender(deps, {
      root: project.root,
      sequenceId,
      revision: initial.revision,
    });
    expect(first.status).toBe(202);
    punch(project, { bytes: Buffer.from("concurrent-new-asset"), targetStart: 2.5 });
    const second = await startPlaybackRender(deps, {
      root: project.root,
      sequenceId,
      revision: currentSequence(project).revision,
    });
    expect(second.status).toBe(202);
    const firstBody = first.body as { jobId: string; playbackId: string };
    const secondBody = second.body as { jobId: string; playbackId: string };
    expect(firstBody.playbackId).not.toBe(secondBody.playbackId);
    expect(await Promise.all([
      waitForJob(registry, firstBody.jobId),
      waitForJob(registry, secondBody.jobId),
    ])).toEqual(["done", "done"]);
    const files = readdirSync(path.join(project.root, "cache", "playback"))
      .filter((name) => name.endsWith(".mp4"));
    expect(files).toHaveLength(3);
    expect(files).toContain(`${firstBody.playbackId}.mp4`);
    expect(files).toContain(`${secondBody.playbackId}.mp4`);
  });
});
