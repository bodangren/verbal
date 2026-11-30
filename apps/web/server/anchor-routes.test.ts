import { afterEach, describe, expect, it, vi } from "vitest";
import { nodeFileSystem } from "@verbal/core";
import { JobRegistry, createMemoryJobStore } from "@verbal/core";
import type { SlideRenderer } from "@verbal/compose";
import { serializeStoryboard, type StoryboardDocument } from "@verbal/storyboard";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { createStoryboardApi, startStoryboardExport, storyboardVersion } from "./storyboard-api";
import { createResolveApi } from "./resolve-api";
import { startLook } from "./look-api";
import { createCommentsApi } from "./comments-api";
import { seedDraftTake, type TestProject } from "./test-project";

const projects: TestProject[] = [];
const now = () => new Date("2026-11-20T00:00:00.000Z");

afterEach(() => {
  while (projects.length > 0) projects.pop()!.cleanup();
  vi.restoreAllMocks();
});

function project(script: string, revision: string, options: { language?: "en" | "th"; locked?: boolean } = {}) {
  const language = options.language ?? "en";
  const scriptWords = language === "th" ? ["เด็ก", "เด็ก", "เล่น", "ได้"] : ["one", "two", "three", "four"];
  const seeded = seedDraftTake({
    script,
    takes: [{ words: scriptWords }],
    language,
  });
  projects.push(seeded.project);
  const document: StoryboardDocument = {
    schemaVersion: 2,
    scenes: [
      {
        id: "s1",
        anchor: {
          kind: "beats",
          scriptRevision: revision,
          startBeatId: "b0",
          endBeatId: "b0",
        },
        visual: "talk",
        layer: "full-frame",
        ...(options.locked === true ? { locked: true } : {}),
      },
    ],
  };
  return { ...seeded, document };
}

async function save(root: string, document: unknown) {
  await writeFile(path.join(root, "storyboard.json"), serializeStoryboard(document as StoryboardDocument));
}

async function exportDeps(root: string) {
  const registry = await JobRegistry.open(createMemoryJobStore(), now);
  const renderer: SlideRenderer = { render: vi.fn(async () => ({ frames: 1 })) as never };
  return {
    deps: {
      fs: nodeFileSystem,
      registry,
      renderer,
      run: vi.fn(async () => undefined),
      now,
      rendererReady: () => true,
      realpath: async (value: string) => value,
      probe: vi.fn(async () => ({ streams: [] })) as never,
    },
    registry,
    root,
  };
}

