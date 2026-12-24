import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { JobRegistry, createMemoryJobStore, nodeFileSystem } from "@verbal/core";
import { hashScriptSnapshot } from "@verbal/core/project-db";
import { STORYBOARD_SCHEMA_VERSION, type StoryboardDocument } from "@verbal/storyboard";
import type { MediaInfo } from "@verbal/media";
import { splitBeats } from "@verbal/takes";
import { createStoryboardApi, startStoryboardExport } from "./storyboard-api";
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
const CUSTOM_BRAND = {
  title: { text: "My Title" },
  outro: { text: "See you" },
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

/** A project with a script, a voice, and a published preview pointer. No media, no takes. */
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

async function runExport(
  seed: Seed,
  version: string,
  options: {
    includeBrand?: boolean;
    brand?: unknown;
    ctx?: Record<string, unknown>;
    geometry?: { fps: number; width: number; height: number };
  } = {},
) {
  const rendererRender = vi.fn(async () => MANIFEST);
  const run = vi.fn(async (_command: string, args: readonly string[]) => {
    const target = args[args.length - 1];
    if (target !== undefined && /\.(mp4|mov|webm|mkv)$/.test(target)) {
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, "x");
    }
  });
  const registry = await JobRegistry.open(createMemoryJobStore(), now);
  // Task S8b: the check of the rendered file reads the duration of the plan.
  const geometry = options.geometry ?? GEOMETRY;
  const planned = { seconds: 0 };
  const response = await startStoryboardExport(
    {
      fs: nodeFileSystem,
      registry,
      renderer: { render: rendererRender },
      run,
      now,
      rendererReady: () => true,
      probeStep: async () => STEREO_STEP,
      ...{
        probeOutput: async () => ({
          durationSeconds: planned.seconds,
          videoSeconds: planned.seconds,
          frameCount: Math.round(planned.seconds * geometry.fps),
        }),
      },
    },
    {
      root: seed.root,
      outputPath: path.join(seed.root, "exports", "recording.mp4"),
      brand: options.brand ?? {
        title: { text: "Title" },
        outro: { text: "Outro" },
        contact: { name: "Daniel" },
        lowerThird: { name: "" },
        loudnessLufs: -16,
      },
      geometry,
      includeBrand: options.includeBrand,
      context: options.ctx ?? context(seed, version),
      sequenceId: seed.sequenceId,
      revision: 0,
    },
    {
      onPlanned: (durationSeconds) => {
        planned.seconds = durationSeconds;
      },
    },
  );
  return { response, registry, rendererRender, run };
}

function renderedDurations(rendererRender: ReturnType<typeof vi.fn>): number[] {
  return rendererRender.mock.calls.map(
    (call) => ((call as unknown[])[0] as { durationSeconds: number }).durationSeconds,
  );
}

async function done(registry: JobRegistry, jobId: string): Promise<void> {
  await vi.waitFor(() => expect(registry.get(jobId)?.status).toBe("done"), {
    timeout: 20_000,
    interval: 10,
  });
}

describe("preview brand parity (V3-A03)", () => {
  it("plans the same complete frame count that the export renders, with a custom brand", async () => {
    const seed = seedPreview();
    const version = await save(seed.root, document(seed));
    const api = createStoryboardApi({ fs: nodeFileSystem });

    const previewed = await api.preview({
      root: seed.root,
      tier: "fast",
      version: 1,
      geometry: GEOMETRY,
      brand: CUSTOM_BRAND,
      includeBrand: true,
      context: context(seed, version),
    });
    expect(previewed.status).toBe(200);
    const previewedTotal = (previewed.body as { output: { totalFrames: number } }).output.totalFrames;

    const { response, registry, rendererRender } = await runExport(seed, version, {
      brand: CUSTOM_BRAND,
      includeBrand: true,
    });
    expect(response.status).toBe(202);
    await done(registry, (registry.list()[0] as { id: string }).id);

    const titles = rendererRender.mock.calls.map(
      (call) => ((call as unknown[])[0] as { props: { title?: string } }).props?.title,
    );
    expect(titles).toContain("My Title");
    expect(titles).toContain("See you");
    expect(Math.round(renderedDurations(rendererRender).reduce((sum, d) => sum + d, 0) * GEOMETRY.fps)).toBe(
      previewedTotal,
    );
  });

  it("plans the same complete frame count when the brand cards are excluded", async () => {
    const seed = seedPreview();
    const version = await save(seed.root, document(seed));
    const api = createStoryboardApi({ fs: nodeFileSystem });

    const previewed = await api.preview({
      root: seed.root,
      tier: "fast",
      version: 1,
      geometry: GEOMETRY,
      brand: CUSTOM_BRAND,
      includeBrand: false,
      context: context(seed, version),
    });
    expect(previewed.status).toBe(200);
    const previewedTotal = (previewed.body as { output: { totalFrames: number } }).output.totalFrames;

    const { registry, rendererRender } = await runExport(seed, version, {
      brand: CUSTOM_BRAND,
      includeBrand: false,
    });
    await done(registry, (registry.list()[0] as { id: string }).id);

    const titles = rendererRender.mock.calls.map(
      (call) => ((call as unknown[])[0] as { props: { title?: string } }).props?.title,
    );
    expect(titles).not.toContain("My Title");
    expect(titles).not.toContain("See you");
    expect(Math.round(renderedDurations(rendererRender).reduce((sum, d) => sum + d, 0) * GEOMETRY.fps)).toBe(
      previewedTotal,
    );
  });

  it("keeps the default brand when the request names none", async () => {
    const seed = seedPreview();
    const version = await save(seed.root, document(seed));
    const api = createStoryboardApi({ fs: nodeFileSystem });

    const response = await api.preview({
      root: seed.root,
      tier: "fast",
      version: 1,
      geometry: GEOMETRY,
      context: context(seed, version),
    });

    expect(response.status).toBe(200);
    expect((response.body as { output: { steps: unknown[] } }).output.steps.length).toBeGreaterThan(0);
  });
});

describe("preview and export without a recording (V3-A01)", () => {
  it("reads the synthetic plan with output for a project with no media and no transcript", async () => {
    const seed = seedPreview();
    const version = await save(seed.root, document(seed));
    const api = createStoryboardApi({ fs: nodeFileSystem });

    const response = await api.preview({
      root: seed.root,
      tier: "fast",
      version: 1,
      geometry: GEOMETRY,
      context: context(seed, version),
    });

    expect(response.status).toBe(200);
    const body = response.body as {
      output: { steps: { kind: string; id: string }[] };
      scenes: { placeholderText?: string }[];
    };
    expect(body.output.steps[0]).toMatchObject({ kind: "preview-card", id: "preview" });
    expect(body.scenes[0]?.placeholderText).toBe("Camera: Hello world");
  });

  it("starts the preview export for a project with no media and no transcript", async () => {
    const seed = seedPreview();
    const version = await save(seed.root, document(seed));

    const { response, registry } = await runExport(seed, version);
    expect(response.status).toBe(202);
    await done(registry, (response.body as { id: string }).id);

    const result = registry.get((response.body as { id: string }).id)?.result as {
      outputPath?: string;
    } | null;
    expect(result?.outputPath ?? "").toContain(`preview-`);
  });
});
