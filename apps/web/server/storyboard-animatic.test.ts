import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { JobRegistry, createMemoryJobStore, nodeFileSystem } from "@verbal/core";
import { hashScriptSnapshot } from "@verbal/core/project-db";
import { STORYBOARD_SCHEMA_VERSION, type StoryboardDocument } from "@verbal/storyboard";
import type { MediaInfo } from "@verbal/media";
import { splitBeats } from "@verbal/takes";
import { animaticIdFor, createStoryboardApi, startAnimaticRender } from "./storyboard-api";
import { makeTestProject, type TestProject } from "./test-project";

vi.setConfig({ testTimeout: 30_000 });

const HASH = "a".repeat(64);
const MEDIA_HASH = "b".repeat(64);
const now = () => new Date("2026-11-20T00:00:00.000Z");
const GEOMETRY = { fps: 10, width: 160, height: 120 };
const MANIFEST = {
  frames: 10,
  fps: 10,
  width: 160,
  height: 120,
  hasAlpha: true,
  pattern: "element-%02d.png",
};
const STEREO_STEP: MediaInfo = {
  durationSeconds: 1,
  formatName: "mov,mp4,m4a,3gp,3g2,mj2",
  sizeBytes: 1,
  streams: [{ index: 1, kind: "audio", codec: "aac", sampleRate: 48_000, channels: 2 }],
};
const BRAND = {
  title: { text: "Title" },
  outro: { text: "Outro" },
  contact: { name: "Daniel" },
  lowerThird: { name: "" },
  loudnessLufs: -16,
};

const projects: TestProject[] = [];
afterEach(() => {
  while (projects.length > 0) projects.pop()?.cleanup();
  vi.restoreAllMocks();
});

type Seed = {
  root: string;
  sourceId: string;
  sequenceId: string;
  scriptRevision: string;
  beatId: string;
};