describe("storyboard preview and export with beat anchors", () => {
  it("resolves a beat anchor to the take's words and leaves the stored document alone", async () => {
    const { project: seeded, document } = project("one two three four.", "current-rev");
    const db = seeded.open();
    const revision = db.take("take-1")!.scriptRevision;
    db.close();
    document.scenes[0]!.anchor = {
      kind: "beats",
      scriptRevision: revision,
      startBeatId: "b0",
      endBeatId: "b0",
    };
    await save(seeded.root, document);
    const api = createStoryboardApi({ fs: nodeFileSystem });

    const response = await api.preview({ root: seeded.root });

    expect(response.status).toBe(200);
    expect((response.body as { scenes: { sceneId: string }[] }).scenes[0]?.sceneId).toBe("s1");
    const stored = (await api.load({ root: seeded.root })).body as { document: StoryboardDocument };
    expect(stored.document.scenes[0]?.anchor).toMatchObject({ kind: "beats", scriptRevision: revision });
  });

  it("resolves a Thai beat anchor from an S1 take", async () => {
    const script = "เด็กๆ เล่นได้";
    const seeded = seedDraftTake({
      script,
      takes: [{ words: ["เด็ก", "เด็ก", "เล่น", "ได้"] }],
      language: "th",
    });
    projects.push(seeded.project);
    const db = seeded.project.open();
    const revision = db.take("take-1")!.scriptRevision;
    db.close();
    await save(seeded.project.root, {
      schemaVersion: 2,
      scenes: [
        {
          id: "s1",
          anchor: { kind: "beats", scriptRevision: revision, startBeatId: "b0", endBeatId: "b0" },
          visual: "talk",
          layer: "full-frame",
        },
      ],
    });

    const response = await createStoryboardApi({ fs: nodeFileSystem }).preview({ root: seeded.project.root });
    expect(response.status).toBe(200);
  });

  it("refuses a stale beat anchor in preview with the scene id and reason", async () => {
    const { project: seeded, document } = project("one two three four.", "rev-old");
    await save(seeded.root, document);
    const response = await createStoryboardApi({ fs: nodeFileSystem }).preview({ root: seeded.root });

    expect(response.status).toBe(422);
    expect(response.body).toMatchObject({
      code: "unresolved-anchor",
      sceneIds: ["s1"],
      reasons: { s1: "stale-script" },
    });
  });

  it("refuses a stale beat anchor in export, including a locked scene", async () => {
    const { project: seeded, document } = project("one two three four.", "rev-old", { locked: true });
    await save(seeded.root, document);
    const { deps, root } = await exportDeps(seeded.root);
    const { sequenceId, revision } = (() => {
      const db = seeded.open();
      try {
        const view = db.view();
        return { sequenceId: view.sequenceId!, revision: view.revision };
      } finally {
        db.close();
      }
    })();

    const response = await startStoryboardExport(deps, {
      root,
      outputPath: path.join(root, "exports", "out.mp4"),
      brand: {
        title: { text: "Title" },
        outro: { text: "" },
        contact: { name: "Name" },
        lowerThird: { name: "Name" },
        loudnessLufs: -16,
      },
      sequenceId,
      revision,
    });

    expect(response.status, JSON.stringify(response.body)).toBe(422);
    expect(response.body).toMatchObject({
      code: "unresolved-anchor",
      sceneIds: ["s1"],
      reasons: { s1: "stale-script" },
    });
  });

  it("keeps a locked scene with a missing beat locked and refuses the export", async () => {
    const { project: seeded, document } = project("one two three four.", "rev-old", { locked: true });
    const db = seeded.open();
    const revision = db.take("take-1")!.scriptRevision;
    db.close();
    document.scenes[0]!.anchor = {
      kind: "beats",
      scriptRevision: revision,
      startBeatId: "b-missing",
      endBeatId: "b-missing",
    };
    await save(seeded.root, document);
    const { deps, root } = await exportDeps(seeded.root);
    const { sequenceId, revision: stateRevision } = (() => {
      const db2 = seeded.open();
      try {
        const view = db2.view();
        return { sequenceId: view.sequenceId!, revision: view.revision };
      } finally {
        db2.close();
      }
    })();

    const response = await startStoryboardExport(deps, {
      root,
      outputPath: path.join(root, "exports", "out.mp4"),
      brand: {
        title: { text: "Title" },
        outro: { text: "" },
        contact: { name: "Name" },
        lowerThird: { name: "Name" },
        loudnessLufs: -16,
      },
      sequenceId,
      revision: stateRevision,
    });

    expect(response.status).toBe(422);
    expect(response.body).toMatchObject({
      code: "unresolved-anchor",
      sceneIds: ["s1"],
      reasons: { s1: "invalid-anchor" },
    });
  });

  it("drops and reports a beat cue whose revision is stale", async () => {
    const { project: seeded, document } = project("one two three four.", "rev-old");
    const db = seeded.open();
    const revision = db.take("take-1")!.scriptRevision;
    db.close();
    document.scenes[0]!.anchor = {
      kind: "beats",
      scriptRevision: revision,
      startBeatId: "b0",
      endBeatId: "b0",
    };
    document.scenes[0] = {
      ...document.scenes[0]!,
      visual: "slide",
      template: "title",
      props: { card: { cueBeatId: "b0", cueTokenIndex: 0, cueScriptRevision: "rev-old" } },
    };
    await save(seeded.root, document);

    const response = await createStoryboardApi({ fs: nodeFileSystem }).preview({ root: seeded.root });
    expect(response.status).toBe(200);
    expect((response.body as { droppedCues: { sceneId: string; reason: string }[] }).droppedCues).toEqual([
      { sceneId: "s1", path: "card", reason: "stale-cue" },
    ]);
  });
});

