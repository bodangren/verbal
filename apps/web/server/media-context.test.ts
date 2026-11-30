import { readFile, writeFile } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { JobRegistry, createMemoryJobStore, nodeFileSystem, type FileSystem } from "@verbal/core";
import { hashScriptSnapshot } from "@verbal/core/project-db";
import { STORYBOARD_SCHEMA_VERSION, type StoryboardDocument } from "@verbal/storyboard";
import { splitBeats } from "@verbal/takes";
import { createCommentsApi } from "./comments-api";
import { createResolveApi } from "./resolve-api";
import {
  createStoryboardApi,
  readProjectSequence,
  startStoryboardExport,
  storyboardVersion,
} from "./storyboard-api";
import { makeTestProject, sampleWords, type TestProject } from "./test-project";

const HASH = "a".repeat(64);
const MEDIA_HASH = "b".repeat(64);
const now = () => new Date("2026-11-20T00:00:00.000Z");

const projects: TestProject[] = [];

afterEach(() => {
  while (projects.length > 0) {
    projects.pop()?.cleanup();
  }
  vi.restoreAllMocks();
});

function newProject(options: Parameters<typeof makeTestProject>[0] = {}) {
  const project = makeTestProject(options);
  projects.push(project);
  return project;
}

function diskFs(): FileSystem {
  return {
    async mkdir() {},
    async readFile(target: string) {
      return readFile(target, "utf8");
    },
    async writeFileDurable() {},
    async rename() {},
    async unlink() {},
  };
}

function saveStoryboard(root: string, document: StoryboardDocument): Promise<void> {
  return writeFile(path.join(root, "storyboard.json"), JSON.stringify(document));
}

function wordScene(id = "s1", startWordId = "w0", endWordId = "w1"): StoryboardDocument {
  return {
    schemaVersion: STORYBOARD_SCHEMA_VERSION,
    scenes: [
      {
        id,
        anchor: { kind: "words", sourceId: "", transcriptVersion: 0, startWordId, endWordId },
        visual: "talk",
        layer: "full-frame",
      },
    ],
  };
}

function beatScene(scriptRevision: string, beatId: string): StoryboardDocument {
  return {
    schemaVersion: STORYBOARD_SCHEMA_VERSION,
    scenes: [
      {
        id: "s1",
        anchor: { kind: "beats", scriptRevision, startBeatId: beatId, endBeatId: beatId },
        visual: "slide",
        layer: "full-frame",
        template: "title",
        props: {},
      },
    ],
  };
}

type PreviewSeed = {
  root: string;
  project: TestProject;
  sourceId: string;
  sequenceId: string;
  scriptRevision: string;
  beatId: string;
  words: readonly { id: string; text: string; start: number; end: number }[];
};

/** A project with a preview pointer and, optionally, an active recording. */
function seedPreview(options: { withRecording?: boolean; script?: string } = {}): PreviewSeed {
  const script = options.script ?? "Hello world";
  const project = newProject(
    options.withRecording
      ? {
          media: { fileName: "take.mp4", durationSeconds: 10 },
          words: sampleWords(["recorded", "take"], 0),
        }
      : {},
  );
  const beats = splitBeats(script, "en");
  const snapshotJson = JSON.stringify(
    beats.map((beat) => ({ beatId: beat.id, text: beat.text })),
  );
  const scriptRevision = hashScriptSnapshot(snapshotJson);
  const words = sampleWords(script.split(" "), 0);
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
      words,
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
      project,
      sourceId: added.source.id,
      sequenceId: added.sequenceId,
      scriptRevision,
      beatId: beats[0]!.id,
      words,
    };
  } finally {
    db.close();
  }
}

