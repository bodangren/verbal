import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { JobRegistry, createMemoryJobStore, nodeFileSystem } from "@verbal/core";
import { hashScriptSnapshot } from "@verbal/core/project-db";
import { STORYBOARD_SCHEMA_VERSION, type StoryboardDocument } from "@verbal/storyboard";
import type { MediaInfo } from "@verbal/media";
import { splitBeats } from "@verbal/takes";
import type { SlideManifest, SlideRenderRequest } from "@verbal/compose";
import { animaticIdFor, animaticSidecarFor, createStoryboardApi, startAnimaticRender } from "./storyboard-api";
import { createMediaFileApi } from "./media-file";
import { makeTestProject, type TestProject } from "./test-project";

vi.setConfig({ testTimeout: 30_000 });

const HASH = "a".repeat(64);
const MEDIA_HASH = "b".repeat(64);
const now = () => new Date("2026-11-20T00:00:00.000Z");
const GEOMETRY = { fps: 10, width: 160, height: 120 };
const MANIFEST: SlideManifest = {
  frames: 10,
  fps: 10,
  width: 160,
  height: 120,
  hasAlpha: true,
  pattern: "element-%02d.png",
};
/**
 * A fake slide renderer that writes the frames its manifest names, as the real
 * renderer does, so a cached slide passes the frame check on the next render.
 */