describe("read-only routes report unresolved scenes", () => {
  it("resolve answers 422 with the reason when the selected scene is unresolved", async () => {
    const { project: seeded, document } = project("one two three four.", "rev-old");
    await save(seeded.root, document);
    const response = await createResolveApi({ fs: nodeFileSystem }).get({ root: seeded.root, scene: "s1" });
    expect(response.status).toBe(422);
    expect(response.body).toMatchObject({ code: "unresolved-anchor", reasons: { s1: "stale-script" } });
  });

  it("resolve reports unresolved scenes on a successful time lookup", async () => {
    const { project: seeded, document } = project("one two three four.", "rev-old");
    document.scenes.push({
      id: "s2",
      anchor: { kind: "words", sourceId: "", transcriptVersion: 0, startWordId: "w0", endWordId: "w3" },
      visual: "talk",
      layer: "full-frame",
    });
    await save(seeded.root, document);
    const response = await createResolveApi({ fs: nodeFileSystem }).get({ root: seeded.root, word: "w0" });
    expect(response.status).toBe(200);
    expect((response.body as { unresolvedScenes: { sceneId: string; reason: string }[] }).unresolvedScenes).toEqual([
      { sceneId: "s1", reason: "stale-script" },
    ]);
  });

  it("look answers 422 with the reason for an unresolved scene", async () => {
    const { project: seeded, document } = project("one two three four.", "rev-old");
    document.scenes[0] = { ...document.scenes[0]!, visual: "slide", template: "title" };
    await save(seeded.root, document);
    const registry = await JobRegistry.open(createMemoryJobStore(), now);
    const renderer = { renderStill: vi.fn(), render: vi.fn() } as never;
    const response = await startLook(
      { fs: nodeFileSystem, registry, renderer, rendererIdentity: "test", rendererReady: () => true },
      { root: seeded.root, sceneId: "s1" },
    );
    expect(response.status).toBe(422);
    expect(response.body).toMatchObject({ code: "unresolved-anchor", reasons: { s1: "stale-script" } });
  });

  it("comments marks an anchor on an unresolved scene as unresolved", async () => {
    const { project: seeded, document } = project("one two three four.", "rev-old");
    await save(seeded.root, document);
    await writeFile(
      path.join(seeded.root, "comments.json"),
      JSON.stringify({
        schemaVersion: 1,
        comments: [
          {
            id: "c1",
            anchor: { kind: "scene", sceneId: "s1" },
            text: "Check this scene",
            createdAt: "2026-11-20T00:00:00.000Z",
          },
        ],
      }),
    );

    const response = await createCommentsApi({ fs: nodeFileSystem }).get({ root: seeded.root });
    expect(response.status).toBe(200);
    const comments = (response.body as { comments: { status: string; errorCode: string | null }[] }).comments;
    expect(comments[0]).toMatchObject({ status: "unresolved", errorCode: "unresolved-anchor" });
  });
});

describe("schema 1 word anchors", () => {
  it("binds in memory for preview but keeps the GET version", async () => {
    const seeded = seedDraftTake({ script: "one two three four.", takes: [{ words: ["one", "two", "three", "four"] }] });
    projects.push(seeded.project);
    await writeFile(
      path.join(seeded.project.root, "storyboard.json"),
      JSON.stringify({
        schemaVersion: 1,
        scenes: [
          {
            id: "s1",
            anchor: { startWordId: "w0", endWordId: "w3" },
            visual: "talk",
            layer: "full-frame",
          },
        ],
      }),
    );
    const api = createStoryboardApi({ fs: nodeFileSystem });
    const before = (await api.load({ root: seeded.project.root })).body as { version: string };

    const preview = await api.preview({ root: seeded.project.root });
    expect(preview.status, JSON.stringify(preview.body)).toBe(200);

    const after = (await api.load({ root: seeded.project.root })).body as {
      version: string;
      document: StoryboardDocument;
    };
    expect(after.version).toBe(before.version);
    expect(after.document.scenes[0]?.anchor).toMatchObject({ sourceId: "", transcriptVersion: 0 });
    expect(storyboardVersion(after.document)).toBe(before.version);
  });
});