describe("media context reading (Red: V2-4)", () => {
  it("absent context keeps reading the active recording", async () => {
    const project = newProject({ media: { fileName: "take.mp4" }, words: sampleWords(["one", "two"]) });
    await saveStoryboard(project.root, wordScene());
    const api = createStoryboardApi({ fs: diskFs() });
    const response = await api.preview({ root: project.root, tier: "fast" });
    expect(response.status).toBe(200);
  });

  it("an old client without a context still gets a preview when a pointer exists", async () => {
    const seed = seedPreview({ withRecording: true });
    await saveStoryboard(seed.root, wordScene());
    const api = createStoryboardApi({ fs: diskFs() });
    const response = await api.preview({ root: seed.root, tier: "fast" });
    expect(response.status).toBe(200);
    const scene = (response.body as { scenes: { startSeconds: number }[] }).scenes[0];
    expect(scene?.startSeconds).toBe(0);
  });

  it("reads the preview pointer and never the active recording", async () => {
    const seed = seedPreview({ withRecording: true });
    await saveStoryboard(seed.root, beatScene(seed.scriptRevision, seed.beatId));
    const api = createStoryboardApi({ fs: diskFs() });
    const response = await api.preview({
      root: seed.root,
      tier: "fast",
      context: {
        kind: "preview",
        sourceId: seed.sourceId,
        sequenceId: seed.sequenceId,
        revision: 0,
        transcriptVersion: 1,
        scriptRevision: seed.scriptRevision,
      },
    });
    expect(response.status).toBe(200);
    const scene = (response.body as { scenes: { startSeconds: number }[] }).scenes[0];
    expect(scene?.startSeconds).toBe(0);
  });

  it("refuses a preview context that names a foreign source or stale script", async () => {
    const seed = seedPreview();
    await saveStoryboard(seed.root, beatScene(seed.scriptRevision, seed.beatId));
    const api = createStoryboardApi({ fs: diskFs() });
    const base = {
      kind: "preview" as const,
      sourceId: seed.sourceId,
      sequenceId: seed.sequenceId,
      revision: 0,
      transcriptVersion: 1,
      scriptRevision: seed.scriptRevision,
    };
    const foreign = await api.preview({ root: seed.root, context: { ...base, sourceId: "src_other" } });
    expect(foreign.status).toBe(422);
    expect(foreign.body).toMatchObject({ code: "unknown-revision" });

    const stale = await api.preview({ root: seed.root, context: { ...base, scriptRevision: HASH } });
    expect(stale.status).toBe(409);
    expect(stale.body).toMatchObject({ code: "stale-context" });
  });

  it("answers 404 no-preview when a project has no pointer", async () => {
    const project = newProject();
    const api = createStoryboardApi({ fs: diskFs() });
    const response = await api.preview({
      root: project.root,
      context: {
        kind: "preview",
        sourceId: "src_missing",
        sequenceId: "seq_missing",
        revision: 0,
        transcriptVersion: 1,
        scriptRevision: HASH,
      },
    });
    expect(response.status).toBe(404);
    expect(response.body).toMatchObject({ code: "no-preview" });
  });

  it("checks the recording source and sequence named by a context", async () => {
    const project = newProject({ media: { fileName: "take.mp4" }, words: sampleWords(["one", "two"]) });
    await saveStoryboard(project.root, wordScene());
    const api = createStoryboardApi({ fs: diskFs() });
    const valid = await api.preview({
      root: project.root,
      context: {
        kind: "recording",
        sourceId: project.sourceId!,
        sequenceId: project.sequenceId!,
        revision: 0,
        transcriptVersion: 1,
        scriptRevision: HASH,
      },
    });
    expect(valid.status).toBe(200);

    const foreignSource = await api.preview({
      root: project.root,
      context: {
        kind: "recording",
        sourceId: "src_foreign",
        sequenceId: project.sequenceId!,
        revision: 0,
        transcriptVersion: 1,
        scriptRevision: HASH,
      },
    });
    expect(foreignSource.status).toBe(409);
    expect(foreignSource.body).toMatchObject({ code: "stale-context" });

    const foreignSequence = await api.preview({
      root: project.root,
      context: {
        kind: "recording",
        sourceId: project.sourceId!,
        sequenceId: "seq_foreign",
        revision: 0,
        transcriptVersion: 1,
        scriptRevision: HASH,
      },
    });
    expect(foreignSequence.status).toBe(422);
    expect(foreignSequence.body).toMatchObject({ code: "unknown-revision" });
  });

  it("refuses a storyboard version that changed since the context was read", async () => {
    const project = newProject({ media: { fileName: "take.mp4" }, words: sampleWords(["one", "two"]) });
    const document = wordScene();
    await saveStoryboard(project.root, document);
    const api = createStoryboardApi({ fs: diskFs() });
    const response = await api.preview({
      root: project.root,
      context: {
        kind: "recording",
        sourceId: project.sourceId!,
        sequenceId: project.sequenceId!,
        revision: 0,
        transcriptVersion: 1,
        scriptRevision: HASH,
        storyboardVersion: HASH,
      },
    });
    expect(response.status).toBe(409);
    expect(response.body).toMatchObject({ code: "stale-version" });
    expect((response.body as { document: StoryboardDocument }).document).toEqual(document);
    expect((response.body as { version: string }).version).toBe(
      storyboardVersion(document),
    );
  });

  it("reports a word anchor as recording-words in a preview context", async () => {
    const seed = seedPreview({ withRecording: true });
    await saveStoryboard(seed.root, wordScene("s1", "w0", "w1"));
    const api = createStoryboardApi({ fs: diskFs() });
    const response = await api.preview({
      root: seed.root,
      tier: "fast",
      context: {
        kind: "preview",
        sourceId: seed.sourceId,
        sequenceId: seed.sequenceId,
        revision: 0,
        transcriptVersion: 1,
        scriptRevision: seed.scriptRevision,
      },
    });
    expect(response.status).toBe(422);
    expect(response.body).toMatchObject({ code: "unresolved-anchor" });
    expect((response.body as { reasons: Record<string, string> }).reasons.s1).toBe(
      "recording-words",
    );
  });

  it("reads the preview pointer through readProjectSequence", () => {
    const seed = seedPreview();
    const loaded = readProjectSequence(seed.root, { source: "preview" });
    expect(loaded.source?.id).toBe(seed.sourceId);
    expect(loaded.snapshot.ok).toBe(true);
    if (loaded.snapshot.ok) {
      expect(loaded.snapshot.snapshot.words.map((word) => word.text)).toEqual([
        "Hello",
        "world",
      ]);
    }
  });

  it("answers a clear refusal when the pointer's source row is gone", () => {
    const seed = seedPreview();
    const db = new DatabaseSync(path.join(seed.root, "project.db"));
    try {
      db.exec("PRAGMA foreign_keys = OFF");
      db.prepare("DELETE FROM sources WHERE id = ?").run(seed.sourceId);
    } finally {
      db.close();
    }
    const loaded = readProjectSequence(seed.root, { source: "preview" });
    expect(loaded.snapshot.ok).toBe(false);
    if (!loaded.snapshot.ok) {
      expect(loaded.snapshot.response.status).toBe(409);
      expect(loaded.snapshot.response.body).toMatchObject({ code: "preview-source-missing" });
    }
  });

  it("refuses a malformed context as an invalid document", async () => {
    const project = newProject({ media: { fileName: "take.mp4" }, words: sampleWords(["one"]) });
    const api = createStoryboardApi({ fs: diskFs() });
    const response = await api.preview({ root: project.root, context: { kind: "preview" } });
    expect(response.status).toBe(400);
  });

  it("answers a clear refusal when a recording context names an unknown transcript version", async () => {
    const project = newProject({ media: { fileName: "take.mp4" }, words: sampleWords(["one"]) });
    const api = createStoryboardApi({ fs: diskFs() });
    const response = await api.preview({
      root: project.root,
      context: {
        kind: "recording",
        sourceId: project.sourceId!,
        sequenceId: project.sequenceId!,
        revision: 0,
        transcriptVersion: 99,
        scriptRevision: HASH,
      },
    });
    expect(response.status).toBe(404);
    expect(String((response.body as { error?: unknown }).error)).toContain("transcript version");
  });

  it("answers a clear refusal when the pointer names a missing transcript version", async () => {
    const seed = seedPreview();
    const db = seed.project.open();
    try {
      const pointer = db.previewPointer()!;
      db.setPreviewPointer({ ...pointer, transcriptVersion: 99 }, now);
    } finally {
      db.close();
    }
    const loaded = readProjectSequence(seed.root, { source: "preview" });
    expect(loaded.snapshot.ok).toBe(false);
    if (!loaded.snapshot.ok) {
      expect(loaded.snapshot.response.status).toBe(404);
      expect(
        String((loaded.snapshot.response.body as { error?: unknown }).error),
      ).toContain("transcript");
    }
  });

  it("refuses comments in a preview context", async () => {
    const seed = seedPreview();
    const response = await createCommentsApi({ fs: diskFs() }).get({
      root: seed.root,
      context: JSON.stringify({
        kind: "preview",
        sourceId: seed.sourceId,
        sequenceId: seed.sequenceId,
        revision: 0,
        transcriptVersion: 1,
        scriptRevision: seed.scriptRevision,
      }),
    });
    expect(response.status).toBe(422);
    expect(response.body).toMatchObject({ code: "preview-read-only" });
  });

  it("refuses a preview export until V3-3", async () => {
    const seed = seedPreview({ withRecording: true });
    await saveStoryboard(seed.root, beatScene(seed.scriptRevision, seed.beatId));
    const response = await startStoryboardExport(
      {
        fs: diskFs(),
        registry: await JobRegistry.open(createMemoryJobStore(), now),
        renderer: { render: vi.fn() },
        run: vi.fn(),
        now,
        rendererReady: () => true,
      },
      {
        root: seed.root,
        outputPath: path.join(seed.root, "exports", "out.mp4"),
        brand: {
          title: { text: "Title" },
          outro: { text: "" },
          contact: { name: "" },
          lowerThird: { name: "" },
          loudnessLufs: -16,
        },
        context: {
          kind: "preview",
          sourceId: seed.sourceId,
          sequenceId: seed.sequenceId,
          revision: 0,
          transcriptVersion: 1,
          scriptRevision: seed.scriptRevision,
        },
      },
    );
    expect(response.status).toBe(422);
    expect(response.body).toMatchObject({ code: "preview-export-unavailable" });
    expect(String((response.body as { error: string }).error).length).toBeGreaterThan(10);
  });

  it("uses the recording context sequence and revision for an export", async () => {
    const project = newProject({ media: { fileName: "take.mp4" }, words: sampleWords(["one", "two"]) });
    await saveStoryboard(project.root, wordScene());
    const response = await startStoryboardExport(
      {
        fs: diskFs(),
        registry: await JobRegistry.open(createMemoryJobStore(), now),
        renderer: { render: vi.fn(async () => ({ frames: 1, fps: 10, width: 320, height: 180, hasAlpha: true, pattern: "%02d.png" })) },
        run: vi.fn(),
        now,
        rendererReady: () => true,
      },
      {
        root: project.root,
        outputPath: path.join(project.root, "exports", "out.mp4"),
        sequenceId: project.sequenceId!,
        revision: 0,
        brand: {
          title: { text: "Title" },
          outro: { text: "" },
          contact: { name: "" },
          lowerThird: { name: "" },
          loudnessLufs: -16,
        },
        context: {
          kind: "recording",
          sourceId: project.sourceId!,
          sequenceId: project.sequenceId!,
          revision: 0,
          transcriptVersion: 1,
          scriptRevision: HASH,
        },
      },
    );
    expect(response.status).toBe(202);
  });

  it("passes a context through the resolver GET shape", async () => {
    const project = newProject({ media: { fileName: "take.mp4" }, words: sampleWords(["one", "two"]) });
    await saveStoryboard(project.root, wordScene());
    const response = await createResolveApi({ fs: diskFs() }).get({
      root: project.root,
      t: "0",
      context: JSON.stringify({
        kind: "recording",
        sourceId: project.sourceId!,
        sequenceId: project.sequenceId!,
        revision: 0,
        transcriptVersion: 1,
        scriptRevision: HASH,
      }),
    });
    expect(response.status).toBe(200);
  });
});

