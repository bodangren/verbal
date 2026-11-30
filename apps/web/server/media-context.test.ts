import { randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { JobRegistry, createMemoryJobStore, nodeFileSystem, type FileSystem } from "@verbal/core";
import { hashScriptSnapshot, ProjectDb } from "@verbal/core/project-db";
import { STORYBOARD_SCHEMA_VERSION, type StoryboardDocument } from "@verbal/storyboard";
import type { MediaInfo } from "@verbal/media";
import { compileSequence } from "@verbal/sequence";
import {
  attemptIntervals,
  buildAttempts,
  chooseAttempts,
  deriveCards,
  mapMarkerTimes,
  splitBeats,
} from "@verbal/takes";
import { createCommentsApi } from "./comments-api";
import { createResolveApi } from "./resolve-api";
import {
  createStoryboardApi,
  readProjectSequence,
  readSourceTiming,
  startStoryboardExport,
  storyboardVersion,
} from "./storyboard-api";
import { makeTestProject, sampleWords, seedDraftTake, type TestProject } from "./test-project";
import { computeSceneSlices } from "./talk-ranges";
import { frameRoundTimeline } from "./export-job";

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

/** The version a client would read before sending an explicit context. */
async function ctxVersion(root: string): Promise<string> {
  const loaded = await createStoryboardApi({ fs: nodeFileSystem }).load({ root });
  return (loaded.body as { version: string }).version;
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
        storyboardVersion: await ctxVersion(seed.root),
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
    const foreign = await api.preview({ root: seed.root, context: { ...base, storyboardVersion: await ctxVersion(seed.root), sourceId: "src_other" } });
    expect(foreign.status).toBe(409);
    expect(foreign.body).toMatchObject({ code: "stale-context" });

    const stale = await api.preview({ root: seed.root, context: { ...base, storyboardVersion: await ctxVersion(seed.root), scriptRevision: HASH } });
    expect(stale.status).toBe(409);
    expect(stale.body).toMatchObject({ code: "stale-context" });
  });

  it("answers 404 no-preview when a project has no pointer", async () => {
    const project = newProject();
    const api = createStoryboardApi({ fs: diskFs() });
    const response = await api.preview({
      root: project.root,
      context: {
        storyboardVersion: await ctxVersion(project.root),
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
        storyboardVersion: await ctxVersion(project.root),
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
        storyboardVersion: await ctxVersion(project.root),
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
        storyboardVersion: await ctxVersion(project.root),
        kind: "recording",
        sourceId: project.sourceId!,
        sequenceId: "seq_foreign",
        revision: 0,
        transcriptVersion: 1,
        scriptRevision: HASH,
      },
    });
    expect(foreignSequence.status).toBe(409);
    expect(foreignSequence.body).toMatchObject({ code: "stale-context" });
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
        storyboardVersion: await ctxVersion(seed.root),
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
        storyboardVersion: await ctxVersion(project.root),
        kind: "recording",
        sourceId: project.sourceId!,
        sequenceId: project.sequenceId!,
        revision: 0,
        transcriptVersion: 99,
        scriptRevision: HASH,
      },
    });
    expect(response.status).toBe(409);
    expect(response.body).toMatchObject({ code: "stale-context" });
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
          storyboardVersion: await ctxVersion(seed.root),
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
          storyboardVersion: await ctxVersion(project.root),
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
      context: { ...previewContext(seed), storyboardVersion: await ctxVersion(seed.root) },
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
      context: { ...previewContext(seed), storyboardVersion: await ctxVersion(seed.root) },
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
    const talk = await api.preview({ root: seed.root, tier: "fast", geometry: GEOMETRY, context: { ...previewContext(seed), storyboardVersion: await ctxVersion(seed.root) } });
    expect((talk.body as PlanBody).scenes[0]).toMatchObject({
      source: "placeholder",
      placeholderText: "Camera: Hello world",
    });

    await saveStoryboard(
      seed.root,
      beatSceneWith(seed, { visual: "slide", layer: "speaker-inset", template: "title", disabled: true }),
    );
    const disabled = await api.preview({ root: seed.root, tier: "fast", geometry: GEOMETRY, context: { ...previewContext(seed), storyboardVersion: await ctxVersion(seed.root) } });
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
      const response = await api.preview({ root: seed.root, tier: "fast", geometry: GEOMETRY, context: { ...previewContext(seed), storyboardVersion: await ctxVersion(seed.root) } });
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
      context: { ...previewContext(seed), storyboardVersion: await ctxVersion(seed.root) },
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
      context: { ...previewContext(seed), storyboardVersion: await ctxVersion(seed.root) },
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

  it("joined slices equal the compiled frame grid in both contexts (A10)", async () => {
    const fps = 30;
    const seed = seedPreview();
    await saveStoryboard(seed.root, beatScene(seed.scriptRevision, seed.beatId));
    const recording = newProject({
      media: { fileName: "take.mp4", durationSeconds: 5 },
      words: sampleWords(["Hello", "world"], 0),
    });
    await saveStoryboard(recording.root, wordScene());
    const loaded = [
      readProjectSequence(seed.root, { source: "preview" }),
      readProjectSequence(recording.root, {
        sequenceId: recording.sequenceId!,
        revision: 0,
        transcriptVersion: 1,
      }),
    ];
    for (const entry of loaded) {
      expect(entry.snapshot.ok).toBe(true);
      if (!entry.snapshot.ok) continue;
      const { state, words } = entry.snapshot.snapshot;
      const slices = computeSceneSlices({
        state,
        words,
        scenes: [{ id: "s1", startWordId: "w0", endWordId: "w1" }],
        fps,
      });
      const joinedSeconds = slices.reduce(
        (sum, slice) =>
          sum +
          slice.items.reduce(
            (part, item) =>
              part + (item.kind === "video" ? item.endSeconds - item.startSeconds : item.durationSeconds),
            0,
          ),
        0,
      );
      const exportFrames = frameRoundTimeline(compileSequence(state), fps).reduce(
        (sum, frame) => sum + (frame.endFrame - frame.startFrame),
        0,
      );
      expect(Math.round(joinedSeconds * fps)).toBe(exportFrames);
    }

    const preview = await createResolveApi({ fs: diskFs() }).get({
      root: seed.root,
      scene: "s1",
      fps,
      context: JSON.stringify(previewContext(seed)),
    });
    const exported = await createResolveApi({ fs: diskFs() }).get({
      root: recording.root,
      scene: "s1",
      fps,
      context: JSON.stringify({
        kind: "recording",
        sourceId: recording.sourceId!,
        sequenceId: recording.sequenceId!,
        revision: 0,
        transcriptVersion: 1,
        scriptRevision: HASH,
        storyboardVersion: await ctxVersion(recording.root),
      }),
    });
    expect(preview.status).toBe(200);
    expect(exported.status).toBe(200);
    const previewBody = preview.body as ResolveBody;
    const exportedBody = exported.body as ResolveBody;
    expect(Math.round(exportedBody.sceneStart! * fps)).toBe(90);
    expect(Math.round(previewBody.sceneStart! * fps)).toBe(150);
    expect(previewBody.sceneStart! - exportedBody.sceneStart!).toBeCloseTo(2, 9);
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

describe("Sol round 2 (Red)", () => {
  const GEOMETRY = { fps: 24, width: 320, height: 180 };

  function versionedContext(project: TestProject, version: string) {
    return {
      kind: "recording" as const,
      sourceId: project.sourceId!,
      sequenceId: project.sequenceId!,
      revision: 0,
      transcriptVersion: 1,
      scriptRevision: HASH,
      storyboardVersion: version,
    };
  }

  it("builds the legacy context from one sequence read (A04)", async () => {
    const project = newProject({
      media: { fileName: "take.mp4", durationSeconds: 5 },
      words: sampleWords(["one", "two"]),
    });
    await saveStoryboard(project.root, wordScene("s1", "w1", "w1"));
    let mutated = false;
    const api = createStoryboardApi({
      fs: diskFs(),
      readProject: (root, at) => {
        const loaded = readProjectSequence(root, at);
        if (!mutated && loaded.snapshot.ok) {
          mutated = true;
          const db = ProjectDb.open(root);
          try {
            const view = db.view();
            const clip = view.items.find((item) => item.kind === "clip");
            if (clip !== undefined) {
              db.applyOperation(
                { opId: randomUUID(), sequenceId: view.sequenceId!, expectedRevision: view.revision, op: {
                  kind: "cut",
                  targets: [{ itemId: clip.id, inSeconds: 0.5, outSeconds: 0.9 }],
                } },
                "test edit",
              );
            }
          } finally {
            db.close();
          }
        }
        return loaded;
      },
    });
    const response = await api.preview({ root: project.root, tier: "fast", geometry: GEOMETRY });
    expect(response.status).toBe(200);
  });

  it("checks preview identity before revision and transcript (A05)", async () => {
    const seed = seedPreview();
    await saveStoryboard(seed.root, beatScene(seed.scriptRevision, seed.beatId));
    const api = createStoryboardApi({ fs: diskFs() });
    const version = await ctxVersion(seed.root);
    const base = {
      kind: "preview" as const,
      sourceId: seed.sourceId,
      sequenceId: seed.sequenceId,
      revision: 0,
      transcriptVersion: 1,
      scriptRevision: seed.scriptRevision,
      storyboardVersion: version,
    };
    for (const override of [
      { sourceId: "src_other" },
      { sequenceId: "seq_other" },
      { transcriptVersion: 9 },
      { scriptRevision: HASH },
    ]) {
      const response = await api.preview({ root: seed.root, context: { ...base, ...override } });
      expect(response.status).toBe(409);
      expect(response.body).toMatchObject({ code: "stale-context" });
    }
    const unknown = await api.preview({ root: seed.root, context: { ...base, revision: 7 } });
    expect(unknown.status).toBe(422);
    expect(unknown.body).toMatchObject({ code: "unknown-revision" });

    const db = seed.project.open();
    try {
      const pointer = db.previewPointer()!;
      db.setPreviewPointer({ ...pointer, transcriptVersion: 99 }, now);
    } finally {
      db.close();
    }
    const missing = await api.preview({
      root: seed.root,
      context: { ...base, transcriptVersion: 99 },
    });
    expect(missing.status).toBe(404);
    expect(missing.body).toMatchObject({ code: "no-preview-transcript" });
  });

  it("drops an ambiguous beat cue in look (A08)", async () => {
    const script = "one two three four.";
    const seeded = seedDraftTake({ script, takes: [{ words: ["one", "two", "three", "four"] }, { words: ["one", "two", "three", "four"] }] });
    const db = seeded.project.open();
    try {
      const take = db.take(seeded.takeId)!;
      const transcript = db.transcriptVersion(seeded.project.sourceId!, 1)!;
      const source = db.source(seeded.project.sourceId!)!;
      const markers = db.markers(seeded.takeId).map((marker) => ({
        kind: marker.kind,
        beatId: marker.beatId,
        attempt: marker.attempt,
        recordedSeconds: marker.recordedSeconds,
      }));
      const mapped = mapMarkerTimes(markers, take.recordedSeconds, source.durationSeconds);
      const checked = attemptIntervals(mapped, source.durationSeconds);
      if (!checked.ok) throw new Error(checked.reason);
      const intervals = checked.intervals.map((interval, index) => ({
        beatId: mapped[index]!.beatId,
        attempt: mapped[index]!.attempt,
        start: interval.start,
        end: interval.end,
      }));
      const attempts = buildAttempts({
        beats: seeded.beats,
        words: transcript.words,
        sourceSeconds: source.durationSeconds,
        language: "en",
        intervals,
      });
      const plan = {
        takeId: seeded.takeId,
        scriptRevision: seeded.scriptRevision,
        beats: chooseAttempts(seeded.beats, attempts),
        attempts,
      };
      const cards = deriveCards({
        plan,
        state: db.sequenceHistory(seeded.project.sourceId!)!.state,
        effectiveCardOps: [],
        keepRows: [],
      });
      const option = cards[0]?.options.swap[0];
      if (option === undefined) throw new Error("no swap option");
      const view = db.view();
      db.applyOperation(
        { opId: randomUUID(), sequenceId: view.sequenceId!, expectedRevision: view.revision, op: {
          kind: "restore",
          targets: option.restore,
        } },
        "test edit",
      );
    } finally {
      db.close();
    }
    await saveStoryboard(seeded.project.root, {
      schemaVersion: STORYBOARD_SCHEMA_VERSION,
      scenes: [
        {
          id: "s1",
          anchor: { kind: "beats", scriptRevision: seeded.scriptRevision, startBeatId: seeded.beats[0]!.id, endBeatId: seeded.beats[0]!.id },
          visual: "slide",
          layer: "full-frame",
          template: "title",
          props: { card: { cueBeatId: seeded.beats[0]!.id, cueScriptRevision: seeded.scriptRevision } },
        },
      ],
    });
    const response = await startLookForTest(diskFs(), { root: seeded.project.root, sceneId: "s1" });
    expect(response.status).toBe(422);
    expect(response.body).toMatchObject({ code: "unresolved-anchor" });
    expect((response.body as { reasons: Record<string, string> }).reasons.s1).toBe("ambiguous-attempt");
  });

  it("compares every fractional scene boundary with the frame grid (A10)", async () => {
    const fps = 24;
    const words = [
      { id: "w0", text: "one", start: 0.1, end: 0.4 },
      { id: "w1", text: "two", start: 0.51, end: 0.99 },
      { id: "w2", text: "three", start: 1.4, end: 1.99 },
      { id: "w3", text: "four", start: 2.51, end: 3.01 },
      { id: "w4", text: "five", start: 3.7, end: 4.6 },
    ];
    const document: StoryboardDocument = {
      schemaVersion: STORYBOARD_SCHEMA_VERSION,
      scenes: [
        { id: "a", anchor: { kind: "words", sourceId: "", transcriptVersion: 0, startWordId: "w0", endWordId: "w1" }, visual: "talk", layer: "full-frame" },
        { id: "b", anchor: { kind: "words", sourceId: "", transcriptVersion: 0, startWordId: "w2", endWordId: "w3" }, visual: "talk", layer: "full-frame" },
        { id: "c", anchor: { kind: "words", sourceId: "", transcriptVersion: 0, startWordId: "w4", endWordId: "w4" }, visual: "talk", layer: "full-frame" },
      ],
    };
    const project = newProject({ media: { fileName: "take.mp4", durationSeconds: 4.8 }, words });
    await saveStoryboard(project.root, document);
    const version = await ctxVersion(project.root);
    const context = JSON.stringify(versionedContext(project, version));
    const resolved = await createResolveApi({ fs: diskFs() }).get({ root: project.root, scene: "c", fps, context });
    expect(resolved.status).toBe(200);
    const last = resolved.body as { sceneStart: number; sceneEnd: number };
    const loaded = readProjectSequence(project.root, { sequenceId: project.sequenceId!, revision: 0, transcriptVersion: 1 });
    expect(loaded.snapshot.ok).toBe(true);
    if (!loaded.snapshot.ok) return;
    const { state, words: snapshotWords } = loaded.snapshot.snapshot;
    const grid = frameRoundTimeline(compileSequence(state), fps, { durationSeconds: 4.8, fps });
    const totalFrames = grid.reduce((sum, entry) => sum + (entry.endFrame - entry.startFrame), 0);
    const slices = computeSceneSlices({
      state,
      words: snapshotWords,
      scenes: document.scenes.map((scene) => {
        const anchor = scene.anchor as { startWordId: string; endWordId: string };
        return { id: scene.id, startWordId: anchor.startWordId, endWordId: anchor.endWordId };
      }),
      fps,
      sourceVideoDurationSeconds: 4.8,
      sourceFps: fps,
    });
    const boundaryFrames = slices.map((slice) => Math.round(slice.startUs * fps / 1_000_000));
    expect(boundaryFrames[2]).toBeGreaterThan(0);
    expect(Math.round((last.sceneEnd - last.sceneStart) * fps)).toBe(totalFrames - (boundaryFrames[2] ?? 0));
    for (const [index, id] of ["a", "b", "c"].entries()) {
      const response = await createResolveApi({ fs: diskFs() }).get({
        root: project.root,
        scene: id,
        fps,
        context,
      });
      expect(response.status).toBe(200);
      const body = response.body as { sceneStart: number };
      expect(Math.round(body.sceneStart * fps)).toBe(3 * fps + (boundaryFrames[index] ?? 0));
    }

    const seed = seedPreview({ script: "One. Two. Three. Four. Five." });
    const rawDb = new DatabaseSync(path.join(seed.root, "project.db"));
    try {
      rawDb.prepare("UPDATE sources SET duration_seconds = ? WHERE id = ?").run(4.8, seed.sourceId);
    } finally {
      rawDb.close();
    }
    const beats = splitBeats("One. Two. Three. Four. Five.", "en");
    const snapshotJson = JSON.stringify(beats.map((beat) => ({ beatId: beat.id, text: beat.text })));
    const scriptRevision = hashScriptSnapshot(snapshotJson);
    const db = seed.project.open();
    try {
      const version = db.addTranscriptVersion(seed.sourceId, {
        engine: "fake-t2a",
        language: "en",
        words,
      });
      const pointer = db.previewPointer()!;
      db.setPreviewPointer(
        { ...pointer, transcriptVersion: version.version, scriptRevision, snapshotJson },
        now,
      );
    } finally {
      db.close();
    }
    const beatDocument: StoryboardDocument = {
      schemaVersion: STORYBOARD_SCHEMA_VERSION,
      scenes: [
        { id: "a", anchor: { kind: "beats", scriptRevision, startBeatId: beats[0]!.id, endBeatId: beats[1]!.id }, visual: "talk", layer: "full-frame" },
        { id: "b", anchor: { kind: "beats", scriptRevision, startBeatId: beats[2]!.id, endBeatId: beats[3]!.id }, visual: "talk", layer: "full-frame" },
        { id: "c", anchor: { kind: "beats", scriptRevision, startBeatId: beats[4]!.id, endBeatId: beats[4]!.id }, visual: "talk", layer: "full-frame" },
      ],
    };
    await saveStoryboard(seed.root, beatDocument);
    const previewVersion = await ctxVersion(seed.root);
    const preview = await createStoryboardApi({ fs: diskFs() }).preview({
      root: seed.root,
      tier: "fast",
      geometry: GEOMETRY,
      context: {
        kind: "preview",
        sourceId: seed.sourceId,
        sequenceId: seed.sequenceId,
        revision: 0,
        transcriptVersion: 2,
        scriptRevision,
        storyboardVersion: previewVersion,
      },
    });
    expect(preview.status).toBe(200);
    const steps = (preview.body as { output: { steps: { kind: string; endFrame: number; startFrame: number }[]; totalFrames: number } }).output.steps;
    expect(steps[0]?.kind).toBe("preview-card");
    const sceneSteps = steps.filter((step) => step.kind === "scene");
    expect(sceneSteps).toHaveLength(3);
    sceneSteps.forEach((step, index) => {
      expect(step.startFrame).toBe(2 * fps + 3 * fps + (boundaryFrames[index] ?? 0));
    });
    const previewLoaded = readProjectSequence(seed.root, { source: "preview" });
    expect(previewLoaded.snapshot.ok).toBe(true);
    if (previewLoaded.snapshot.ok) {
      const previewState = previewLoaded.snapshot.snapshot.state;
      const previewGrid = frameRoundTimeline(compileSequence(previewState), fps, {
        durationSeconds: previewState.sourceDurationSeconds,
        fps,
      }).reduce((sum, entry) => sum + (entry.endFrame - entry.startFrame), 0);
      expect(steps.at(-1)?.endFrame).toBe(2 * fps + 3 * fps + previewGrid);
    }
  });
});

describe("shared source timing (A09)", () => {
  const GEOMETRY = { fps: 30, width: 320, height: 180 };
  const probe = async (): Promise<MediaInfo> => ({
    durationSeconds: 4.8,
    formatName: "mov",
    sizeBytes: 1,
    streams: [
      { index: 0, kind: "video", codec: "h264", frameRate: 24, durationSeconds: 4.8 },
      { index: 1, kind: "audio", codec: "aac", sampleRate: 48_000, channels: 2 },
    ],
  });

  it("uses stored source facts and one frame grid in every reader", async () => {
    const project = newProject({
      media: { fileName: "take.mp4", durationSeconds: 4.8 },
      words: sampleWords(["one", "two"]),
    });
    const document: StoryboardDocument = {
      schemaVersion: STORYBOARD_SCHEMA_VERSION,
      scenes: [
        {
          id: "s1",
          anchor: { kind: "words", sourceId: "", transcriptVersion: 0, startWordId: "w0", endWordId: "w1" },
          visual: "slide",
          layer: "full-frame",
          template: "title",
          props: {},
        },
      ],
    };
    await saveStoryboard(project.root, document);
    const version = await ctxVersion(project.root);
    const context = {
      kind: "recording" as const,
      sourceId: project.sourceId!,
      sequenceId: project.sequenceId!,
      revision: 0,
      transcriptVersion: 1,
      scriptRevision: HASH,
      storyboardVersion: version,
    };
    const db = project.open();
    let source;
    let state;
    let words;
    try {
      source = db.source(project.sourceId!)!;
      const snapshot = readProjectSequence(project.root, {
        sequenceId: project.sequenceId!,
        revision: 0,
        transcriptVersion: 1,
      });
      if (!snapshot.snapshot.ok) throw new Error("no snapshot");
      state = snapshot.snapshot.snapshot.state;
      words = snapshot.snapshot.snapshot.words;
    } finally {
      db.close();
    }
    const timing = await readSourceTiming(probe, project.root, source!);
    expect(timing.fps).toBe(24);
    expect(timing.videoDurationSeconds).toBeCloseTo(4.8, 6);

    const expected = computeSceneSlices({
      state: state!,
      words: words!,
      scenes: [{ id: "s1", startWordId: "w0", endWordId: "w1" }],
      fps: 30,
      sourceVideoDurationSeconds: timing.videoDurationSeconds,
      sourceFps: timing.fps,
    });
    const expectedSeconds = expected[0]?.items.reduce(
      (sum, item) => sum + (item.kind === "video" ? item.endSeconds - item.startSeconds : item.durationSeconds),
      0,
    );
    expect(expectedSeconds).toBeGreaterThan(0);

    const preview = await createStoryboardApi({ fs: diskFs(), probe }).preview({
      root: project.root,
      tier: "fast",
      geometry: GEOMETRY,
      context,
    });
    const resolveApi = await createResolveApi({ fs: diskFs(), probe }).get({
      root: project.root,
      scene: "s1",
      context: JSON.stringify(context),
    });
    const look = await startLookDirect(diskFs(), probe, { root: project.root, sceneId: "s1" });

    expect(preview.status).toBe(200);
    expect(resolveApi.status).toBe(200);
    expect(look.status).toBe(202);
    const previewScene = (preview.body as { scenes: { playSeconds?: number }[] }).scenes[0];
    expect(previewScene?.playSeconds).toBeCloseTo(expectedSeconds!, 6);
    const resolved = resolveApi.body as { sceneEnd: number; sceneStart: number };
    expect(resolved.sceneEnd - resolved.sceneStart).toBeCloseTo(expectedSeconds!, 6);
  });
});

describe("V2 context findings (Red)", () => {
  const GEOMETRY = { fps: 30, width: 320, height: 180 };

  function recordingContext(project: TestProject, version: string) {
    return {
      kind: "recording" as const,
      sourceId: project.sourceId!,
      sequenceId: project.sequenceId!,
      revision: 0,
      transcriptVersion: 1,
      scriptRevision: HASH,
      storyboardVersion: version,
    };
  }

  it("answers the final context identity table (A05)", async () => {
    const project = newProject({ media: { fileName: "take.mp4" }, words: sampleWords(["one", "two"]) });
    await saveStoryboard(project.root, wordScene());
    const api = createStoryboardApi({ fs: diskFs() });
    const version = await ctxVersion(project.root);
    const base = recordingContext(project, version);

    expect((await api.preview({ root: project.root, context: base })).status).toBe(200);
    expect(
      (await api.preview({ root: project.root, context: { ...base, sourceId: "src_other" } })).status,
    ).toBe(409);
    expect(
      (await api.preview({ root: project.root, context: { ...base, revision: 7 } })).status,
    ).toBe(422);
    expect(
      (await api.preview({ root: project.root, context: { ...base, transcriptVersion: 9 } })).status,
    ).toBe(409);

    const db = project.open();
    let otherSequence = "";
    try {
      const other = db.addSource({
        contentHash: "c".repeat(64),
        path: "assets/sources/other.mp4",
        mode: "copy",
        sizeBytes: 1,
        mtimeMs: 0,
        durationSeconds: 2,
        hasVideo: true,
        hasAudio: true,
      }, now, { activate: false });
      otherSequence = other.sequenceId;
    } finally {
      db.close();
    }
    const cross = await api.preview({
      root: project.root,
      context: { ...base, sequenceId: otherSequence },
    });
    expect(cross.status).toBe(409);
    expect(cross.body).toMatchObject({ code: "stale-context" });
  });

  it("needs a storyboard version when a preview or export sends a context (A06)", async () => {
    const project = newProject({ media: { fileName: "take.mp4" }, words: sampleWords(["one", "two"]) });
    await saveStoryboard(project.root, wordScene());
    const api = createStoryboardApi({ fs: diskFs() });
    const context = { ...recordingContext(project, ""), storyboardVersion: undefined };
    const preview = await api.preview({ root: project.root, context, geometry: GEOMETRY });
    expect(preview.status).toBe(422);
    expect(preview.body).toMatchObject({ code: "storyboard-version-required" });

    const exported = await startStoryboardExport(
      {
        fs: diskFs(),
        registry: await JobRegistry.open(createMemoryJobStore(), now),
        renderer: { render: vi.fn() },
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
        context,
      },
    );
    expect(exported.status).toBe(422);
    expect(exported.body).toMatchObject({ code: "storyboard-version-required" });
  });

  it("guards a stale storyboard version in resolve and look (A11)", async () => {
    const project = newProject({ media: { fileName: "take.mp4" }, words: sampleWords(["one", "two"]) });
    const document = beatSceneWithForTest();
    await saveStoryboard(project.root, document);
    const staleVersion = HASH;
    const context = JSON.stringify(recordingContext(project, staleVersion));
    const resolved = await createResolveApi({ fs: diskFs() }).get({
      root: project.root,
      t: "0",
      context,
    });
    expect(resolved.status).toBe(409);
    expect(resolved.body).toMatchObject({ code: "stale-version" });
    expect((resolved.body as { document: StoryboardDocument }).document).toEqual(document);

    const looked = await startLookForTest(diskFs(), {
      root: project.root,
      sceneId: "s1",
      context,
    });
    expect(looked.status).toBe(409);
    expect(looked.body).toMatchObject({ code: "stale-version" });
  });
});

function beatSceneWithForTest(): StoryboardDocument {
  return wordScene();
}

async function startLookDirect(
  fs: FileSystem,
  probe: (file: string) => Promise<MediaInfo>,
  body: Record<string, unknown>,
) {
  const { startLook } = await import("./look-api");
  return startLook(
    {
      fs,
      registry: await JobRegistry.open(createMemoryJobStore(), now),
      renderer: { render: vi.fn(), renderStill: vi.fn() },
      rendererIdentity: "test",
      rendererReady: () => true,
      probe,
    },
    body,
  );
}

async function startLookForTest(fs: FileSystem, body: Record<string, unknown>) {
  const { startLook } = await import("./look-api");
  return startLook(
    {
      fs,
      registry: await JobRegistry.open(createMemoryJobStore(), now),
      renderer: { render: vi.fn(), renderStill: vi.fn() },
      rendererIdentity: "test",
      rendererReady: () => true,
    },
    body,
  );
}