async function writeManifestFrames(
  request: SlideRenderRequest,
  options: { outputDirectory: string },
): Promise<SlideManifest> {
  const manifest = {
    ...MANIFEST,
    frames: Math.max(1, Math.round(request.durationSeconds * request.fps)),
    fps: request.fps,
    width: request.width,
    height: request.height,
  };
  await mkdir(options.outputDirectory, { recursive: true });
  for (let frame = 0; frame < manifest.frames; frame += 1) {
    await writeFile(
      path.join(options.outputDirectory, `element-${String(frame).padStart(2, "0")}.png`),
      "png",
    );
  }
  return manifest;
}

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
  probe?: (file: string) => Promise<MediaInfo>,
  sharedRegistry?: JobRegistry,
): Promise<{
  response: Awaited<ReturnType<typeof startAnimaticRender>>;
  registry: JobRegistry;
  rendererRender: ReturnType<typeof vi.fn>;
  run: ReturnType<typeof vi.fn>;
}> {
  const rendererRender = vi.fn(writeManifestFrames);
  const run = vi.fn(async (_command: string, args: readonly string[]) => {
    const target = args[args.length - 1];
    if (target !== undefined && /\.(mp4|mov|webm|mkv)$/.test(target)) {
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, "x");
    }
  });
  const registry = sharedRegistry ?? (await JobRegistry.open(createMemoryJobStore(), now));
  const effectiveProbe =
    probe ?? (async (): Promise<MediaInfo> => ({ ...STEREO_STEP, durationSeconds: await plannedDurationSeconds(seed, version) }));
  const response = await startAnimaticRender(
    {
      fs: nodeFileSystem,
      registry,
      renderer: { render: rendererRender },
      run,
      now,
      rendererReady: () => true,
      probeStep: async () => STEREO_STEP,
      probe: effectiveProbe,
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

/** The planned animatic duration: the preview plan's total frames per second. */
async function plannedDurationSeconds(seed: Seed, version: string): Promise<number> {
  const api = createStoryboardApi({ fs: nodeFileSystem });
  const previewed = await api.preview({
    root: seed.root,
    tier: "fast",
    version: 1,
    geometry: GEOMETRY,
    brand: BRAND,
    includeBrand: true,
    context: context(seed, version),
  });
  expect(previewed.status).toBe(200);
  const totalFrames = (previewed.body as { output: { totalFrames: number } }).output.totalFrames;
  return totalFrames / GEOMETRY.fps;
}

async function done(registry: JobRegistry, jobId: string): Promise<void> {
  await vi.waitFor(() => expect(registry.get(jobId)?.status).toBe("done"), {
    timeout: 20_000,
    interval: 10,
  });
}

/** Waits for the animatic sidecar the background writer stores after a render. */
async function sidecarReady(root: string, animaticId: string): Promise<void> {
  await vi.waitFor(
    async () => {
      await readFile(animaticSidecarFor(root, animaticId), "utf8");
    },
    { timeout: 20_000, interval: 10 },
  );
}

describe("storyboard animatic (V3-A02)", () => {
  it("keys the cached render on the preview sequence revision", () => {
    const inputs = {
      previewIdentity: "identity",
      brand: { title: "Title", outro: "" },
      musicSha256: "m1",
      includeBrand: true,
      geometry: { width: 1280, height: 720, fps: 30 },
      storyboardVersion: "v1",
      sequenceId: "seq_preview",
      revision: 0,
      preset: "web-h264",
      renderer: "1",
    } as unknown as Parameters<typeof animaticIdFor>[0];
    const idFor = (patch: Record<string, unknown>): string =>
      animaticIdFor({ ...inputs, ...patch } as unknown as Parameters<typeof animaticIdFor>[0]);

    expect(idFor({ revision: 1 })).not.toBe(animaticIdFor(inputs));
    expect(idFor({ sequenceId: "seq_other" })).not.toBe(animaticIdFor(inputs));
    expect(idFor({ musicSha256: "m2" })).not.toBe(animaticIdFor(inputs));
    expect(idFor({ musicSha256: null })).not.toBe(animaticIdFor(inputs));
    expect(idFor({ preset: "other" })).not.toBe(animaticIdFor(inputs));
    expect(idFor({ renderer: "2" })).not.toBe(animaticIdFor(inputs));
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
    const planned = await plannedDurationSeconds(seed, version);
    const probe = async (): Promise<MediaInfo> => ({ ...STEREO_STEP, durationSeconds: planned });

    const first = await runAnimatic(seed, version, {}, probe);
    expect(first.response.status).toBe(202);
    const firstBody = first.response.body as AnimaticResponse;
    if (!("jobId" in firstBody)) throw new Error("expected a job");
    await done(first.registry, firstBody.jobId);
    await sidecarReady(seed.root, firstBody.animaticId);
    expect(first.registry.list()).toHaveLength(1);

    const second = await runAnimatic(seed, version, {}, probe);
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

  it("renders a new file when the music bed bytes change under the same path", async () => {
    const seed = seedPreview();
    const version = await save(seed.root, document(seed));
    const musicPath = path.join(seed.root, "assets", "music.mp3");
    await mkdir(path.dirname(musicPath), { recursive: true });
    await writeFile(musicPath, "music take one, a longer bed");
    const brandWithMusic = { ...BRAND, music: { assetPath: "assets/music.mp3", volume: 0.25 } };

    const first = await runAnimatic(seed, version, { brand: brandWithMusic });
    expect(first.response.status).toBe(202);
    const firstBody = first.response.body as AnimaticResponse;
    if (!("jobId" in firstBody)) throw new Error("expected a job");
    await done(first.registry, firstBody.jobId);

    await writeFile(musicPath, "music take two, different bytes!!");
    const second = await runAnimatic(seed, version, { brand: brandWithMusic });
    expect(second.response.status).toBe(202);
    const secondBody = second.response.body as AnimaticResponse;
    if (!("jobId" in secondBody)) throw new Error("expected a new render");
    expect(secondBody.animaticId).not.toBe(firstBody.animaticId);
    await done(second.registry, secondBody.jobId);
  });

  it("re-renders a truncated cached file or a missing sidecar", async () => {
    const seed = seedPreview();
    const version = await save(seed.root, document(seed));
    const planned = await plannedDurationSeconds(seed, version);
    const probe = async (file: string): Promise<MediaInfo> => ({
      ...STEREO_STEP,
      durationSeconds: (await readFile(file)).toString() === "x" ? planned : 0.05,
    });

    const first = await runAnimatic(seed, version, {}, probe);
    expect(first.response.status).toBe(202);
    const firstBody = first.response.body as AnimaticResponse;
    if (!("jobId" in firstBody)) throw new Error("expected a job");
    await done(first.registry, firstBody.jobId);
    await sidecarReady(seed.root, firstBody.animaticId);

    const cached = path.join(seed.root, "cache", "animatic", `${firstBody.animaticId}.mp4`);
    await writeFile(cached, "y");
    const truncated = await runAnimatic(seed, version, {}, probe);
    expect(truncated.response.status).toBe(202);

    await writeFile(cached, "x");
    await rm(path.join(seed.root, "cache", "animatic", `${firstBody.animaticId}.json`), {
      force: true,
    });
    const missing = await runAnimatic(seed, version, {}, probe);
    expect(missing.response.status).toBe(202);
  });

  it("fails an off-plan render without serving or reusing its file", async () => {
    const seed = seedPreview();
    const version = await save(seed.root, document(seed));
    const probe = async (): Promise<MediaInfo> => ({ ...STEREO_STEP, durationSeconds: 60 });

    const first = await runAnimatic(seed, version, {}, probe);
    expect(first.response.status).toBe(202);
    const firstBody = first.response.body as AnimaticResponse;
    if (!("jobId" in firstBody)) throw new Error("expected a job");
    await vi.waitFor(() => expect(first.registry.get(firstBody.jobId)?.status).toBe("failed"), {
      timeout: 20_000,
      interval: 10,
    });
    expect(first.registry.get(firstBody.jobId)?.error).toMatch(/animatic-off-plan/);

    // The off-plan file is removed, so it is never served...
    await expect(
      createMediaFileApi().resolveAnimatic(seed.root, firstBody.animaticId),
    ).rejects.toThrow(/unknown animatic/i);

    // ...and never reused.
    const second = await runAnimatic(seed, version, {}, probe);
    expect(second.response.status).toBe(202);
  });

  it("joins a running render with identical inputs instead of starting a second job", async () => {
    const seed = seedPreview();
    const version = await save(seed.root, document(seed));
    const planned = await plannedDurationSeconds(seed, version);
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const probe = async (): Promise<MediaInfo> => {
      await gate;
      return { ...STEREO_STEP, durationSeconds: planned };
    };
    const registry = await JobRegistry.open(createMemoryJobStore(), now);

    const first = await runAnimatic(seed, version, {}, probe, registry);
    const firstBody = first.response.body as AnimaticResponse;
    if (!("jobId" in firstBody)) throw new Error("expected a job");
    const second = await runAnimatic(seed, version, {}, probe, registry);

    expect(second.response.status).toBe(202);
    expect(second.response.body).toEqual({ jobId: firstBody.jobId, animaticId: firstBody.animaticId });
    expect(registry.list()).toHaveLength(1);
    release();
    await done(registry, firstBody.jobId);
  });

  it("shares one job between simultaneous first requests with identical inputs", async () => {
    const seed = seedPreview();
    const version = await save(seed.root, document(seed));
    const registry = await JobRegistry.open(createMemoryJobStore(), now);

    const [first, second] = await Promise.all([
      runAnimatic(seed, version, {}, undefined, registry),
      runAnimatic(seed, version, {}, undefined, registry),
    ]);

    const firstBody = first.response.body as AnimaticResponse;
    if (!("jobId" in firstBody)) throw new Error("expected a job");
    expect(second.response.body).toEqual(firstBody);
    expect(registry.list()).toHaveLength(1);
    await done(registry, firstBody.jobId);
  });

  it("reports the published cache file, not the private render, in the job and provenance", async () => {
    const seed = seedPreview();
    const version = await save(seed.root, document(seed));
    const { response, registry } = await runAnimatic(seed, version);
    const body = response.body as AnimaticResponse;
    if (!("jobId" in body)) throw new Error("expected a job");
    await done(registry, body.jobId);

    const published = path.join(seed.root, "cache", "animatic", `${body.animaticId}.mp4`);
    expect(registry.get(body.jobId)?.result).toMatchObject({
      outputPath: published,
      manifestPath: `${published}.provenance.json`,
    });
    const manifest = JSON.parse(await readFile(`${published}.provenance.json`, "utf8")) as {
      outputPath?: string;
    };
    expect(manifest.outputPath).toBe(published);
  });

  it("keeps a valid cached render when a later render of the same key fails", async () => {
    const seed = seedPreview();
    const version = await save(seed.root, document(seed));
    const planned = await plannedDurationSeconds(seed, version);

    const first = await runAnimatic(seed, version, {}, async () => ({
      ...STEREO_STEP,
      durationSeconds: planned,
    }));
    const firstBody = first.response.body as AnimaticResponse;
    if (!("jobId" in firstBody)) throw new Error("expected a job");
    await done(first.registry, firstBody.jobId);
    await sidecarReady(seed.root, firstBody.animaticId);
    // Without its sidecar the cache is not fresh, so the next request renders.
    await rm(path.join(seed.root, "cache", "animatic", `${firstBody.animaticId}.json`));

    const second = await runAnimatic(seed, version, {}, async () => ({
      ...STEREO_STEP,
      durationSeconds: 60,
    }));
    const secondBody = second.response.body as AnimaticResponse;
    if (!("jobId" in secondBody)) throw new Error("expected a job");
    await vi.waitFor(() => expect(second.registry.get(secondBody.jobId)?.status).toBe("failed"), {
      timeout: 20_000,
      interval: 10,
    });

    const kept = await createMediaFileApi().resolveAnimatic(seed.root, firstBody.animaticId);
    expect((await readFile(kept.path)).toString()).toBe("x");
    const leftovers = (await readdir(path.join(seed.root, "cache", "animatic"))).filter((name) =>
      name.includes(".render.mp4"),
    );
    expect(leftovers).toEqual([]);
  });

  it("fails a render the probe cannot read and removes its file", async () => {
    const seed = seedPreview();
    const version = await save(seed.root, document(seed));
    const probe = async (): Promise<MediaInfo> => {
      throw new Error("ffprobe failed");
    };

    const first = await runAnimatic(seed, version, {}, probe);
    expect(first.response.status).toBe(202);
    const firstBody = first.response.body as AnimaticResponse;
    if (!("jobId" in firstBody)) throw new Error("expected a job");
    await vi.waitFor(() => expect(first.registry.get(firstBody.jobId)?.status).toBe("failed"), {
      timeout: 20_000,
      interval: 10,
    });
    expect(first.registry.get(firstBody.jobId)?.error).toMatch(/animatic-off-plan/);
    await expect(
      createMediaFileApi().resolveAnimatic(seed.root, firstBody.animaticId),
    ).rejects.toThrow(/unknown animatic/i);
  });

  it("does not read a symlinked sidecar that points outside the project", async () => {
    const seed = seedPreview();
    const version = await save(seed.root, document(seed));
    const planned = await plannedDurationSeconds(seed, version);
    const probe = async (): Promise<MediaInfo> => ({ ...STEREO_STEP, durationSeconds: planned });

    const first = await runAnimatic(seed, version, {}, probe);
    expect(first.response.status).toBe(202);
    const firstBody = first.response.body as AnimaticResponse;
    if (!("jobId" in firstBody)) throw new Error("expected a job");
    await done(first.registry, firstBody.jobId);
    await sidecarReady(seed.root, firstBody.animaticId);

    // Replace the sidecar with a link to an identical copy outside the project.
    const outside = await mkdtemp(path.join(tmpdir(), "verbal-animatic-outside-"));
    try {
      const sidecarPath = animaticSidecarFor(seed.root, firstBody.animaticId);
      const content = await readFile(sidecarPath, "utf8");
      const target = path.join(outside, "sidecar.json");
      await writeFile(target, content);
      await rm(sidecarPath);
      await symlink(target, sidecarPath);

      const second = await runAnimatic(seed, version, {}, probe);
      expect(second.response.status).toBe(202);
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });

  it("refuses a symlinked cache before creating anything outside the project", async () => {
    const seed = seedPreview();
    const version = await save(seed.root, document(seed));
    const outside = await mkdtemp(path.join(tmpdir(), "verbal-animatic-outside-"));
    try {
      await rm(path.join(seed.root, "cache"), { recursive: true, force: true });
      await symlink(outside, path.join(seed.root, "cache"));

      const { response } = await runAnimatic(seed, version);
      expect(response.status).toBe(409);
      expect(response.body).toMatchObject({ code: "animatic-cache-invalid" });
      expect(await readdir(outside)).toEqual([]);
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });

  it("refuses to render when the animatic cache is a symlink", async () => {
    const seed = seedPreview();
    const version = await save(seed.root, document(seed));
    const outside = await mkdtemp(path.join(tmpdir(), "verbal-animatic-outside-"));
    try {
      await rm(path.join(seed.root, "cache"), { recursive: true, force: true });
      await symlink(outside, path.join(seed.root, "cache"));

      const { response } = await runAnimatic(seed, version);
      expect(response.status).toBe(409);
      expect(response.body).toMatchObject({ code: "animatic-cache-invalid" });
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });

  it("creates the animatic cache directory before the job writes", async () => {
    const seed = seedPreview();
    const version = await save(seed.root, document(seed));
    const planned = await plannedDurationSeconds(seed, version);
    const rendererRender = vi.fn(writeManifestFrames);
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
        probe: async () => ({ ...STEREO_STEP, durationSeconds: planned }),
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
