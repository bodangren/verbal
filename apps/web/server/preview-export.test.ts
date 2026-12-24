import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { JobRegistry, createMemoryJobStore, nodeFileSystem } from "@verbal/core";
import { hashScriptSnapshot, ProjectDb } from "@verbal/core/project-db";
import { STORYBOARD_SCHEMA_VERSION, type StoryboardDocument } from "@verbal/storyboard";
import { isVerbalProvenance } from "@verbal/compose";
import type { MediaInfo } from "@verbal/media";
import { splitBeats } from "@verbal/takes";
import { createStoryboardApi, startStoryboardExport } from "./storyboard-api";
import { makeTestProject, sampleWords, type TestProject } from "./test-project";

const HASH = "a".repeat(64);
const MEDIA_HASH = "b".repeat(64);
const now = () => new Date("2026-11-20T00:00:00.000Z");
const CARD_LABEL = "PREVIEW — synthetic voice";
const GEOMETRY = { fps: 10, width: 160, height: 120 };
const BRAND = {
  title: { text: "Title" },
  outro: { text: "Outro" },
  contact: { name: "Daniel" },
  lowerThird: { name: "" },
  loudnessLufs: -16,
};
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

vi.setConfig({ testTimeout: 30_000 });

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
      words: sampleWords(script.split(" "), 0),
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

function document(seed: Seed, patch: Record<string, unknown> = {}): StoryboardDocument {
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
        visual: "slide",
        layer: "full-frame",
        template: "title",
        props: {},
        ...patch,
      },
    ],
  };
}

async function save(root: string, doc: StoryboardDocument): Promise<string> {
  await writeFile(path.join(root, "storyboard.json"), JSON.stringify(doc));
  const loaded = await createStoryboardApi({ fs: nodeFileSystem }).load({ root });
  return (loaded.body as { version: string }).version;
}

function context(seed: Seed, storyboardVersion: string) {
  return {
    kind: "preview" as const,
    sourceId: seed.sourceId,
    sequenceId: seed.sequenceId,
    revision: 0,
    transcriptVersion: 1,
    scriptRevision: seed.scriptRevision,
    storyboardVersion,
  };
}

async function runExport(
  seed: Seed,
  version: string,
  options: { includeBrand?: boolean; ctx?: Record<string, unknown> } = {},
) {
  const rendererRender = vi.fn(async () => MANIFEST);
  // The fake ffmpeg writes its last argument, so the atomic rename finds a file.
  const run = vi.fn(async (_command: string, args: readonly string[]) => {
    const target = args[args.length - 1];
    if (target !== undefined && /\.(mp4|mov|webm|mkv)$/.test(target)) {
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, "x");
    }
  });
  const registry = await JobRegistry.open(createMemoryJobStore(), now);
  const outputPath = path.join(seed.root, "exports", "recording.mp4");
  // Task S8b: the check of the rendered file reads the duration of the plan.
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
          frameCount: Math.round(planned.seconds * GEOMETRY.fps),
        }),
      },
    },
    {
      root: seed.root,
      outputPath,
      brand: BRAND,
      geometry: GEOMETRY,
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
  return { response, registry, rendererRender, run, outputPath };
}

function stepsFrom(run: ReturnType<typeof vi.fn>): string[][] {
  return run.mock.calls.map((call) => call[1] as string[]);
}

async function done(registry: JobRegistry, jobId: string): Promise<void> {
  await vi.waitFor(() => expect(registry.get(jobId)?.status).toBe("done"), {
    timeout: 20_000,
    interval: 10,
  });
}