function seedPreview(script = "Hello world"): Seed {
  const project = makeTestProject();
  projects.push(project);
  const beats = splitBeats(script, "en");
  const snapshotJson = JSON.stringify(beats.map((beat) => ({ beatId: beat.id, text: beat.text })));
  const scriptRevision = hashScriptSnapshot(snapshotJson);
  const db = project.open();
  try {
    db.setVoiceId("walkthrough-voice");
    const added = db.addPreviewSource({
      previewIdentity: HASH,
      mediaHash: MEDIA_HASH,
      path: "assets/speech/preview.wav",
      sizeBytes: 128,
      mtimeMs: 0,
      durationSeconds: 5,
    });
    db.addTranscriptVersion(added.source.id, {
      engine: "fake-t2a",
      language: "en",
      words: [
        { id: "preview:w0", text: "Hello", start: 0, end: 0.5 },
        { id: "preview:w1", text: "world", start: 0.5, end: 1 },
      ],
    });
    db.setPreviewPointer(
      {
        sourceId: added.source.id,
        sequenceId: added.sequenceId,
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
    return {
      root: project.root,
      sourceId: added.source.id,
      sequenceId: added.sequenceId,
      scriptRevision,
      beatId: beats[0]!.id,
    };
  } finally {
    db.close();
  }
}

function document(seed: Seed): StoryboardDocument {
  return {
    schemaVersion: STORYBOARD_SCHEMA_VERSION,
    scenes: [
      {
        id: "s1",
        anchor: {
          kind: "beats",
          scriptRevision: seed.scriptRevision,
          startBeatId: seed.beatId,
          endBeatId: seed.beatId,
        },
        visual: "talk",
        layer: "full-frame",
      },
    ],
  };
}

async function save(root: string, doc: StoryboardDocument): Promise<string> {
  await writeFile(path.join(root, "storyboard.json"), JSON.stringify(doc));
  const loaded = await createStoryboardApi({ fs: nodeFileSystem }).load({ root });
  return (loaded.body as { version: string }).version;
}

function context(seed: Seed, version: string) {
  return {
    kind: "preview" as const,
    sourceId: seed.sourceId,
    sequenceId: seed.sequenceId,
    revision: 0,
    transcriptVersion: 1,
    scriptRevision: seed.scriptRevision,
    storyboardVersion: version,
  };
}

type AnimaticResponse = { ready: true; animaticId: string } | { jobId: string; animaticId: string };

async function runAnimatic(
  seed: Seed,
  version: string,
  body: Record<string, unknown> = {},
): Promise<{
  response: Awaited<ReturnType<typeof startAnimaticRender>>;
  registry: JobRegistry;
  rendererRender: ReturnType<typeof vi.fn>;
  run: ReturnType<typeof vi.fn>;
}> {
  const rendererRender = vi.fn(async () => MANIFEST);
  const run = vi.fn(async (_command: string, args: readonly string[]) => {
    const target = args[args.length - 1];
    if (target !== undefined && /\.(mp4|mov|webm|mkv)$/.test(target)) {
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, "x");
    }
  });
  const registry = await JobRegistry.open(createMemoryJobStore(), now);
  const response = await startAnimaticRender(
    {
      fs: nodeFileSystem,
      registry,
      renderer: { render: rendererRender },
      run,
      now,
      rendererReady: () => true,
      probeStep: async () => STEREO_STEP,
    },
    {
      root: seed.root,
      context: context(seed, version),
      brand: BRAND,
      includeBrand: true,
      geometry: GEOMETRY,
      preset: "web-h264",
      ...body,
    },
  );
  return { response, registry, rendererRender, run };
}

async function done(registry: JobRegistry, jobId: string): Promise<void> {
  await vi.waitFor(() => expect(registry.get(jobId)?.status).toBe("done"), {
    timeout: 20_000,
    interval: 10,
  });
}

describe("storyboard animatic (V3-A02)", () => {
  it("keys the cached render on the preview sequence revision", () => {
    const inputs = {
      previewIdentity: "identity",
      brand: { title: "Title", outro: "" },
      includeBrand: true,
      geometry: { width: 1280, height: 720, fps: 30 },
      storyboardVersion: "v1",
      sequenceId: "seq_preview",
      revision: 0,
    } as unknown as Parameters<typeof animaticIdFor>[0];

    expect(animaticIdFor({ ...inputs, revision: 1 })).not.toBe(animaticIdFor(inputs));
    expect(animaticIdFor({ ...inputs, sequenceId: "seq_other" })).not.toBe(animaticIdFor(inputs));
  });

  it("renders the preview to the animatic cache with an animatic job", async () => {
    const seed = seedPreview();
    const version = await save(seed.root, document(seed));

    const { response, registry, rendererRender } = await runAnimatic(seed, version);
    expect(response.status).toBe(202);
    const body = response.body as AnimaticResponse;
    if (!("jobId" in body)) throw new Error("expected a job");
    expect(body.animaticId).toMatch(/^[0-9a-f]{64}$/);
    await done(registry, body.jobId);

    const job = registry.get(body.jobId);
    expect(job?.kind).toBe("animatic");
    const rendered = path.join(seed.root, "cache", "animatic", `${body.animaticId}.mp4`);
    expect((await readFile(rendered)).toString()).toBe("x");
    const titles = rendererRender.mock.calls.map(
      (call) => ((call as unknown[])[0] as { props: { title?: string } }).props?.title,
    );
    expect(titles[0]).toBe("PREVIEW — synthetic voice");
  });

  it("reuses the cached render when the inputs hash is the same", async () => {
    const seed = seedPreview();
    const version = await save(seed.root, document(seed));

    const first = await runAnimatic(seed, version);
    expect(first.response.status).toBe(202);
    const firstBody = first.response.body as AnimaticResponse;
    if (!("jobId" in firstBody)) throw new Error("expected a job");
    await done(first.registry, firstBody.jobId);
    expect(first.registry.list()).toHaveLength(1);

    const second = await runAnimatic(seed, version);
    expect(second.response.status).toBe(200);
    expect(second.response.body).toEqual({ ready: true, animaticId: firstBody.animaticId });
    expect(second.registry.list()).toHaveLength(0);
  });

  it("renders a new file when the brand changes", async () => {
    const seed = seedPreview();
    const version = await save(seed.root, document(seed));

    const first = await runAnimatic(seed, version);
    const firstBody = first.response.body as AnimaticResponse;
    if (!("jobId" in firstBody)) throw new Error("expected a job");
    await done(first.registry, firstBody.jobId);

    const other = await runAnimatic(seed, version, {
      brand: { ...BRAND, title: { text: "Changed" } },
    });
    const otherBody = other.response.body as AnimaticResponse;
    expect(otherBody.animaticId).not.toBe(firstBody.animaticId);
    expect(other.response.status).toBe(202);
  });

  it("refuses a recording context and a missing storyboard version", async () => {
    const seed = seedPreview();
    const version = await save(seed.root, document(seed));

    const recording = await runAnimatic(seed, version, {
      context: { ...context(seed, version), kind: "recording" },
    });
    expect(recording.response.status).toBe(422);
    expect(recording.response.body).toMatchObject({ code: "animatic-preview-required" });

    const missing = await runAnimatic(seed, version, {
      context: { ...context(seed, version), storyboardVersion: undefined },
    });
    expect(missing.response.status).toBe(422);
  });

  it("refuses a stale storyboard version", async () => {
    const seed = seedPreview();
    const version = await save(seed.root, document(seed));

    const stale = await runAnimatic(seed, version, {
      context: { ...context(seed, version), storyboardVersion: "0".repeat(64) },
    });
    expect(stale.response.status).toBe(409);
  });

  it("creates the animatic cache directory before the job writes", async () => {
    const seed = seedPreview();
    const version = await save(seed.root, document(seed));
    const rendererRender = vi.fn(async () => MANIFEST);
    // No mkdir here: the handler must create the animatic directory itself.
    const run = vi.fn(async (_command: string, args: readonly string[]) => {
      const target = args[args.length - 1];
      if (target !== undefined && /\.(mp4|mov|webm|mkv)$/.test(target)) {
        await writeFile(target, "x");
      }
    });
    const registry = await JobRegistry.open(createMemoryJobStore(), now);
    const response = await startAnimaticRender(
      {
        fs: nodeFileSystem,
        registry,
        renderer: { render: rendererRender },
        run,
        now,
        rendererReady: () => true,
        probeStep: async () => STEREO_STEP,
      },
      {
        root: seed.root,
        context: context(seed, version),
        brand: BRAND,
        includeBrand: true,
        geometry: GEOMETRY,
      },
    );

    expect(response.status).toBe(202);
    const body = response.body as AnimaticResponse;
    if (!("jobId" in body)) throw new Error("expected a job");
    await done(registry, body.jobId);
    const rendered = path.join(seed.root, "cache", "animatic", `${body.animaticId}.mp4`);
    expect((await readFile(rendered)).toString()).toBe("x");
  });
});