describe("media context preview output (Red: V2-4 part 2)", () => {
  const GEOMETRY = { fps: 30, width: 320, height: 180 };
  const CARD_LABEL = "PREVIEW — synthetic voice";

  type OutputStep = {
    kind: string;
    id?: string;
    role?: string;
    label?: string;
    startSeconds: number;
    endSeconds: number;
    startFrame: number;
    endFrame: number;
  };
  type Output = { steps: OutputStep[]; totalFrames: number; fps: number };
  type PlanBody = {
    scenes: { sceneId: string; source: string; placeholderText?: string; previewLayout?: string }[];
    output?: Output;
  };
  type ResolveBody = {
    preview?: string;
    t: number;
    sceneStart?: number;
    sceneEnd?: number;
  };

  function previewContext(seed: PreviewSeed) {
    return {
      kind: "preview" as const,
      sourceId: seed.sourceId,
      sequenceId: seed.sequenceId,
      revision: 0,
      transcriptVersion: 1,
      scriptRevision: seed.scriptRevision,
    };
  }

  function recordingContext(project: TestProject) {
    return {
      kind: "recording" as const,
      sourceId: project.sourceId!,
      sequenceId: project.sequenceId!,
      revision: 0,
      transcriptVersion: 1,
      scriptRevision: HASH,
    };
  }

  function beatSceneWith(seed: PreviewSeed, patch: Record<string, unknown>): StoryboardDocument {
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

  it("puts the 2.0 s PREVIEW card first and counts it once in total frames", async () => {
    const seed = seedPreview();
    await saveStoryboard(seed.root, beatScene(seed.scriptRevision, seed.beatId));
    const response = await createStoryboardApi({ fs: diskFs() }).preview({
      root: seed.root,
      tier: "fast",
      geometry: GEOMETRY,
      context: previewContext(seed),
    });
    expect(response.status).toBe(200);
    const body = response.body as PlanBody;
    const steps = body.output?.steps ?? [];
    expect(steps[0]).toMatchObject({
      kind: "preview-card",
      label: CARD_LABEL,
      startSeconds: 0,
      endSeconds: 2,
      startFrame: 0,
      endFrame: 60,
    });
    expect(steps[1]).toMatchObject({ kind: "brand", role: "title", endFrame: 150 });
    expect(steps.find((step) => step.kind === "scene")).toMatchObject({
      id: "s1",
      startFrame: 150,
      endFrame: 300,
    });
    expect(body.output?.totalFrames).toBe(300);
    expect(steps.filter((step) => step.kind === "preview-card")).toHaveLength(1);
  });

  it("leaves a recording plan unchanged", async () => {
    const project = newProject({ media: { fileName: "take.mp4" }, words: sampleWords(["one", "two"]) });
    await saveStoryboard(project.root, wordScene());
    const response = await createStoryboardApi({ fs: diskFs() }).preview({
      root: project.root,
      tier: "fast",
      geometry: GEOMETRY,
    });
    expect(response.status).toBe(200);
    expect((response.body as PlanBody).output).toBeUndefined();
  });

  it("drops title and outro but keeps the card when brand is off", async () => {
    const seed = seedPreview();
    await saveStoryboard(seed.root, beatScene(seed.scriptRevision, seed.beatId));
    const response = await createStoryboardApi({ fs: diskFs() }).preview({
      root: seed.root,
      tier: "fast",
      geometry: GEOMETRY,
      includeBrand: false,
      context: previewContext(seed),
    });
    expect(response.status).toBe(200);
    const steps = (response.body as PlanBody).output?.steps ?? [];
    expect(steps[0]?.kind).toBe("preview-card");
    expect(steps.some((step) => step.kind === "brand")).toBe(false);
    expect(steps.find((step) => step.kind === "scene")?.startFrame).toBe(60);
  });

  it("plans talk and disabled scenes as the camera placeholder with beat text", async () => {
    const seed = seedPreview();
    const api = createStoryboardApi({ fs: diskFs() });
    await saveStoryboard(seed.root, beatSceneWith(seed, { visual: "talk", layer: "full-frame" }));
    const talk = await api.preview({ root: seed.root, tier: "fast", geometry: GEOMETRY, context: previewContext(seed) });
    expect((talk.body as PlanBody).scenes[0]).toMatchObject({
      source: "placeholder",
      placeholderText: "Camera: Hello world",
    });

    await saveStoryboard(
      seed.root,
      beatSceneWith(seed, { visual: "slide", layer: "speaker-inset", template: "title", disabled: true }),
    );
    const disabled = await api.preview({ root: seed.root, tier: "fast", geometry: GEOMETRY, context: previewContext(seed) });
    expect((disabled.body as PlanBody).scenes[0]).toMatchObject({
      source: "placeholder",
      placeholderText: "Camera: Hello world",
    });
  });

  it("plans inset and side-by-side visuals full-frame in a preview", async () => {
    const seed = seedPreview();
    const api = createStoryboardApi({ fs: diskFs() });
    for (const layer of ["speaker-inset", "side-by-side"]) {
      await saveStoryboard(seed.root, beatSceneWith(seed, { layer, template: "title" }));
      const response = await api.preview({ root: seed.root, tier: "fast", geometry: GEOMETRY, context: previewContext(seed) });
      expect((response.body as PlanBody).scenes[0]?.previewLayout).toBe("full-frame");
    }
  });

  it("resolves beat cues through the pointer token map and reports stale ones", async () => {
    const seed = seedPreview();
    const api = createStoryboardApi({ fs: diskFs() });
    const cue = { cueBeatId: seed.beatId, cueTokenIndex: 0, cueScriptRevision: seed.scriptRevision };
    await saveStoryboard(seed.root, beatSceneWith(seed, { props: { card: cue } }));
    const response = await api.preview({
      root: seed.root,
      tier: "fast",
      geometry: GEOMETRY,
      context: previewContext(seed),
    });
    expect(response.status).toBe(200);
    expect((response.body as { droppedCues: unknown[] }).droppedCues).toEqual([]);
    const request = (
      response.body as { scenes: { request?: { props: Record<string, { cueSeconds?: number }> } }[] }
    ).scenes[0]?.request;
    expect(request?.props.card?.cueSeconds).toBe(0);

    await saveStoryboard(
      seed.root,
      beatSceneWith(seed, {
        props: { card: { ...cue, cueScriptRevision: HASH } },
      }),
    );
    const stale = await api.preview({
      root: seed.root,
      tier: "fast",
      geometry: GEOMETRY,
      context: previewContext(seed),
    });
    expect((stale.body as { droppedCues: { reason: string }[] }).droppedCues[0]?.reason).toBe(
      "stale-cue",
    );
  });

  it("resolves output time 0 to the PREVIEW card in a preview context", async () => {
    const seed = seedPreview();
    await saveStoryboard(seed.root, beatScene(seed.scriptRevision, seed.beatId));
    const response = await createResolveApi({ fs: diskFs() }).get({
      root: seed.root,
      t: "1",
      fps: 30,
      context: JSON.stringify(previewContext(seed)),
    });
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ preview: CARD_LABEL, t: 1, start: 0, end: 2 });

    const title = await createResolveApi({ fs: diskFs() }).get({
      root: seed.root,
      t: "3",
      fps: 30,
      context: JSON.stringify(previewContext(seed)),
    });
    expect(title.status).toBe(200);
    expect(title.body).toMatchObject({ brand: "title", start: 2, end: 5 });
  });

  it("agrees with the recording export timeline on one frame rounding", async () => {
    const seed = seedPreview();
    await saveStoryboard(seed.root, beatScene(seed.scriptRevision, seed.beatId));
    const preview = await createResolveApi({ fs: diskFs() }).get({
      root: seed.root,
      scene: "s1",
      fps: 30,
      context: JSON.stringify(previewContext(seed)),
    });
    expect(preview.status).toBe(200);
    const previewBody = preview.body as ResolveBody;

    const recording = newProject({
      media: { fileName: "take.mp4", durationSeconds: 5 },
      words: sampleWords(["Hello", "world"], 0),
    });
    await saveStoryboard(recording.root, wordScene());
    const exported = await createResolveApi({ fs: diskFs() }).get({
      root: recording.root,
      scene: "s1",
      fps: 30,
      context: JSON.stringify(recordingContext(recording)),
    });
    expect(exported.status).toBe(200);
    const exportedBody = exported.body as ResolveBody;

    expect(Math.round(exportedBody.sceneStart! * 30)).toBe(90);
    expect(Math.round(previewBody.sceneStart! * 30)).toBe(150);
    expect(previewBody.sceneStart! - exportedBody.sceneStart!).toBeCloseTo(2, 9);
    expect(previewBody.sceneEnd! - exportedBody.sceneEnd!).toBeCloseTo(2, 9);
  });

  it("answers 409 with the current document when a storyboard is saved during the read", async () => {
    const seed = seedPreview();
    await saveStoryboard(seed.root, beatScene(seed.scriptRevision, seed.beatId));
    const api = createStoryboardApi({ fs: nodeFileSystem });
    const loaded = await api.load({ root: seed.root });
    const oldVersion = (loaded.body as { version: string }).version;
    const changed = beatSceneWith(seed, { visual: "talk" });
    const saved = await api.save({ root: seed.root, document: changed, expectedVersion: oldVersion });
    expect(saved.status).toBe(200);

    const response = await api.preview({
      root: seed.root,
      tier: "fast",
      geometry: GEOMETRY,
      context: { ...previewContext(seed), storyboardVersion: oldVersion },
    });
    expect(response.status).toBe(409);
    expect(response.body).toMatchObject({ code: "stale-version" });
    expect((response.body as { document: StoryboardDocument }).document).toEqual(changed);
  });
});