describe("preview export with the PREVIEW card (Red: V3-3)", () => {
  it("starts a job with the card first and a distinct preview output name", async () => {
    const seed = seedPreview();
    const version = await save(seed.root, document(seed));
    const { response, registry, outputPath, run } = await runExport(seed, version);
    expect(response.status).toBe(202);
    const jobId = (response.body as { id: string }).id;
    await done(registry, jobId);

    expect(path.basename(outputPath)).toBe("recording.mp4");
    const result = registry.get(jobId)?.result as { outputPath: string } | undefined;
    expect(path.dirname(result?.outputPath ?? "")).toBe(path.dirname(outputPath));
    expect(path.basename(result?.outputPath ?? "")).toMatch(/^preview-[0-9a-f]{8}\.mp4$/);

    const filters = stepsFrom(run).filter((args) => args.includes("-filter_complex"));
    expect(filters.length).toBeGreaterThan(0);
    expect(stepsFrom(run).length).toBeGreaterThan(3);
  });

  it("renders the PREVIEW card label in the first step", async () => {
    const seed = seedPreview();
    const version = await save(seed.root, document(seed));
    const { registry, rendererRender } = await runExport(seed, version);
    const jobId = (registry.list()[0] as { id: string }).id;
    await done(registry, jobId);

    const titles = rendererRender.mock.calls.map((call) => ((call as unknown[])[0] as { props: { title?: string } }).props?.title);
    expect(titles[0]).toBe(CARD_LABEL);
    expect(titles).toContain("Title");
    expect(titles).toContain("Outro");
  });

  it("keeps the card and drops brand cards when includeBrand is false", async () => {
    const seed = seedPreview();
    const version = await save(seed.root, document(seed));
    const { registry, rendererRender } = await runExport(seed, version, { includeBrand: false });
    await done(registry, (registry.list()[0] as { id: string }).id);

    const titles = rendererRender.mock.calls.map((call) => ((call as unknown[])[0] as { props: { title?: string } }).props?.title);
    expect(titles[0]).toBe(CARD_LABEL);
    expect(titles).not.toContain("Title");
    expect(titles).not.toContain("Outro");
  });

  it("writes the PREVIEW label and context into provenance", async () => {
    const seed = seedPreview();
    const version = await save(seed.root, document(seed));
    const { registry } = await runExport(seed, version);
    await done(registry, (registry.list()[0] as { id: string }).id);

    const manifestPath = path.join(seed.root, "exports", `preview-${seed.sourceId.slice(4, 12)}.mp4.provenance.json`);
    const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
    expect(manifest.preview).toBe(true);
    expect(manifest.previewLabel).toBe(CARD_LABEL);
    expect(manifest.previewContext).toMatchObject({
      sourceId: seed.sourceId,
      scriptRevision: seed.scriptRevision,
      pointerIdentity: HASH,
      storyboardVersion: version,
    });
    expect(isVerbalProvenance(await readFile(manifestPath, "utf8"))).toBe(true);
  });

  it("renders a talk scene as the camera placeholder", async () => {
    const seed = seedPreview();
    const version = await save(seed.root, document(seed, { visual: "talk", layer: "full-frame" }));
    const { registry, rendererRender } = await runExport(seed, version);
    await done(registry, (registry.list()[0] as { id: string }).id);

    const titles = rendererRender.mock.calls.map((call) => ((call as unknown[])[0] as { props: { title?: string } }).props?.title);
    expect(titles).toContain("Camera: Hello world");
  });

  it("renders a disabled slide as the camera placeholder", async () => {
    const seed = seedPreview();
    const version = await save(
      seed.root,
      document(seed, { visual: "slide", layer: "speaker-inset", template: "title", disabled: true }),
    );
    const { registry, rendererRender } = await runExport(seed, version);
    await done(registry, (registry.list()[0] as { id: string }).id);

    const titles = rendererRender.mock.calls.map((call) => ((call as unknown[])[0] as { props: { title?: string } }).props?.title);
    expect(titles).toContain("Camera: Hello world");
  });

  it("renders an inset scene full-frame", async () => {
    const seed = seedPreview();
    const version = await save(seed.root, document(seed, { layer: "speaker-inset" }));
    const { registry, run } = await runExport(seed, version);
    await done(registry, (registry.list()[0] as { id: string }).id);

    const allArgs = stepsFrom(run).map((args) => args.join(" ")).join("\n");
    expect(allArgs).not.toContain("chromakey");
  });

  it("refuses an unresolved beat anchor", async () => {
    const seed = seedPreview();
    const doc = document(seed);
    const scenes = doc.scenes.map((scene) => ({
      ...scene,
      anchor: { ...scene.anchor, scriptRevision: "f".repeat(64) },
    }));
    const version = await save(seed.root, { ...doc, scenes });
    const { response } = await runExport(seed, version);
    expect(response.status).toBe(422);
    expect(response.body).toMatchObject({ code: "unresolved-anchor" });
  });

  it("needs a storyboardVersion on a preview context", async () => {
    const seed = seedPreview();
    const version = await save(seed.root, document(seed));
    const without: Record<string, unknown> = { ...context(seed, version) };
    delete without.storyboardVersion;
    const { response } = await runExport(seed, version, { ctx: without });
    expect(response.status).toBe(422);
    expect(response.body).toMatchObject({ code: "storyboard-version-required" });
  });

  it("answers 404 no-preview when the project has no pointer", async () => {
    const project = makeTestProject();
    projects.push(project);
    const root = project.root;
    await save(root, document({ ...seedPreview(), root } as Seed));
    const db = ProjectDb.open(root);
    const view = db.view();
    db.close();
    const registry = await JobRegistry.open(createMemoryJobStore(), now);
    const response = await startStoryboardExport(
      {
        fs: nodeFileSystem,
        registry,
        renderer: { render: vi.fn(async () => MANIFEST) },
        run: vi.fn(),
        now,
        rendererReady: () => true,
      },
      {
        root,
        outputPath: path.join(root, "exports", "final.mp4"),
        brand: BRAND,
        geometry: GEOMETRY,
        sequenceId: view.sequenceId ?? "missing",
        revision: 0,
        context: {
          kind: "preview",
          sourceId: "src_missing",
          sequenceId: view.sequenceId ?? "missing",
          revision: 0,
          transcriptVersion: 1,
          scriptRevision: HASH,
          storyboardVersion: HASH,
        },
      },
    );
    expect(response.status).toBe(404);
    expect(response.body).toMatchObject({ code: "no-preview" });
  });

  it("leaves a recording provenance without preview fields", async () => {
    const project = makeTestProject({
      media: { fileName: "take.mp4", durationSeconds: 5, hasVideo: true, hasAudio: true },
      words: sampleWords(["Hello", "world"], 0),
    });
    projects.push(project);
    const doc: StoryboardDocument = {
      schemaVersion: STORYBOARD_SCHEMA_VERSION,
      scenes: [
        {
          id: "s1",
          anchor: {
            kind: "words",
            sourceId: "",
            transcriptVersion: 0,
            startWordId: "w0",
            endWordId: "w1",
          },
          visual: "slide",
          layer: "full-frame",
          template: "title",
          props: {},
        },
      ],
    };
    const version = await save(project.root, doc);
    const outputPath = path.join(project.root, "exports", "final.mp4");
    const registry = await JobRegistry.open(createMemoryJobStore(), now);
    const planned = { seconds: 0 };
    const response = await startStoryboardExport(
      {
        fs: nodeFileSystem,
        registry,
        renderer: { render: vi.fn(async () => MANIFEST) },
        run: vi.fn(async (_command: string, args: readonly string[]) => {
          const target = args[args.length - 1];
          if (target !== undefined && /\.mp4$/.test(target)) {
            await mkdir(path.dirname(target), { recursive: true });
            await writeFile(target, "x");
          }
        }),
        now,
        rendererReady: () => true,
        probe: async () => ({
          durationSeconds: 5,
          formatName: "mov",
          sizeBytes: 1,
          streams: [
            { index: 0, kind: "video", codec: "mpeg4", frameRate: 10, durationSeconds: 5 },
            { index: 1, kind: "audio", codec: "aac", sampleRate: 48_000, channels: 2 },
          ],
        }),
        probeStep: async () => STEREO_STEP,
        ...{
          probeOutput: async () => ({
            durationSeconds: planned.seconds,
            videoSeconds: planned.seconds,
            frameCount: Math.round(planned.seconds * GEOMETRY.fps),
          }),
        },
      },
      {
        root: project.root,
        outputPath,
        brand: BRAND,
        geometry: GEOMETRY,
        sequenceId: project.sequenceId!,
        revision: 0,
        context: {
          kind: "recording",
          sourceId: project.sourceId!,
          sequenceId: project.sequenceId!,
          revision: 0,
          transcriptVersion: 1,
          scriptRevision: HASH,
          storyboardVersion: version,
        },
      },
      {
        onPlanned: (durationSeconds) => {
          planned.seconds = durationSeconds;
        },
      },
    );
    expect(response.status).toBe(202);
    await done(registry, (response.body as { id: string }).id);
    const manifest = JSON.parse(await readFile(`${outputPath}.provenance.json`, "utf8"));
    expect(manifest.preview).toBeUndefined();
    expect(manifest.previewLabel).toBeUndefined();
    expect(manifest.previewContext).toBeUndefined();
  });
});

describe("preview output naming (V3-B03)", () => {
  async function runWithBody(
    root: string,
    outputPath: string,
    ctx: Record<string, unknown>,
    sequenceId: string,
    extraBody: Record<string, unknown> = {},
  ) {
    const run = vi.fn(async (_command: string, args: readonly string[]) => {
      const target = args[args.length - 1];
      if (target !== undefined && /\.mp4$/.test(target)) {
        await mkdir(path.dirname(target), { recursive: true });
        await writeFile(target, "x");
      }
    });
    const registry = await JobRegistry.open(createMemoryJobStore(), now);
    const planned = { seconds: 0 };
    const response = await startStoryboardExport(
      {
        fs: nodeFileSystem,
        registry,
        renderer: { render: vi.fn(async () => MANIFEST) },
        run,
        now,
        rendererReady: () => true,
        probeStep: async () => STEREO_STEP,
        ...{
          probeOutput: async () => ({
            durationSeconds: planned.seconds,
            videoSeconds: planned.seconds,
            frameCount: Math.round(planned.seconds * GEOMETRY.fps),
          }),
        },
      },
      {
        root,
        outputPath,
        brand: BRAND,
        geometry: GEOMETRY,
        context: ctx,
        sequenceId,
        revision: 0,
        ...extraBody,
      },
      {
        onPlanned: (durationSeconds) => {
          planned.seconds = durationSeconds;
        },
      },
    );
    return { response, registry };
  }

  it("ignores keepOutputName from the public body for preview exports", async () => {
    const seed = seedPreview();
    const version = await save(seed.root, document(seed));
    const outputPath = path.join(seed.root, "exports", "recording.mp4");
    const { response, registry } = await runWithBody(
      seed.root,
      outputPath,
      context(seed, version),
      seed.sequenceId,
      { keepOutputName: true },
    );
    expect(response.status).toBe(202);
    const jobId = (response.body as { id: string }).id;
    await done(registry, jobId);
    const result = registry.get(jobId)?.result as { outputPath: string };
    expect(path.dirname(result.outputPath)).toBe(path.dirname(outputPath));
    expect(path.basename(result.outputPath)).toMatch(/^preview-[0-9a-f]{8}\.mp4$/);
  });

  it("leaves a recording export name unchanged by keepOutputName", async () => {
    const project = makeTestProject({
      media: { fileName: "take.mp4", durationSeconds: 5, hasVideo: true, hasAudio: true },
      words: sampleWords(["Hello", "world"], 0),
    });
    projects.push(project);
    const doc: StoryboardDocument = {
      schemaVersion: STORYBOARD_SCHEMA_VERSION,
      scenes: [
        {
          id: "s1",
          anchor: {
            kind: "words",
            sourceId: "",
            transcriptVersion: 0,
            startWordId: "w0",
            endWordId: "w1",
          },
          visual: "slide",
          layer: "full-frame",
          template: "title",
          props: {},
        },
      ],
    };
    const version = await save(project.root, doc);
    const outputPath = path.join(project.root, "exports", "final.mp4");
    const { response, registry } = await runWithBody(
      project.root,
      outputPath,
      {
        kind: "recording",
        sourceId: project.sourceId!,
        sequenceId: project.sequenceId!,
        revision: 0,
        transcriptVersion: 1,
        scriptRevision: HASH,
        storyboardVersion: version,
      },
      project.sequenceId!,
      { keepOutputName: true },
    );
    expect(response.status).toBe(202);
    const jobId = (response.body as { id: string }).id;
    await done(registry, jobId);
    const result = registry.get(jobId)?.result as { outputPath: string };
    expect(result.outputPath).toBe(outputPath);
  });

  it("never writes its provenance file over a recording of the project", async () => {
    const seed = seedPreview();
    const version = await save(seed.root, document(seed));
    const written = path.join(seed.root, "exports", `preview-${seed.sourceId.slice(4, 12)}.mp4`);
    const recording = `${written}.provenance.json`;
    await mkdir(path.dirname(written), { recursive: true });
    await writeFile(recording, "a recording");
    const db = ProjectDb.open(seed.root);
    try {
      db.addSource(
        {
          contentHash: "c".repeat(64),
          path: recording,
          mode: "external",
          sizeBytes: 11,
          mtimeMs: 0,
          durationSeconds: 5,
          hasVideo: true,
          hasAudio: true,
        },
        undefined,
        { activate: false },
      );
    } finally {
      db.close();
    }

    const { response, registry } = await runWithBody(
      seed.root,
      path.join(seed.root, "exports", "recording.mp4"),
      context(seed, version),
      seed.sequenceId,
    );

    expect(response).toEqual({
      status: 400,
      body: { error: "This file is a recording of this project. Choose another name." },
    });
    expect(registry.list()).toEqual([]);
    expect(await readFile(recording, "utf8")).toBe("a recording");
  });

  it("refuses to replace an existing preview destination without replaceToken (S8a)", async () => {
    const seed = seedPreview();
    const version = await save(seed.root, document(seed));
    const outputPath = path.join(seed.root, "exports", "recording.mp4");
    const effective = path.join(seed.root, "exports", `preview-${seed.sourceId.slice(4, 12)}.mp4`);
    await mkdir(path.dirname(effective), { recursive: true });
    await writeFile(effective, "old-bytes");

    const { response, registry } = await runWithBody(
      seed.root,
      outputPath,
      context(seed, version),
      seed.sequenceId,
    );

    expect(response.status, JSON.stringify(response.body)).toBe(409);
    const body = response.body as Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual(["code", "error", "outputPath", "token"]);
    expect(body.code).toBe("destination-exists");
    expect(body.outputPath).toBe(effective);
    expect(typeof body.error).toBe("string");
    expect(String(body.error).toLowerCase()).not.toContain("already exists");
    expect(typeof body.token).toBe("string");
    expect((body.token as string).length).toBeGreaterThan(0);
    expect(registry.list()).toEqual([]);
    expect(await readFile(effective, "utf8")).toBe("old-bytes");
  });
});
