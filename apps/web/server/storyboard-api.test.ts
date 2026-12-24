import { createHash, randomUUID } from "node:crypto";
import { existsSync, readdirSync, statSync, utimesSync } from "node:fs";
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename as renameFile,
  rm,
  symlink,
  link,
  unlink as unlinkFile,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { JobRegistry, createMemoryJobStore, type FileSystem } from "@verbal/core";
import { hashScriptSnapshot, LINKED_SOURCE_CHANGED_MESSAGE, ProjectDb } from "@verbal/core/project-db";
import type { Operation } from "@verbal/sequence";
import { openSpeechDatabase } from "./speech-db";
import { isVerbalProvenance, type ProvenanceManifest, type SlideManifest, type SlideRenderer } from "@verbal/compose";
import { splitBeats } from "@verbal/takes";
import {
  STORYBOARD_SCHEMA_VERSION,
  serializeStoryboard,
  type StoryboardDocument,
} from "@verbal/storyboard";

import { ExportError, spawnProcess, type MediaInfo } from "@verbal/media";
import {
  createStoryboardApi,
  sliceAudioItems,
  startStoryboardExport,
  storyboardVersion,
} from "./storyboard-api";
import {
  makeTestProject,
  sampleWords,
  type TestProject,
  type TestProjectOptions,
} from "./test-project";

/** Real-disk file system with small maps so publication assertions stay readable. */
type DiskFs = FileSystem & { files: Map<string, string>; directories: Set<string> };

const now = () => new Date("2026-11-20T00:00:00.000Z");
const identity = async (value: string) => value;
const jobRegistry = () => JobRegistry.open(createMemoryJobStore(), now);
const ASSET_ID = "b".repeat(64);
const HASH_A = "a".repeat(64);

const MANIFEST: SlideManifest = {
  frames: 10,
  fps: 10,
  width: 320,
  height: 180,
  hasAlpha: true,
  pattern: "element-%02d.png",
};

const BRAND = {
  title: { text: "Title" },
  outro: { text: "Outro" },
  contact: { name: "Name" },
  lowerThird: { name: "Name" },
  loudnessLufs: -16,
};

const STORYBOARD: StoryboardDocument = {
  schemaVersion: STORYBOARD_SCHEMA_VERSION,
  scenes: [
    {
      id: "s1",
      anchor: { kind: "words", sourceId: "", transcriptVersion: 0, startWordId: "w0", endWordId: "w1" },
      visual: "slide",
      layer: "speaker-inset",
      template: "title",
      props: { title: "Hello" },
    },
  ],
};

const OTHER_STORYBOARD: StoryboardDocument = {
  schemaVersion: STORYBOARD_SCHEMA_VERSION,
  scenes: [
    {
      id: "s1",
      anchor: { kind: "words", sourceId: "", transcriptVersion: 0, startWordId: "w0", endWordId: "w0" },
      visual: "talk",
      layer: "full-frame",
    },
  ],
};

const SEED_WORDS = sampleWords(["one", "two"]);
const THREE_WORDS = [
  { id: "w0", text: "one", start: 0, end: 1 },
  { id: "w1", text: "two", start: 1, end: 2 },
  { id: "w2", text: "three", start: 2, end: 3 },
];
const FOUR_WORDS = [...THREE_WORDS, { id: "w3", text: "four", start: 3, end: 4 }];
const MEDIA: NonNullable<TestProjectOptions["media"]> = {
  fileName: "take.mp4",
  durationSeconds: 10,
};

const projects: TestProject[] = [];

beforeEach(() => {
  vi.stubEnv("SPEECH_PROVIDER", "fake");
});

afterEach(() => {
  vi.unstubAllEnvs();
  while (projects.length > 0) {
    projects.pop()?.cleanup();
  }
  vi.restoreAllMocks();
});

function diskFs(): DiskFs {
  const files = new Map<string, string>();
  const directories = new Set<string>();
  return {
    files,
    directories,
    async mkdir(target: string) {
      await mkdir(target, { recursive: true });
      directories.add(target);
    },
    async readFile(target: string) {
      return readFile(target, "utf8");
    },
    async writeFileDurable(target: string, data: string) {
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, data);
      files.set(target, data);
    },
    async rename(from: string, to: string) {
      const data = await readFile(from, "utf8");
      await mkdir(path.dirname(to), { recursive: true });
      await renameFile(from, to);
      files.delete(from);
      files.set(to, data);
    },
    async unlink(target: string) {
      await unlinkFile(target);
      files.delete(target);
    },
  };
}

function newProject(options: TestProjectOptions = {}) {
  const project = makeTestProject(options);
  projects.push(project);
  return { project, root: project.root, fs: diskFs() };
}

function seeded(options: TestProjectOptions = {}) {
  return newProject({ media: MEDIA, words: SEED_WORDS, ...options });
}

function out(root: string, name: string): string {
  return path.join(root, "exports", name);
}

function saveStoryboard(root: string, document: unknown): Promise<void> {
  return writeFile(path.join(root, "storyboard.json"), JSON.stringify(document));
}

type StoryboardApi = ReturnType<typeof createStoryboardApi>;

/** Saves through the API with the version the server currently holds. */
async function saveVersioned(
  api: StoryboardApi,
  root: string,
  document: unknown,
  expectedVersion?: string,
) {
  const version =
    expectedVersion ??
    ((await api.load({ root })).body as { version: string }).version;
  return api.save({ root, document, expectedVersion: version });
}

function editProject(project: TestProject, op: Operation): void {
  const db = project.open();
  try {
    const view = db.view();
    const outcome = db.applyOperation(
      { opId: randomUUID(), sequenceId: view.sequenceId!, expectedRevision: view.revision, op },
      "test edit",
    );
    if (outcome.status !== 200) throw new Error(`edit refused: ${outcome.code}`);
  } finally {
    db.close();
  }
}

function sourcePath(project: TestProject): string {
  const db = project.open();
  try {
    const source = db.activeSource();
    if (source === null) throw new Error("no source");
    return source.mode === "copy" ? path.join(project.root, source.path) : source.path;
  } finally {
    db.close();
  }
}

/**
 * `lstat` for a fixture that mixes the in-memory fs with the real disk: a path
 * in the fake fs answers from its bytes, every other path from the real disk.
 * A real error keeps its code (ENOENT, ENOTDIR, ...), so the fake and the disk
 * agree.
 */
function fsOverDiskLstat(fs: DiskFs) {
  return async (target: string) => {
    const bytes = fs.files.get(target);
    if (bytes !== undefined) {
      return {
        dev: 1,
        ino: 1,
        size: Buffer.byteLength(bytes),
        mtimeMs: 1,
        isSymbolicLink: () => false,
      };
    }
    const info = await lstat(target);
    return {
      dev: info.dev,
      ino: info.ino,
      size: info.size,
      mtimeMs: info.mtimeMs,
      isSymbolicLink: () => info.isSymbolicLink(),
    };
  };
}

/** The active sequence id and revision of a fixture. */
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

function clipId(project: TestProject): string {
  const db = project.open();
  try {
    const item = db.view().items[0];
    if (item === undefined || item.kind !== "clip") throw new Error("no clip");
    return item.id;
  } finally {
    db.close();
  }
}

/** Registers a real linked (external) file as the project's active source. */
async function addLinkedSource(project: TestProject): Promise<string> {
  const bytes = "linked-media-bytes";
  const file = path.join(project.root, "linked-take.mp4");
  await writeFile(file, bytes);
  const info = statSync(file);
  const db = project.open();
  try {
    const added = db.addSource({
      contentHash: createHash("sha256").update(bytes).digest("hex"),
      path: file,
      mode: "external",
      sizeBytes: info.size,
      mtimeMs: Math.round(info.mtimeMs),
      durationSeconds: 10,
      hasVideo: true,
      hasAudio: true,
    });
    db.addTranscriptVersion(added.source.id, {
      engine: "test",
      language: "en",
      words: SEED_WORDS,
    });
  } finally {
    db.close();
  }
  return file;
}

/** Mocks ffmpeg for the concat step by writing the output file it names. */
function concatWritingRun(fs: DiskFs) {
  return async (_file: string, args: readonly string[]) => {
    const f = args.indexOf("-f");
    if (f !== -1 && args[f + 1] === "concat") {
      const out = args[args.length - 1];
      if (out !== undefined) {
        await fs.writeFileDurable(out, "assembled");
      }
    }
  };
}

describe("storyboard document API", () => {
  it("loads an empty storyboard and its version when none exists", async () => {
    const { fs, root } = seeded();
    const api = createStoryboardApi({ fs });

    const response = await api.load({ root: root });

    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      document: { schemaVersion: STORYBOARD_SCHEMA_VERSION, scenes: [] },
      version: createHash("sha256")
        .update(serializeStoryboard({ schemaVersion: STORYBOARD_SCHEMA_VERSION, scenes: [] }))
        .digest("hex"),
    });
  });

  it("saves and reloads a storyboard with a stable version", async () => {
    const { fs, root } = seeded();
    const api = createStoryboardApi({ fs });
    const emptyVersion = (
      (await api.load({ root })).body as { version: string }
    ).version;

    const saved = await api.save({
      root,
      document: STORYBOARD,
      expectedVersion: emptyVersion,
    });

    expect(saved.status).toBe(200);
    const savedBody = saved.body as { document: StoryboardDocument; version: string };
    const version = savedBody.version;
    expect(version).toMatch(/^[0-9a-f]{64}$/);
    expect(version).not.toBe(emptyVersion);
    expect(savedBody.document.scenes[0]?.anchor).toMatchObject({
      kind: "words",
      transcriptVersion: 1,
    });
    expect(await api.load({ root })).toMatchObject({
      status: 200,
      body: { document: savedBody.document, version },
    });
    const raw = await readFile(path.join(root, "storyboard.json"), "utf8");
    expect(raw).toBe(serializeStoryboard(savedBody.document));
  });

  it("answers 409 for a stale expectedVersion and writes nothing", async () => {
    const { fs, root } = seeded();
    const api = createStoryboardApi({ fs });
    const emptyVersion = (
      (await api.load({ root })).body as { version: string }
    ).version;
    const first = await api.save({
      root,
      document: STORYBOARD,
      expectedVersion: emptyVersion,
    });
    const firstBody = first.body as { document: StoryboardDocument; version: string };
    const currentVersion = firstBody.version;

    const stale = await api.save({
      root,
      document: OTHER_STORYBOARD,
      expectedVersion: emptyVersion,
    });

    expect(stale.status).toBe(409);
    expect(stale.body).toMatchObject({
      code: "stale-version",
      document: firstBody.document,
      version: currentVersion,
    });
    const raw = await readFile(path.join(root, "storyboard.json"), "utf8");
    expect(raw).toBe(serializeStoryboard(firstBody.document));
  });

  it("refuses a missing or malformed expectedVersion and writes nothing", async () => {
    const { fs, root } = seeded();
    const api = createStoryboardApi({ fs });

    for (const expectedVersion of [undefined, "", "abc", "A".repeat(64)]) {
      const response = await api.save({
        root,
        document: STORYBOARD,
        expectedVersion,
      });

      expect(response.status).toBe(400);
    }
    await expect(readFile(path.join(root, "storyboard.json"))).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  it("lets only one of two same-version writers win", async () => {
    const { fs, root } = seeded();
    const api = createStoryboardApi({ fs });
    const emptyVersion = (
      (await api.load({ root })).body as { version: string }
    ).version;

    const responses = await Promise.all([
      api.save({ root, document: STORYBOARD, expectedVersion: emptyVersion }),
      api.save({ root, document: OTHER_STORYBOARD, expectedVersion: emptyVersion }),
    ]);

    expect(responses.map((response) => response.status).sort()).toEqual([200, 409]);
    const winner = responses.find((response) => response.status === 200);
    const raw = await readFile(path.join(root, "storyboard.json"), "utf8");
    expect(raw).toBe(serializeStoryboard((winner?.body as { document: unknown }).document as never));
  });

  it("rejects an invalid storyboard after a matching version", async () => {
    const { fs, root } = seeded();
    const api = createStoryboardApi({ fs });

    expect((await saveVersioned(api, root, { scenes: [] })).status).toBe(400);
  });

  it("rejects a relative root", async () => {
    const api = createStoryboardApi({ fs: diskFs() });

    expect((await api.load({ root: "demo" })).status).toBe(400);
  });

  it("answers 410 and writes nothing on an old folder", async () => {
    const parent = await mkdtemp(path.join(tmpdir(), "verbal-storyboard-old-"));
    const root = path.join(parent, "old");
    await mkdir(root, { recursive: true });
    await writeFile(path.join(root, "project.json"), "{}");
    try {
      const api = createStoryboardApi();

      const response = await api.save({
        root,
        document: { schemaVersion: 1, scenes: [] },
        expectedVersion: "0".repeat(64),
      });

      expect(response.status).toBe(410);
      expect(response.body).toMatchObject({ code: "old-project" });
      await expect(readFile(path.join(root, "storyboard.json"))).rejects.toMatchObject({
        code: "ENOENT",
      });
    } finally {
      await rm(parent, { recursive: true, force: true });
    }
  });

  it("answers 404 on a folder with no project", async () => {
    const parent = await mkdtemp(path.join(tmpdir(), "verbal-storyboard-missing-"));
    const root = path.join(parent, "empty");
    await mkdir(root, { recursive: true });
    try {
      const api = createStoryboardApi();

      const response = await api.save({
        root,
        document: { schemaVersion: 1, scenes: [] },
        expectedVersion: "0".repeat(64),
      });

      expect(response.status).toBe(404);
    } finally {
      await rm(parent, { recursive: true, force: true });
    }
  });
});

describe("storyboard schema 2 document API", () => {
  const SCHEMA_1 = {
    schemaVersion: 1,
    scenes: [
      {
        id: "s1",
        anchor: { startWordId: "w0", endWordId: "w0" },
        visual: "slide",
        layer: "speaker-inset",
        template: "title",
        locked: true,
        disabled: true,
      },
    ],
  };

  it("keeps the canonical version of a schema 1 file on a read-only load", async () => {
    const { fs, root } = seeded();
    const api = createStoryboardApi({ fs });
    await saveStoryboard(root, SCHEMA_1);
    const file = path.join(root, "storyboard.json");
    const before = await readFile(file, "utf8");

    const loaded = await api.load({ root });
    const after = await readFile(file, "utf8");

    expect(loaded.status).toBe(200);
    expect((loaded.body as { document: { schemaVersion: number } }).document.schemaVersion).toBe(1);
    expect((loaded.body as { version: string }).version).toMatch(/^[0-9a-f]{64}$/);
    expect(after).toBe(before);
  });

  it("ignores an in-memory binding when hashing a schema 1 document", async () => {
    const { fs, root } = seeded();
    const api = createStoryboardApi({ fs });
    await saveStoryboard(root, SCHEMA_1);
    const loaded = (await api.load({ root })).body as { document: StoryboardDocument };
    const version = storyboardVersion(loaded.document);
    const anchor = loaded.document.scenes[0]?.anchor;
    if (anchor?.kind !== "words") {
      throw new Error("the schema 1 scene must parse to a word anchor");
    }
    loaded.document.scenes[0]!.anchor = {
      ...anchor,
      sourceId: "recording-1",
      transcriptVersion: 7,
    };

    expect(storyboardVersion(loaded.document)).toBe(version);
  });

  it("changes the version and writes schema 2 only on an explicit save", async () => {
    const { fs, root } = seeded();
    const api = createStoryboardApi({ fs });
    await saveStoryboard(root, SCHEMA_1);
    const loaded = await api.load({ root });
    const readVersion = (loaded.body as { version: string }).version;

    const saved = await api.save({
      root,
      document: (loaded.body as { document: unknown }).document,
      expectedVersion: readVersion,
    });

    expect(saved.status).toBe(200);
    const body = saved.body as { document: StoryboardDocument; version: string };
    expect(body.document.schemaVersion).toBe(2);
    expect(body.document.scenes[0]).toMatchObject({ locked: true, disabled: true });
    expect(body.version).not.toBe(readVersion);
    expect((await api.load({ root })).body).toMatchObject({ version: body.version });
    const raw = JSON.parse(await readFile(path.join(root, "storyboard.json"), "utf8"));
    expect(raw.schemaVersion).toBe(2);
  });

  it("round-trips a beat anchor through an explicit save without inventing token defaults", async () => {
    const { fs, root } = seeded();
    const api = createStoryboardApi({ fs });
    const emptyVersion = ((await api.load({ root })).body as { version: string }).version;
    const document = {
      schemaVersion: 2,
      scenes: [
        {
          id: "s1",
          anchor: {
            kind: "beats",
            scriptRevision: "script-1",
            startBeatId: "b0",
            endBeatId: "b0",
          },
          visual: "talk",
          layer: "full-frame",
          locked: true,
          disabled: true,
        },
      ],
    };

    const saved = await api.save({ root, document, expectedVersion: emptyVersion });
    expect(saved.status).toBe(200);
    const stored = ((await api.load({ root })).body as { document: StoryboardDocument }).document;
    const anchor = stored.scenes[0]?.anchor as Record<string, unknown>;
    expect(anchor).toEqual(document.scenes[0]?.anchor);
    expect(stored.scenes[0]).toMatchObject({ locked: true, disabled: true });
  });

  it("refuses a beat anchor that needs seconds before the resolver exists", async () => {
    const { fs, root } = seeded();
    const api = createStoryboardApi({ fs });
    await saveStoryboard(root, {
      schemaVersion: 2,
      scenes: [
        {
          id: "s1",
          anchor: {
            kind: "beats",
            scriptRevision: "script-1",
            startBeatId: "b0",
            endBeatId: "b0",
          },
          visual: "talk",
          layer: "full-frame",
        },
      ],
    });

    const response = await api.preview({ root });

    expect(response.status).toBe(422);
    expect(response.body).toMatchObject({ code: "unresolved-anchor" });
  });
});

describe("walkthrough regression: schema 1 anchors after edits", () => {
  const WALKTHROUGH_DOCUMENT = {
    schemaVersion: 1,
    scenes: [
      {
        id: "s1",
        anchor: { startWordId: "w0", endWordId: "w1" },
        visual: "slide",
        layer: "speaker-inset",
        template: "title",
        props: { title: "Walkthrough" },
      },
      {
        id: "g1",
        anchor: { startWordId: "w0", endWordId: "w0" },
        visual: "generated-image",
        layer: "full-frame",
      },
      {
        id: "v1",
        anchor: { startWordId: "w1", endWordId: "w1" },
        visual: "generated-video",
        layer: "full-frame",
      },
    ],
  };

  it("previews legacy anchors after cleanup and a deleted selection (Red)", async () => {
    const { fs, root, project } = seeded({
      words: [
        { id: "w0", text: "hello", start: 0, end: 0.6 },
        { id: "w1", text: "um", start: 0.6, end: 0.9 },
        { id: "w2", text: "world", start: 0.9, end: 2 },
      ],
    });
    await saveStoryboard(root, WALKTHROUGH_DOCUMENT);
    const clipId = (() => {
      const db = project.open();
      try {
        const item = db.view().items.find((candidate) => candidate.kind === "clip");
        if (item === undefined) throw new Error("no clip");
        return item.id;
      } finally {
        db.close();
      }
    })();
    // Cleanup removes "um"; the deleted selection removes "hello" and "world".
    editProject(project, { kind: "cut", targets: [{ itemId: clipId, inSeconds: 0.6, outSeconds: 0.9 }] });
    editProject(project, { kind: "cut", targets: [{ itemId: clipId, inSeconds: 0, outSeconds: 0.6 }] });

    const response = await createStoryboardApi({ fs }).preview({ root, tier: "fast" });
    expect(response.status).toBe(200);
  });
});

describe("storyboard save binding (V2 A01, A02)", () => {
  it("binds an unbound word anchor on save and hashes the written bytes (A01)", async () => {
    const { fs, root, project } = seeded();
    const api = createStoryboardApi({ fs });
    await saveStoryboard(root, STORYBOARD);
    const loaded = (await api.load({ root })).body as { document: StoryboardDocument; version: string };
    const before = loaded.document.scenes[0]?.anchor;
    expect(before).toMatchObject({ kind: "words", sourceId: "", transcriptVersion: 0 });

    const saved = await api.save({
      root,
      document: loaded.document,
      expectedVersion: loaded.version,
    });
    expect(saved.status).toBe(200);
    const body = saved.body as { document: StoryboardDocument; version: string };
    expect(body.document.scenes[0]?.anchor).toMatchObject({
      kind: "words",
      sourceId: project.sourceId,
      transcriptVersion: 1,
    });
    expect(body.version).toBe(storyboardVersion(body.document));
    expect((await api.load({ root })).body).toMatchObject({ version: body.version });
  });

  it("refuses reversed beats against the preview pointer snapshot (A02)", async () => {
    const { fs, root } = seeded();
    const beats = splitBeats("One two. Three four.", "en");
    const snapshotJson = JSON.stringify(beats.map((beat) => ({ beatId: beat.id, text: beat.text })));
    const scriptRevision = hashScriptSnapshot(snapshotJson);
    const db = ProjectDb.open(root);
    try {
      const preview = db.addPreviewSource({
        previewIdentity: HASH_A,
        mediaHash: HASH_A,
        path: "cache/preview.wav",
        sizeBytes: 1,
        mtimeMs: 0,
        durationSeconds: 4,
      });
      db.addTranscriptVersion(preview.source.id, {
        engine: "fake-t2a",
        language: "en",
        words: sampleWords(["One", "two", "Three", "four"]),
      });
      db.setPreviewPointer({
        sourceId: preview.source.id,
        sequenceId: preview.sequenceId,
        transcriptVersion: 1,
        scriptRevision,
        settingsHash: HASH_A,
        orderedKeysHash: HASH_A,
        beatKeysHash: HASH_A,
        bytesHash: HASH_A,
        timingHash: HASH_A,
        previewIdentity: HASH_A,
        snapshotJson,
      });
    } finally {
      db.close();
    }
    const api = createStoryboardApi({ fs });
    const emptyVersion = ((await api.load({ root })).body as { version: string }).version;
    const response = await api.save({
      root,
      expectedVersion: emptyVersion,
      document: {
        schemaVersion: 2,
        scenes: [
          {
            id: "s1",
            anchor: {
              kind: "beats",
              scriptRevision,
              startBeatId: beats[1]!.id,
              endBeatId: beats[0]!.id,
            },
            visual: "talk",
            layer: "full-frame",
          },
        ],
      },
    });
    expect(response.status).toBe(422);
    expect(response.body).toMatchObject({ code: "invalid-anchor" });
  });

  it("refuses reversed beats across different beats (A02)", async () => {
    const { fs, root } = seeded();
    const beats = splitBeats("One two. Three four.", "en");
    const snapshotJson = JSON.stringify(beats.map((beat) => ({ beatId: beat.id, text: beat.text })));
    const scriptRevision = hashScriptSnapshot(snapshotJson);
    const db = ProjectDb.open(root);
    try {
      db.saveEditorScript({
        scriptText: "One two. Three four.",
        snapshotJson,
        scriptRevision,
        speechSettingsJson: "{}",
        settingsHash: HASH_A,
      });
    } finally {
      db.close();
    }
    const api = createStoryboardApi({ fs });
    const emptyVersion = ((await api.load({ root })).body as { version: string }).version;
    const response = await api.save({
      root,
      expectedVersion: emptyVersion,
      document: {
        schemaVersion: 2,
        scenes: [
          {
            id: "s1",
            anchor: {
              kind: "beats",
              scriptRevision,
              startBeatId: beats[1]!.id,
              endBeatId: beats[0]!.id,
            },
            visual: "talk",
            layer: "full-frame",
          },
        ],
      },
    });
    expect(response.status).toBe(422);
    expect(response.body).toMatchObject({ code: "invalid-anchor" });
  });
});

describe("storyboard preview API", () => {
  it("plans a fast preview with placeholders", async () => {
    const { fs, root } = seeded();
    const api = createStoryboardApi({ fs });
    await saveVersioned(api, root, STORYBOARD);

    const response = await api.preview({
      root: root,
      tier: "fast",
      geometry: { fps: 10, width: 320, height: 180 },
    });

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ tier: "fast", scenes: [{ source: "placeholder" }] });
  });

  it("plans renders on the full tier", async () => {
    const { fs, root } = seeded();
    const api = createStoryboardApi({ fs });
    await saveVersioned(api, root, STORYBOARD);

    const response = await api.preview({ root: root, tier: "full" });

    expect(response.body).toMatchObject({ tier: "full", scenes: [{ source: "render" }] });
  });

  it("reports a missing transcript as not found", async () => {
    const { fs, root } = newProject();
    const api = createStoryboardApi({ fs });

    expect((await api.preview({ root })).status).toBe(404);
  });

  it("reads Thai and English words from the adapter view", async () => {
    const { fs, root, project } = seeded({
      words: sampleWords(["สวัสดี", "hello", "world"]),
    });
    const api = createStoryboardApi({ fs });
    await saveVersioned(api, root, {
      schemaVersion: 1,
      scenes: [
        {
          id: "t1",
          anchor: { kind: "words", sourceId: "", transcriptVersion: 0, startWordId: "w0", endWordId: "w2" },
          visual: "talk",
          layer: "full-frame",
        },
      ],
    });

    const response = await api.preview({ root, tier: "fast" });

    expect(response.status).toBe(200);
    const db = project.open();
    try {
      expect(db.readTranscriptView()?.words.map((word) => word.text)).toEqual([
        "สวัสดี",
        "hello",
        "world",
      ]);
    } finally {
      db.close();
    }
    const scene = (response.body as { scenes: { playSeconds?: number }[] }).scenes[0];
    expect(scene?.playSeconds).toBeGreaterThan(0);
  });

  it("reports the cut length of a talk scene, not its source span", async () => {
    const fixture = seeded({ words: FOUR_WORDS });
    const { fs, root, project } = fixture;
    editProject(project, {
      kind: "insertGap",
      at: { itemId: clipId(project), atSeconds: 3.5 },
      seconds: 1.5,
    });
    editProject(project, {
      kind: "cut",
      targets: [{ itemId: clipId(project), inSeconds: 1, outSeconds: 2 }],
    });
    const api = createStoryboardApi({ fs });
    await saveVersioned(api, root, {
      schemaVersion: 1,
      scenes: [
        {
          id: "t1",
          anchor: { kind: "words", sourceId: "", transcriptVersion: 0, startWordId: "w0", endWordId: "w3" },
          visual: "talk",
          layer: "full-frame",
        },
      ],
    });

    const response = await api.preview({ root, tier: "fast" });
    const scene = (
      response.body as {
        scenes: { startSeconds: number; endSeconds: number; playSeconds?: number }[];
      }
    ).scenes[0];

    // The source span stays 0-4 s. The cut removes second 2 exactly, and the
    // compiled sequence adds the inserted 1.5 s of silence back.
    expect(scene?.startSeconds).toBe(0);
    expect(scene?.endSeconds).toBe(4);
    expect(scene?.playSeconds).toBeCloseTo(10 - 1 + 1.5, 3);
  });

  it("reports the compiled play time of a slide scene, as the export plays it", async () => {
    const { fs, root } = seeded();
    const api = createStoryboardApi({ fs });
    await saveVersioned(api, root, STORYBOARD);

    const response = await api.preview({ root: root, tier: "fast" });

    const playSeconds = (response.body as { scenes: { playSeconds?: number }[] }).scenes[0]
      ?.playSeconds;
    expect(playSeconds).toBeGreaterThan(0);
  });
});

/** A rendered step in the step audio format; fake step files have no streams to probe. */
const STEREO_STEP: MediaInfo = {
  durationSeconds: 1,
  formatName: "mov,mp4,m4a,3gp,3g2,mj2",
  sizeBytes: 1,
  streams: [{ index: 1, kind: "audio", codec: "aac", sampleRate: 48_000, channels: 2 }],
};

/** The rendered-file probe that task S8b adds to the export deps (FR9). */
type PlannedProbeOutput = (file: string) => Promise<{
  durationSeconds: number | null;
  videoSeconds: number | null;
  frameCount: number;
}>;

type ExportDeps = Parameters<typeof startStoryboardExport>[0] & {
  probeOutput?: PlannedProbeOutput;
};

/** The options of an export start. */
type ExportOptions = NonNullable<Parameters<typeof startStoryboardExport>[2]>;

/**
 * Fills the revision that the current view shows unless the test names one.
 *
 * The planned duration of the export plan is kept, so a default `probeOutput`
 * answers the plan itself. A test that names its own probe reads the plan from
 * `options.onPlanned`.
 */
async function startExport(
  givenDeps: ExportDeps,
  body: Record<string, unknown>,
  options: ExportOptions = {},
): Promise<Awaited<ReturnType<typeof startStoryboardExport>>> {
  const planned = { seconds: 0 };
  const geometry = body.geometry as { fps?: number } | undefined;
  const fps = geometry?.fps ?? 30;
  const deps: ExportDeps = {
    probeStep: async () => STEREO_STEP,
    probeOutput: async () => ({
      durationSeconds: planned.seconds,
      videoSeconds: planned.seconds,
      frameCount: Math.round(planned.seconds * fps),
    }),
    ...givenDeps,
  };
  const withPlanned: ExportOptions = {
    ...options,
    onPlanned: (durationSeconds: number) => {
      planned.seconds = durationSeconds;
      options.onPlanned?.(durationSeconds);
    },
  };
  if (body.sequenceId !== undefined || body.revision !== undefined) {
    return startStoryboardExport(deps, body, withPlanned);
  }
  const db = ProjectDb.open(String(body.root));
  let sequenceId: string;
  let revision: number;
  try {
    const view = db.view();
    sequenceId = view.sequenceId ?? "seq_missing";
    revision = view.revision;
  } finally {
    db.close();
  }
  return startStoryboardExport(deps, { ...body, sequenceId, revision }, withPlanned);
}

describe("storyboard export API", () => {
  async function setup(options: {
    media: boolean;
    storyboard?: unknown;
    words?: typeof THREE_WORDS;
  }) {
    const fixture = options.media
      ? seeded(options.words === undefined ? {} : { words: options.words })
      : newProject();
    const { fs, root } = fixture;
    await saveStoryboard(root, options.storyboard ?? STORYBOARD);
    const registry = await jobRegistry();
    const renderer: SlideRenderer = {
      render: vi.fn(async (_request, options) => {
        const manifest = {
          ...MANIFEST,
          frames: Math.max(1, Math.round(_request.durationSeconds * _request.fps)),
          fps: _request.fps,
          width: _request.width,
          height: _request.height,
        };
        for (let frame = 0; frame < manifest.frames; frame += 1) {
          const file = manifest.pattern.replace("%02d", String(frame).padStart(2, "0"));
          await writeFile(path.join(options.outputDirectory, file), "frame");
        }
        return manifest;
      }),
    };
    const run = vi.fn(concatWritingRun(fs));
    return { ...fixture, registry, renderer, run };
  }

  it("rejects a project without media", async () => {
    const { fs, root, registry, renderer, run } = await setup({ media: false });

    const response = await startExport(
      { fs, registry, renderer, run, now, rendererReady: () => true },
      { root, outputPath: out(root, "final.mp4"), brand: BRAND },
    );

    expect(response.status).toBe(400);
  });

  it("answers 409 before a job starts when the linked source changed on disk", async () => {
    const { fs, root, project, registry, renderer, run } = await setup({ media: true });
    const file = await addLinkedSource(project);
    utimesSync(file, new Date(), new Date(1_700_000_100_000));
    const before = registry.list().length;

    const response = await startExport(
      { fs, registry, renderer, run, now, rendererReady: () => true },
      { root, outputPath: out(root, "final.mp4"), brand: BRAND },
    );

    expect(response.status).toBe(409);
    expect(response.body).toEqual({
      code: "source-changed",
      error: LINKED_SOURCE_CHANGED_MESSAGE,
    });
    expect(registry.list().length).toBe(before);
  });

  it("starts the export when the linked source still matches", async () => {
    const { fs, root, project, registry, renderer, run } = await setup({ media: true });
    await addLinkedSource(project);

    const response = await startExport(
      { fs, registry, renderer, run, now, rendererReady: () => true },
      { root, outputPath: out(root, "final.mp4"), brand: BRAND },
    );

    expect(response.status).toBe(202);
  });

  it("refuses a renderer-dependent export when Remotion is not installed", async () => {
    const { fs, root, registry, renderer, run } = await setup({ media: true });
    const before = registry.list().length;

    const response = await startExport(
      { fs, registry, renderer, run, now, rendererReady: () => false },
      { root, outputPath: out(root, "final.mp4"), brand: BRAND },
    );

    expect(response.status).toBe(503);
    expect((response.body as { error: string }).error).toContain("remotion");
    expect(registry.list().length).toBe(before);
  });

  it("starts a renderer-dependent export when Remotion is installed", async () => {
    const { fs, root, registry, renderer, run } = await setup({ media: true });

    const response = await startExport(
      { fs, registry, renderer, run, now, rendererReady: () => true },
      { root, outputPath: out(root, "final.mp4"), brand: BRAND },
    );

    expect(response.status).toBe(202);
  });

  it("starts an export for a talk-only storyboard", async () => {
    const { fs, root, registry, renderer, run } = await setup({
      media: true,
      storyboard: {
        schemaVersion: 1,
        scenes: [
          {
            id: "talk",
            anchor: { kind: "words", sourceId: "", transcriptVersion: 0, startWordId: "w0", endWordId: "w1" },
            visual: "talk",
            layer: "full-frame",
          },
        ],
      },
    });

    const response = await startExport(
      { fs, registry, renderer, run, now, rendererReady: () => true },
      { root, outputPath: out(root, "final.mp4"), brand: BRAND },
    );

    expect(response.status).toBe(202);
    const jobId = (response.body as { id: string }).id;

    for (let attempt = 0; attempt < 100; attempt += 1) {
      const status = registry.get(jobId)?.status;
      if (status === "done" || status === "failed") {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }

    expect(registry.get(jobId)).toMatchObject({ status: "done" });
    const rangeCall = run.mock.calls.find((call) => {
      const args = (call as unknown[])[1];
      return Array.isArray(args) && args.includes("-ss");
    });
    expect(rangeCall).toBeDefined();
  });

  it("renders a disabled slide as talk between active slides", async () => {
    const { fs, root, registry, renderer, run } = await setup({
      media: true,
      words: THREE_WORDS,
      storyboard: {
        schemaVersion: 1,
        scenes: [
          {
            id: "s0",
            anchor: { kind: "words", sourceId: "", transcriptVersion: 0, startWordId: "w0", endWordId: "w0" },
            visual: "slide",
            layer: "full-frame",
            template: "title",
          },
          {
            id: "off",
            anchor: { kind: "words", sourceId: "", transcriptVersion: 0, startWordId: "w1", endWordId: "w1" },
            visual: "slide",
            layer: "full-frame",
            template: "title",
            disabled: true,
            props: { items: [{ cueWordId: "w2" }] },
          },
          {
            id: "s2",
            anchor: { kind: "words", sourceId: "", transcriptVersion: 0, startWordId: "w2", endWordId: "w2" },
            visual: "slide",
            layer: "full-frame",
            template: "title",
          },
        ],
      },
    });

    const response = await startExport(
      { fs, registry, renderer, run, now, rendererReady: () => true },
      { root, outputPath: out(root, "final.mp4"), brand: BRAND, includeBrand: false },
    );
    expect(response.status).toBe(202);
    const jobId = (response.body as { id: string }).id;
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const status = registry.get(jobId)?.status;
      if (status === "done" || status === "failed") {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(registry.get(jobId)?.status).toBe("done");

    const requests = vi.mocked(renderer.render).mock.calls.map((call) => call[0]);
    expect(requests.map((request) => request.sceneId)).toEqual(["s0", "s2"]);
    expect(requests[0]?.durationSeconds).toBeCloseTo(1, 6);

    const rangeCall = run.mock.calls.find((call) => {
      const args = (call as unknown[])[1];
      return Array.isArray(args) && args.includes("-ss");
    });
    expect(rangeCall).toBeDefined();
    const args = (rangeCall as unknown[])[1] as string[];
    expect(args[args.indexOf("-ss") + 1]).toBe("1.000000");
    expect(args[args.indexOf("-t") + 1]).toBe("1.000000");
  });

  it("does not require an asset for a disabled generated scene", async () => {
    const { fs, root, registry, renderer, run } = await setup({
      media: true,
      words: THREE_WORDS,
      storyboard: {
        schemaVersion: 1,
        scenes: [
          {
            id: "off",
            anchor: { kind: "words", sourceId: "", transcriptVersion: 0, startWordId: "w0", endWordId: "w2" },
            visual: "generated-image",
            layer: "full-frame",
            disabled: true,
          },
        ],
      },
    });

    const response = await startExport(
      { fs, registry, renderer, run, now, rendererReady: () => true },
      { root, outputPath: out(root, "final.mp4"), brand: BRAND, includeBrand: false },
    );

    expect(response.status).toBe(202);
    const jobId = (response.body as { id: string }).id;
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const status = registry.get(jobId)?.status;
      if (status === "done" || status === "failed") {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(registry.get(jobId)?.status).toBe("done");
    expect(renderer.render).not.toHaveBeenCalled();
  });

  it("gives a slide item the time of its cue word inside the scene", async () => {
    const { fs, root, registry, renderer, run } = await setup({
      media: true,
      words: THREE_WORDS,
      storyboard: {
        schemaVersion: 1,
        scenes: [
          {
            id: "night",
            anchor: { kind: "words", sourceId: "", transcriptVersion: 0, startWordId: "w0", endWordId: "w2" },
            visual: "slide",
            layer: "full-frame",
            template: "timeline",
            props: { events: [{ time: "1:05", cueWordId: "w1" }, { time: "6:00" }] },
          },
        ],
      },
    });

    const response = await startExport(
      { fs, registry, renderer, run, now, rendererReady: () => true },
      { root, outputPath: out(root, "final.mp4"), brand: BRAND, includeBrand: false },
    );
    const jobId = (response.body as { id: string }).id;
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const status = registry.get(jobId)?.status;
      if (status === "done" || status === "failed") {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }

    expect(registry.get(jobId)?.status).toBe("done");
    const request = JSON.stringify(vi.mocked(renderer.render).mock.calls[0]?.[0]);
    // The scene starts on w0 at 0 s, so w1 (1 s in the source) is spoken 1 s in.
    expect(request).toContain('{"time":"1:05","cueWordId":"w1","cueSeconds":1}');
    expect(request).toContain('{"time":"6:00"}');
  });

  it("stops before the join when a step has another audio format", async () => {
    const { fs, root, registry, renderer, run } = await setup({ media: true });
    let probed = 0;
    const probeStep = async (): Promise<MediaInfo> => {
      probed += 1;
      return probed === 2
        ? {
            ...STEREO_STEP,
            streams: [{ index: 1, kind: "audio", codec: "aac", sampleRate: 48_000, channels: 1 }],
          }
        : STEREO_STEP;
    };

    const response = await startExport(
      { fs, registry, renderer, run, now, rendererReady: () => true, probeStep },
      { root, outputPath: out(root, "final.mp4"), brand: BRAND },
    );
    const jobId = (response.body as { id: string }).id;
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const status = registry.get(jobId)?.status;
      if (status === "done" || status === "failed") {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }

    expect(registry.get(jobId)?.status).toBe("failed");
    expect(JSON.stringify(registry.get(jobId))).toContain(
      "Step 2 has audio as aac, 48000 Hz, 1 channels",
    );
    const joined = run.mock.calls.some((call) => {
      const args = (call as unknown[])[1];
      return Array.isArray(args) && args.includes("concat");
    });
    expect(joined).toBe(false);
  });

  // Steps of this export: the title card, the source scene, the outro card.
  for (const [name, soundless, status] of [
    ["writes silence for a source step", 2, "done"],
    ["refuses a title card", 1, "failed"],
  ] as const) {
    it(`${name} that has no sound stream`, async () => {
      const { fs, root, registry, renderer, run } = await setup({ media: true });
      let probed = 0;
      const probeStep = async (): Promise<MediaInfo> => {
        probed += 1;
        return probed === soundless ? { ...STEREO_STEP, streams: [] } : STEREO_STEP;
      };

      const response = await startExport(
        { fs, registry, renderer, run, now, rendererReady: () => true, probeStep },
        { root, outputPath: out(root, "final.mp4"), brand: BRAND },
      );
      const jobId = (response.body as { id: string }).id;
      for (let attempt = 0; attempt < 100; attempt += 1) {
        const current = registry.get(jobId)?.status;
        if (current === "done" || current === "failed") {
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 10));
      }

      expect(registry.get(jobId)?.status).toBe(status);
      const silences = run.mock.calls.filter((call) => {
        const args = (call as unknown[])[1];
        return (
          Array.isArray(args) &&
          args.includes("anullsrc=r=48000:cl=stereo") &&
          String(args.at(-1)).endsWith(".wav")
        );
      });
      expect(silences).toHaveLength(status === "done" ? 1 : 0);
      if (status === "done") {
        // The source media of this fixture cannot be probed, so nothing proves
        // that the step is rightly silent: the job says so.
        const result = registry.get(jobId)?.result as { warnings?: string[] };
        expect(result.warnings).toEqual([expect.stringContaining("Step 2 has no sound")]);
      }
    });
  }

  it("warns in the job when a step keeps holes of its sound closed", async () => {
    const { fs, root, registry, renderer, run } = await setup({ media: true });
    // 2,099 holes of 10 ms: 99 more than one step fills.
    const soundFrames = async () =>
      Array.from({ length: 2100 * 20 }, (_value, index) => ({
        time: (index * 1024 + Math.floor(index / 20) * 480) / 48_000,
        samples: 1024,
      }));

    const response = await startExport(
      { fs, registry, renderer, run, now, rendererReady: () => true, soundFrames },
      { root, outputPath: out(root, "final.mp4"), brand: BRAND },
    );
    const jobId = (response.body as { id: string }).id;
    for (let attempt = 0; attempt < 500; attempt += 1) {
      const current = registry.get(jobId)?.status;
      if (current === "done" || current === "failed") {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }

    expect(registry.get(jobId)?.status).toBe("done");
    const result = registry.get(jobId)?.result as { warnings?: string[] };
    expect(result.warnings).toEqual(
      [1, 2, 3].map((step) =>
        expect.stringContaining(`Step ${step}: 99 holes in its sound stay closed, 990 ms in total.`),
      ),
    );
  }, 60_000);

  it("applies transcript deletions to talk ranges", async () => {
    const { fs, root, registry, renderer, run, project } = await setup({
      media: true,
      words: THREE_WORDS,
      storyboard: {
        schemaVersion: 1,
        scenes: [
          {
            id: "talk",
            anchor: { kind: "words", sourceId: "", transcriptVersion: 0, startWordId: "w0", endWordId: "w2" },
            visual: "talk",
            layer: "full-frame",
          },
        ],
      },
    });
    editProject(project, {
      kind: "cut",
      targets: [{ itemId: clipId(project), inSeconds: 1, outSeconds: 2 }],
    });

    const response = await startExport(
      { fs, registry, renderer, run, now, rendererReady: () => true },
      { root, outputPath: out(root, "final.mp4"), brand: BRAND },
    );

    expect(response.status).toBe(202);
    const jobId = (response.body as { id: string }).id;

    for (let attempt = 0; attempt < 100; attempt += 1) {
      const status = registry.get(jobId)?.status;
      if (status === "done" || status === "failed") {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }

    expect(registry.get(jobId)).toMatchObject({ status: "done" });

    const starts = (run.mock.calls as unknown as [string, string[]][])
      .filter(([, args]) => args.includes("-ss"))
      .map(([, args]) => args[args.indexOf("-ss") + 1]);
    expect(starts).toEqual(["0.000000", "2.000000"]);
    expect(registry.get(jobId)?.result).toMatchObject({
      sequenceId: project.sequenceId,
      revision: 1,
    });
  });

  it("exports the revision that the request names", async () => {
    const { fs, root, registry, renderer, run, project } = await setup({
      media: true,
      words: THREE_WORDS,
      storyboard: {
        schemaVersion: 1,
        scenes: [
          {
            id: "talk",
            anchor: { kind: "words", sourceId: "", transcriptVersion: 0, startWordId: "w0", endWordId: "w2" },
            visual: "talk",
            layer: "full-frame",
          },
        ],
      },
    });
    editProject(project, {
      kind: "cut",
      targets: [{ itemId: clipId(project), inSeconds: 1, outSeconds: 2 }],
    });
    const db = project.open();
    let sequenceId: string;
    try {
      const view = db.view();
      if (view.sequenceId === null) throw new Error("no sequence");
      sequenceId = view.sequenceId;
    } finally {
      db.close();
    }

    const response = await startExport(
      { fs, registry, renderer, run, now, rendererReady: () => true },
      {
        root,
        outputPath: out(root, "final.mp4"),
        brand: BRAND,
        sequenceId,
        revision: 0,
      },
    );

    expect(response.status).toBe(202);
    const jobId = (response.body as { id: string }).id;
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const status = registry.get(jobId)?.status;
      if (status === "done" || status === "failed") {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }

    expect(registry.get(jobId)).toMatchObject({ status: "done" });
    const starts = (run.mock.calls as unknown as [string, string[]][])
      .filter(([, args]) => args.includes("-ss"))
      .map(([, args]) => args[args.indexOf("-ss") + 1]);
    expect(starts).toEqual(["0.000000"]);
    expect(registry.get(jobId)?.result).toMatchObject({
      outputPath: out(root, "final.mp4"),
      sequenceId,
      revision: 0,
    });
  });

  it("answers 422 unknown-revision for a revision that does not exist", async () => {
    const { fs, root, registry, renderer, run, project } = await setup({ media: true });
    const db = project.open();
    let sequenceId: string;
    try {
      const view = db.view();
      if (view.sequenceId === null) throw new Error("no sequence");
      sequenceId = view.sequenceId;
    } finally {
      db.close();
    }
    const before = registry.list().length;

    const response = await startExport(
      { fs, registry, renderer, run, now, rendererReady: () => true },
      {
        root,
        outputPath: out(root, "final.mp4"),
        brand: BRAND,
        sequenceId,
        revision: 4,
      },
    );

    expect(response.status).toBe(422);
    expect(response.body).toEqual({
      code: "unknown-revision",
      error: "revision 4 does not exist",
    });
    expect(registry.list().length).toBe(before);
  });

  it("answers 400 when sequenceId is missing", async () => {
    const { fs, root, registry, renderer, run } = await setup({ media: true });

    const response = await startStoryboardExport(
      { fs, registry, renderer, run, now, rendererReady: () => true },
      { root, outputPath: out(root, "final.mp4"), brand: BRAND, revision: 0 },
    );

    expect(response.status).toBe(400);
    expect((response.body as { error: string }).error).toContain("sequenceId");
  });

  it("answers 400 when revision is missing", async () => {
    const { fs, root, project, registry, renderer, run } = await setup({ media: true });
    const { sequenceId } = currentSequence(project);

    const response = await startStoryboardExport(
      { fs, registry, renderer, run, now, rendererReady: () => true },
      { root, outputPath: out(root, "final.mp4"), brand: BRAND, sequenceId },
    );

    expect(response.status).toBe(400);
    expect((response.body as { error: string }).error).toContain("revision");
  });

  it("answers 409 before an unknown revision when the linked source changed", async () => {
    const { fs, root, project, registry, renderer, run } = await setup({ media: true });
    const file = await addLinkedSource(project);
    utimesSync(file, new Date(), new Date(1_700_000_100_000));
    const { sequenceId } = currentSequence(project);

    const response = await startStoryboardExport(
      { fs, registry, renderer, run, now, rendererReady: () => true },
      { root, outputPath: out(root, "final.mp4"), brand: BRAND, sequenceId, revision: 9 },
    );

    expect(response.status).toBe(409);
  });

  it("answers 400 when the revision is not a whole number", async () => {
    const { fs, root, project, registry, renderer, run } = await setup({ media: true });
    const { sequenceId } = currentSequence(project);

    const response = await startStoryboardExport(
      { fs, registry, renderer, run, now, rendererReady: () => true },
      { root, outputPath: out(root, "final.mp4"), brand: BRAND, sequenceId, revision: 1.5 },
    );

    expect(response.status).toBe(400);
    expect((response.body as { error: string }).error).toContain("revision");
  });

  it("keeps moved talk ranges in transcript order", async () => {
    const { fs, root, registry, renderer, run, project } = await setup({
      media: true,
      words: THREE_WORDS,
      storyboard: {
        schemaVersion: 1,
        scenes: [
          {
            id: "talk",
            anchor: { kind: "words", sourceId: "", transcriptVersion: 0, startWordId: "w0", endWordId: "w1" },
            visual: "talk",
            layer: "full-frame",
          },
        ],
      },
    });
    editProject(project, {
      kind: "move",
      targets: [{ itemId: clipId(project), inSeconds: 1, outSeconds: 2 }],
      to: null,
    });

    const response = await startExport(
      { fs, registry, renderer, run, now, rendererReady: () => true },
      { root, outputPath: out(root, "final.mp4"), brand: BRAND },
    );

    expect(response.status).toBe(202);
    const jobId = (response.body as { id: string }).id;
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const status = registry.get(jobId)?.status;
      if (status === "done" || status === "failed") {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(registry.get(jobId)).toMatchObject({ status: "done" });

    const starts = (run.mock.calls as unknown as [string, string[]][])
      .filter(([, args]) => args.includes("-ss"))
      .map(([, args]) => args[args.indexOf("-ss") + 1]);
    expect(starts).toEqual(["0.000000", "2.000000", "1.000000"]);
  });

  it("assembles scenes in sequence order, not document order", async () => {
    const { fs, root, registry, renderer, run } = await setup({
      media: true,
      words: THREE_WORDS,
      storyboard: {
        schemaVersion: 1,
        scenes: [
          {
            id: "late",
            anchor: { kind: "words", sourceId: "", transcriptVersion: 0, startWordId: "w2", endWordId: "w2" },
            visual: "talk",
            layer: "full-frame",
          },
          {
            id: "early",
            anchor: { kind: "words", sourceId: "", transcriptVersion: 0, startWordId: "w0", endWordId: "w0" },
            visual: "talk",
            layer: "full-frame",
          },
        ],
      },
    });

    const response = await startExport(
      { fs, registry, renderer, run, now, rendererReady: () => true },
      { root, outputPath: out(root, "final.mp4"), brand: BRAND, includeBrand: false },
    );

    expect(response.status).toBe(202);
    const jobId = (response.body as { id: string }).id;
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const status = registry.get(jobId)?.status;
      if (status === "done" || status === "failed") {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }

    expect(registry.get(jobId)).toMatchObject({ status: "done" });
    const starts = (run.mock.calls as unknown as [string, string[]][])
      .filter(([, args]) => args.includes("-ss"))
      .map(([, args]) => args[args.indexOf("-ss") + 1]);
    expect(starts).toEqual(["0.000000", "2.000000"]);
  });

  it("plays each scene's slice once for talk, slide and talk", async () => {
    const { fs, root, registry, renderer, run } = await setup({
      media: true,
      words: THREE_WORDS,
      storyboard: {
        schemaVersion: 1,
        scenes: [
          {
            id: "intro",
            anchor: { kind: "words", sourceId: "", transcriptVersion: 0, startWordId: "w0", endWordId: "w0" },
            visual: "talk",
            layer: "full-frame",
          },
          {
            id: "title",
            anchor: { kind: "words", sourceId: "", transcriptVersion: 0, startWordId: "w1", endWordId: "w1" },
            visual: "slide",
            layer: "speaker-inset",
            template: "title",
            props: { title: "Hello" },
          },
          {
            id: "outro",
            anchor: { kind: "words", sourceId: "", transcriptVersion: 0, startWordId: "w2", endWordId: "w2" },
            visual: "talk",
            layer: "full-frame",
          },
        ],
      },
    });

    const response = await startExport(
      { fs, registry, renderer, run, now, rendererReady: () => true },
      { root, outputPath: out(root, "final.mp4"), brand: BRAND, includeBrand: false },
    );

    expect(response.status).toBe(202);
    const jobId = (response.body as { id: string }).id;
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const status = registry.get(jobId)?.status;
      if (status === "done" || status === "failed") {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }

    expect(registry.get(jobId)).toMatchObject({ status: "done" });
    const calls = run.mock.calls as unknown as [string, string[]][];
    const stepSeconds = calls
      .filter(([, args]) => args.includes("-t") && args.some((arg) => /step-\d{3}\.mp4$/.test(arg)))
      .map(([, args]) => Number(args[args.indexOf("-t") + 1]));
    expect(stepSeconds.reduce((sum, value) => sum + value, 0)).toBeCloseTo(10, 3);

    const ranges: { startSeconds: number; endSeconds: number }[] = [];
    for (const [, args] of calls) {
      const seek = args.indexOf("-ss");
      if (seek !== -1 && args.includes("-t")) {
        const startSeconds = Number(args[seek + 1]);
        ranges.push({
          startSeconds,
          endSeconds: startSeconds + Number(args[args.indexOf("-t") + 1]),
        });
      }
      const filterIndex = args.indexOf("-filter_complex");
      const filter = filterIndex === -1 ? "" : (args[filterIndex + 1] ?? "");
      for (const match of filter.matchAll(/atrim=start=([\d.]+):end=([\d.]+)/g)) {
        const startSeconds = Number(match[1]);
        const endSeconds = Number(match[2]);
        if (Number.isFinite(startSeconds) && Number.isFinite(endSeconds)) {
          ranges.push({ startSeconds, endSeconds });
        }
      }
    }
    ranges.sort((left, right) => left.startSeconds - right.startSeconds);
    expect(ranges).toEqual([
      { startSeconds: 0, endSeconds: 1 },
      { startSeconds: 1, endSeconds: 2 },
      { startSeconds: 2, endSeconds: 10 },
    ]);
  });

  it("exports when a move reverses a scene's anchors", async () => {
    const { fs, root, registry, renderer, run, project } = await setup({
      media: true,
      words: THREE_WORDS,
      storyboard: {
        schemaVersion: 1,
        scenes: [
          {
            id: "b",
            anchor: { kind: "words", sourceId: "", transcriptVersion: 0, startWordId: "w0", endWordId: "w0" },
            visual: "talk",
            layer: "full-frame",
          },
          {
            id: "a",
            anchor: { kind: "words", sourceId: "", transcriptVersion: 0, startWordId: "w1", endWordId: "w2" },
            visual: "talk",
            layer: "full-frame",
          },
        ],
      },
    });
    editProject(project, {
      kind: "move",
      targets: [{ itemId: clipId(project), inSeconds: 2, outSeconds: 3 }],
      to: { itemId: clipId(project), atSeconds: 1 },
    });

    const response = await startExport(
      { fs, registry, renderer, run, now, rendererReady: () => true },
      { root, outputPath: out(root, "final.mp4"), brand: BRAND, includeBrand: false },
    );

    expect(response.status).toBe(202);
    const jobId = (response.body as { id: string }).id;
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const status = registry.get(jobId)?.status;
      if (status === "done" || status === "failed") {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }

    expect(registry.get(jobId)).toMatchObject({ status: "done" });
    const starts = (run.mock.calls as unknown as [string, string[]][])
      .filter(([, args]) => args.includes("-ss"))
      .map(([, args]) => args[args.indexOf("-ss") + 1]);
    expect(starts).toEqual(["0.000000", "2.000000", "1.000000", "3.000000"]);
  });

  it("answers 422 unknown-revision when the source has no transcript", async () => {
    const { fs, root, project } = newProject({ media: MEDIA });
    await saveStoryboard(root, STORYBOARD);
    const registry = await jobRegistry();
    const renderer: SlideRenderer = { render: vi.fn(async () => MANIFEST) };
    const run = vi.fn(concatWritingRun(fs));
    const { sequenceId } = currentSequence(project);

    const response = await startStoryboardExport(
      { fs, registry, renderer, run, now, rendererReady: () => true },
      { root, outputPath: out(root, "final.mp4"), brand: BRAND, sequenceId, revision: 9 },
    );

    expect(response.status).toBe(422);
    expect(response.body).toEqual({
      code: "unknown-revision",
      error: "revision 9 does not exist",
    });
  });

  it("renders inserted silence in a talk scene", async () => {
    const { fs, root, registry, renderer, run, project } = await setup({
      media: true,
      words: THREE_WORDS.slice(0, 2),
      storyboard: {
        schemaVersion: 1,
        scenes: [
          {
            id: "talk",
            anchor: { kind: "words", sourceId: "", transcriptVersion: 0, startWordId: "w0", endWordId: "w1" },
            visual: "talk",
            layer: "full-frame",
          },
        ],
      },
    });
    editProject(project, {
      kind: "insertGap",
      at: { itemId: clipId(project), atSeconds: 1 },
      seconds: 1.5,
    });

    const response = await startExport(
      { fs, registry, renderer, run, now, rendererReady: () => true },
      { root, outputPath: out(root, "final.mp4"), brand: BRAND },
    );

    expect(response.status).toBe(202);
    const jobId = (response.body as { id: string }).id;
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const status = registry.get(jobId)?.status;
      if (status === "done" || status === "failed") {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(registry.get(jobId)).toMatchObject({ status: "done" });

    const starts = (run.mock.calls as unknown as [string, string[]][])
      .filter(([, args]) => args.includes("-ss"))
      .map(([, args]) => args[args.indexOf("-ss") + 1]);
    expect(starts).toEqual(["0.000000", "1.000000"]);
    const silenceArgs = (run.mock.calls as unknown as [string, string[]][]).find(([, args]) => {
      const joined = args.join(" ");
      return joined.includes("anullsrc") && joined.includes("color=c=black");
    });
    expect(silenceArgs).toBeDefined();
    const args = silenceArgs?.[1] ?? [];
    expect(args[args.indexOf("-t") + 1]).toBe("1.500000");
  });

  it("follows the preset's container and codecs", async () => {
    const { fs, root, registry, renderer, run } = await setup({ media: true });
    // WebM steps carry Opus; the pre-join audio check must accept them (AUD-01).
    const probeStep = async (): Promise<MediaInfo> => ({
      ...STEREO_STEP,
      streams: [{ index: 1, kind: "audio", codec: "opus", sampleRate: 48_000, channels: 2 }],
    });

    const response = await startExport(
      { fs, registry, renderer, run, now, rendererReady: () => true, probeStep },
      { root, outputPath: out(root, "final.mp4"), brand: BRAND, preset: "webm-vp9" },
    );

    expect(response.status).toBe(202);
    const jobId = (response.body as { id: string }).id;

    for (let attempt = 0; attempt < 100; attempt += 1) {
      const status = registry.get(jobId)?.status;
      if (status === "done" || status === "failed") {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }

    expect(registry.get(jobId)).toMatchObject({
      status: "done",
      result: { outputPath: out(root, "final.webm") },
    });
    const codecCall = run.mock.calls.find((call) => {
      const args = (call as unknown[])[1];
      return Array.isArray(args) && args.includes("libvpx-vp9");
    });
    expect(codecCall).toBeDefined();
  });

  it("starts an export job that completes with provenance", async () => {
    const { fs, root, registry, renderer, run } = await setup({ media: true });

    const response = await startExport(
      { fs, registry, renderer, run, now, rendererReady: () => true },
      {
        root,
        outputPath: out(root, "final.mp4"),
        brand: BRAND,
        geometry: { fps: 10, width: 320, height: 180 },
      },
    );

    expect(response.status).toBe(202);
    const jobId = (response.body as { id: string }).id;

    for (let attempt = 0; attempt < 100; attempt += 1) {
      const status = registry.get(jobId)?.status;
      if (status === "done" || status === "failed") {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }

    expect(registry.get(jobId)).toMatchObject({
      status: "done",
      message: "Export complete",
      result: {
        outputPath: out(root, "final.mp4"),
        manifestPath: out(root, "final.mp4.provenance.json"),
        files: 3,
      },
    });
    expect(fs.files.has(out(root, "final.mp4.provenance.json"))).toBe(true);
  });

  it("says no complete before the files have their names", async () => {
    const { fs, root, registry, renderer, run } = await setup({ media: true });
    const messages: (string | null | undefined)[] = [];
    let jobId = "";
    const rename = fs.rename.bind(fs);
    vi.spyOn(fs, "rename").mockImplementation(async (from, to) => {
      // The export and then its provenance file get their names here.
      if (to.startsWith(out(root, "final.mp4"))) {
        // A progress write is queued; let it land before the read.
        await new Promise((resolve) => setTimeout(resolve, 20));
        messages.push(registry.get(jobId)?.message);
      }
      return rename(from, to);
    });

    const response = await startExport(
      { fs, registry, renderer, run, now, rendererReady: () => true },
      { root, outputPath: out(root, "final.mp4"), brand: BRAND },
    );
    jobId = (response.body as { id: string }).id;
    await vi.waitFor(() => expect(registry.get(jobId)?.status).toBe("done"));

    expect(messages).toEqual(["Saving the export", "Saving the export"]);
    expect(registry.get(jobId)?.message).toBe("Export complete");
  });

  it("omits the brand bookends when includeBrand is false", async () => {
    const { fs, root, registry, renderer, run } = await setup({ media: true });

    const response = await startExport(
      { fs, registry, renderer, run, now, rendererReady: () => true },
      {
        root,
        outputPath: out(root, "final.mp4"),
        brand: BRAND,
        includeBrand: false,
      },
    );

    expect(response.status).toBe(202);
    const jobId = (response.body as { id: string }).id;
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const status = registry.get(jobId)?.status;
      if (status === "done" || status === "failed") {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(registry.get(jobId)).toMatchObject({
      status: "done",
      result: { files: 1 },
    });
  });

  it("renders only the title card when outro and contact are empty", async () => {
    const { fs, root, registry, renderer, run } = await setup({ media: true });

    const response = await startExport(
      { fs, registry, renderer, run, now, rendererReady: () => true },
      {
        root,
        outputPath: out(root, "final.mp4"),
        brand: {
          ...BRAND,
          outro: { text: "" },
          contact: { name: "" },
          lowerThird: { name: "" },
        },
      },
    );

    expect(response.status).toBe(202);
    const jobId = (response.body as { id: string }).id;
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const status = registry.get(jobId)?.status;
      if (status === "done" || status === "failed") {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(registry.get(jobId)).toMatchObject({
      status: "done",
      result: { files: 2 },
    });
  });

  it("rejects a non-boolean includeBrand", async () => {
    const { fs, root, registry, renderer, run } = await setup({ media: true });

    const response = await startExport(
      { fs, registry, renderer, run, now, rendererReady: () => true },
      {
        root,
        outputPath: out(root, "final.mp4"),
        brand: BRAND,
        includeBrand: "no",
      },
    );

    expect(response.status).toBe(400);
  });

  it("renders a generated-image scene from its asset", async () => {
    const { fs, root, registry, renderer, run } = await setup({
      media: true,
      storyboard: {
        schemaVersion: 1,
        scenes: [
          {
            id: "g1",
            anchor: { kind: "words", sourceId: "", transcriptVersion: 0, startWordId: "w0", endWordId: "w1" },
            visual: "generated-image",
            layer: "full-frame",
            assetId: ASSET_ID,
          },
        ],
      },
    });

    const response = await startExport(
      {
        fs,
        registry,
        renderer,
        run,
        now,
        rendererReady: () => true,
        realpath: identity,
      },
      {
        root,
        outputPath: out(root, "final.mp4"),
        brand: BRAND,
        geometry: { fps: 10, width: 320, height: 180 },
      },
    );

    expect(response.status).toBe(202);
    const jobId = (response.body as { id: string }).id;

    for (let attempt = 0; attempt < 100; attempt += 1) {
      const status = registry.get(jobId)?.status;
      if (status === "done" || status === "failed") {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }

    expect(registry.get(jobId)?.status).toBe("done");
    const calls = run.mock.calls as unknown as [string, string[]][];
    const usedAsset = calls.some(([, args]) =>
      args.includes(`${root}/assets/generated/${ASSET_ID}`),
    );
    expect(usedAsset).toBe(true);
  });

  describe("scene kind support", () => {
    const scene = (id: string, visual: string, extra: Record<string, unknown> = {}) => ({
      id,
      anchor: { kind: "words", sourceId: "", transcriptVersion: 0, startWordId: "w0", endWordId: "w1" },
      visual,
      layer: "full-frame",
      ...extra,
    });

    async function exportOf(storyboard: unknown) {
      const { fs, root, registry, renderer, run } = await setup({ media: true, storyboard });
      const create = vi.spyOn(registry, "create");
      const response = await startExport(
        { fs, registry, renderer, run, now, rendererReady: () => true, realpath: identity },
        { root, outputPath: out(root, "final.mp4"), brand: BRAND },
      );
      return { response, create, run };
    }

    it.each([
      ["a static scene", scene("still", "static", { assetId: ASSET_ID })],
      ["a slide with only an asset", scene("still", "slide", { assetId: ASSET_ID })],
      ["a generated image with no asset", scene("still", "generated-image")],
    ])("rejects %s with its id before a job starts", async (_label, unsupported) => {
      const { response, create, run } = await exportOf({
        schemaVersion: 1,
        scenes: [scene("talk", "talk"), unsupported],
      });

      expect(response.status).toBe(400);
      expect((response.body as { error: string }).error).toContain("scene still");
      expect(create).not.toHaveBeenCalled();
      expect(run).not.toHaveBeenCalled();
    });

    it("rejects a reserved scene id before a job starts", async () => {
      const { fs, root, registry, renderer, run } = await setup({
        media: true,
        words: THREE_WORDS,
        storyboard: {
          schemaVersion: 1,
          scenes: [scene("__talk-piece-1", "talk")],
        },
      });
      const create = vi.spyOn(registry, "create");

      const response = await startExport(
        { fs, registry, renderer, run, now, rendererReady: () => true, realpath: identity },
        { root, outputPath: out(root, "final.mp4"), brand: BRAND },
      );

      expect(response.status).toBe(400);
      expect((response.body as { error: string }).error).toContain("__talk-piece-1");
      expect(create).not.toHaveBeenCalled();
    });

    it("exports a storyboard of every supported kind to a finished file", async () => {
      const VIDEO_ID = "c".repeat(64);
      const { fs, root, registry, renderer, run } = await setup({
        media: true,
        words: FOUR_WORDS,
        storyboard: {
          schemaVersion: 1,
          scenes: [
            scene("talk", "talk", { anchor: { kind: "words", sourceId: "", transcriptVersion: 0, startWordId: "w0", endWordId: "w0" } }),
            scene("title", "slide", {
              template: "title",
              props: { title: "Hello" },
              anchor: { kind: "words", sourceId: "", transcriptVersion: 0, startWordId: "w1", endWordId: "w1" },
            }),
            scene("hero", "generated-image", {
              assetId: ASSET_ID,
              anchor: { kind: "words", sourceId: "", transcriptVersion: 0, startWordId: "w2", endWordId: "w2" },
            }),
            scene("clip", "generated-video", {
              assetId: VIDEO_ID,
              anchor: { kind: "words", sourceId: "", transcriptVersion: 0, startWordId: "w3", endWordId: "w3" },
            }),
          ],
        },
      });

      const response = await startExport(
        { fs, registry, renderer, run, now, rendererReady: () => true, realpath: identity },
        { root, outputPath: out(root, "final.mp4"), brand: BRAND },
      );

      expect(response.status).toBe(202);
      const jobId = (response.body as { id: string }).id;
      for (let attempt = 0; attempt < 100; attempt += 1) {
        const status = registry.get(jobId)?.status;
        if (status === "done" || status === "failed") {
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 10));
      }

      expect(registry.get(jobId)).toMatchObject({ status: "done" });
      const calls = run.mock.calls as unknown as [string, string[]][];
      expect(calls.some(([, args]) => args.includes("-ss"))).toBe(true);
      expect(calls.some(([, args]) => args.some((arg) => arg.endsWith(ASSET_ID)))).toBe(true);
      expect(calls.some(([, args]) => args.some((arg) => arg.endsWith(VIDEO_ID)))).toBe(true);

      const list = [...fs.files].find(([file]) => file.endsWith("/concat.txt"))?.[1] ?? "";
      expect(list.match(/step-\d{3}\.mp4/g)).toEqual([
        "step-000.mp4",
        "step-001.mp4",
        "step-002.mp4",
        "step-003.mp4",
        "step-004.mp4",
        "step-005.mp4",
      ]);
    });

    it("composites each slide in the layout its layer names", async () => {
      const { fs, root, registry, renderer, run } = await setup({
        media: true,
        words: FOUR_WORDS,
        storyboard: {
          schemaVersion: 1,
          scenes: [
            scene("talk", "talk", { anchor: { kind: "words", sourceId: "", transcriptVersion: 0, startWordId: "w0", endWordId: "w0" } }),
            scene("full", "slide", {
              template: "title",
              props: { title: "Full" },
              layer: "full-frame",
              anchor: { kind: "words", sourceId: "", transcriptVersion: 0, startWordId: "w1", endWordId: "w1" },
            }),
            scene("inset", "slide", {
              template: "title",
              props: { title: "Inset" },
              layer: "speaker-inset",
              anchor: { kind: "words", sourceId: "", transcriptVersion: 0, startWordId: "w2", endWordId: "w2" },
            }),
          ],
        },
      });

      const response = await startExport(
        { fs, registry, renderer, run, now, rendererReady: () => true, realpath: identity },
        { root, outputPath: out(root, "final.mp4"), brand: BRAND, includeBrand: false },
      );

      expect(response.status).toBe(202);
      const jobId = (response.body as { id: string }).id;
      for (let attempt = 0; attempt < 100; attempt += 1) {
        const status = registry.get(jobId)?.status;
        if (status === "done" || status === "failed") {
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(registry.get(jobId)).toMatchObject({ status: "done" });

      const calls = run.mock.calls as unknown as [string, string[]][];
      const filterFor = (step: string) => {
        const call = calls.find(([, args]) => args.at(-1)?.endsWith(step));
        const args = call?.[1] ?? [];
        return args[args.indexOf("-filter_complex") + 1] ?? "";
      };

      expect(filterFor("step-001.mp4")).not.toContain("overlay");
      expect(filterFor("step-002.mp4")).toContain("overlay");
    });

    it("keeps a document scene id equal to an old derived talk piece id apart", async () => {
      const { fs, root, registry, renderer, run, project } = await setup({
        media: true,
        words: FOUR_WORDS,
        storyboard: {
          schemaVersion: 1,
          scenes: [
            {
              id: "talk",
              anchor: { kind: "words", sourceId: "", transcriptVersion: 0, startWordId: "w0", endWordId: "w2" },
              visual: "talk",
              layer: "full-frame",
            },
            scene("talk#2", "generated-image", {
              assetId: ASSET_ID,
              anchor: { kind: "words", sourceId: "", transcriptVersion: 0, startWordId: "w3", endWordId: "w3" },
            }),
          ],
        },
      });
      editProject(project, {
        kind: "cut",
        targets: [{ itemId: clipId(project), inSeconds: 1, outSeconds: 2 }],
      });

      const response = await startExport(
        { fs, registry, renderer, run, now, rendererReady: () => true, realpath: identity },
        { root, outputPath: out(root, "final.mp4"), brand: BRAND },
      );

      expect(response.status).toBe(202);
      const jobId = (response.body as { id: string }).id;
      for (let attempt = 0; attempt < 100; attempt += 1) {
        const status = registry.get(jobId)?.status;
        if (status === "done" || status === "failed") {
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 10));
      }

      expect(registry.get(jobId)).toMatchObject({ status: "done" });
      const calls = run.mock.calls as unknown as [string, string[]][];
      const secondPiece = calls.find(
        ([, args]) =>
          args.includes("-ss") &&
          args[args.indexOf("-ss") + 1] === "2.000000" &&
          !args.some((arg) => arg.includes("/assets/generated/")),
      );
      expect(secondPiece).toBeDefined();
    });
  });

  describe("generated asset and music containment", () => {
    const GENERATED_STORYBOARD = (assetId: string) => ({
      schemaVersion: 1,
      scenes: [
        {
          id: "hero",
          anchor: { kind: "words", sourceId: "", transcriptVersion: 0, startWordId: "w0", endWordId: "w1" },
          visual: "generated-image",
          layer: "full-frame",
          assetId,
        },
      ],
    });

    it("rejects a generated asset id that climbs out of the asset folder", async () => {
      const { fs, root, registry, renderer, run } = await setup({
        media: true,
        storyboard: GENERATED_STORYBOARD("../x"),
      });

      const response = await startExport(
        { fs, registry, renderer, run, now, rendererReady: () => true, realpath: identity },
        { root, outputPath: out(root, "final.mp4"), brand: BRAND },
      );

      expect(response.status).toBe(400);
      expect((response.body as { error: string }).error).toContain("scene hero");
      expect(registry.list()).toHaveLength(0);
    });

    it("rejects an asset whose file is a symlink out of the project", async () => {
      const { fs, root, registry, renderer, run } = await setup({
        media: true,
        storyboard: GENERATED_STORYBOARD(ASSET_ID),
      });
      const escaping = async (value: string) => (value.endsWith(ASSET_ID) ? "/etc/passwd" : value);

      const response = await startExport(
        { fs, registry, renderer, run, now, rendererReady: () => true, realpath: escaping },
        { root, outputPath: out(root, "final.mp4"), brand: BRAND },
      );

      expect(response.status).toBe(400);
      expect(registry.list()).toHaveLength(0);
      expect(run).not.toHaveBeenCalled();
    });

    it("rejects brand music that climbs out of the project", async () => {
      const { fs, root, registry, renderer, run } = await setup({ media: true });

      const response = await startExport(
        { fs, registry, renderer, run, now, rendererReady: () => true, realpath: identity },
        {
          root,
          outputPath: out(root, "final.mp4"),
          brand: { ...BRAND, music: { assetPath: "../../etc/passwd", volume: 0.25 } },
        },
      );

      expect(response.status).toBe(400);
      expect(registry.list()).toHaveLength(0);
    });

    it("rejects brand music whose file is a symlink out of the project", async () => {
      const { fs, root, registry, renderer, run } = await setup({ media: true });
      const escaping = async (value: string) =>
        value.endsWith("music.mp3") ? "/etc/music.mp3" : value;

      const response = await startExport(
        { fs, registry, renderer, run, now, rendererReady: () => true, realpath: escaping },
        {
          root,
          outputPath: out(root, "final.mp4"),
          brand: { ...BRAND, music: { assetPath: "assets/music.mp3", volume: 0.25 } },
        },
      );

      expect(response.status).toBe(400);
      expect(registry.list()).toHaveLength(0);
    });
  });

  describe("private work directory", () => {
    const TALK_STORYBOARD = {
      schemaVersion: 1,
      scenes: [
        {
          id: "talk",
          anchor: { kind: "words", sourceId: "", transcriptVersion: 0, startWordId: "w0", endWordId: "w1" },
          visual: "talk",
          layer: "full-frame",
        },
      ],
    };

    const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

    async function waitForJob(registry: JobRegistry, jobId: string) {
      for (let attempt = 0; attempt < 200; attempt += 1) {
        const status = registry.get(jobId)?.status;
        if (status === "done" || status === "failed") {
          return;
        }
        await delay(10);
      }
    }

    function delayedRunner(fs: DiskFs, failConcat = false) {
      const concatLists: { dir: string; content: string | undefined }[] = [];
      const run = vi.fn(async (_file: string, args: readonly string[]) => {
        if (args[args.indexOf("-f") + 1] !== "concat") {
          await delay(5);
          return;
        }
        await delay(100);
        const listPath = args[args.indexOf("-i") + 1] ?? "";
        concatLists.push({ dir: path.posix.dirname(listPath), content: fs.files.get(listPath) });
        if (failConcat) {
          throw new Error("concat failed");
        }
        const out = args[args.length - 1];
        if (out !== undefined) {
          await fs.writeFileDurable(out, "assembled");
        }
      });
      return { run, concatLists };
    }

    function exportDeps(
      fs: DiskFs,
      registry: JobRegistry,
      renderer: SlideRenderer,
      run: (file: string, args: readonly string[]) => Promise<unknown>,
    ) {
      const removeDirectory = vi.fn(async (directory: string) => {
        fs.directories.delete(directory);
      });
      return {
        deps: { fs, registry, renderer, run, now, rendererReady: () => true, removeDirectory },
        removeDirectory,
      };
    }

    const GEOMETRY = { fps: 10, width: 320, height: 180 };

    it("gives two overlapping exports of one project separate work directories", async () => {
      const { fs, root } = seeded();
      const registry = await jobRegistry();
      const renderer: SlideRenderer = {
        render: vi.fn(async (_request, options) => {
          const manifest = {
            ...MANIFEST,
            frames: Math.max(1, Math.round(_request.durationSeconds * _request.fps)),
            fps: _request.fps,
            width: _request.width,
            height: _request.height,
          };
          for (let frame = 0; frame < manifest.frames; frame += 1) {
            const file = manifest.pattern.replace("%02d", String(frame).padStart(2, "0"));
            await writeFile(path.join(options.outputDirectory, file), "frame");
          }
          return manifest;
        }),
      };
      const { run, concatLists } = delayedRunner(fs);
      const { deps } = exportDeps(fs, registry, renderer, run);

      await saveStoryboard(root, STORYBOARD);
      const first = await startExport(deps, {
        root,
        outputPath: out(root, "a.mp4"),
        brand: BRAND,
        geometry: GEOMETRY,
      });
      await saveStoryboard(root, TALK_STORYBOARD);
      const second = await startExport(deps, {
        root,
        outputPath: out(root, "b.mp4"),
        brand: BRAND,
        geometry: GEOMETRY,
      });

      const firstId = (first.body as { id: string }).id;
      const secondId = (second.body as { id: string }).id;
      await waitForJob(registry, firstId);
      await waitForJob(registry, secondId);

      expect(registry.get(firstId)?.status).toBe("done");
      expect(registry.get(secondId)?.status).toBe("done");
      expect(concatLists.map((entry) => entry.dir).sort()).toEqual(
        [`${root}/cache/assembly/${firstId}`, `${root}/cache/assembly/${secondId}`].sort(),
      );
      for (const entry of concatLists) {
        expect(entry.content).toContain(`${entry.dir}/step-`);
      }
    });

    it("removes the work directory after a successful export", async () => {
      const { fs, root } = seeded();
      await saveStoryboard(root, STORYBOARD);
      const registry = await jobRegistry();
      const renderer: SlideRenderer = { render: vi.fn(async () => MANIFEST) };
      const { run } = delayedRunner(fs);
      const { deps, removeDirectory } = exportDeps(fs, registry, renderer, run);

      const response = await startExport(deps, {
        root,
        outputPath: out(root, "final.mp4"),
        brand: BRAND,
        geometry: GEOMETRY,
      });
      const jobId = (response.body as { id: string }).id;
      await waitForJob(registry, jobId);

      expect(registry.get(jobId)?.status).toBe("done");
      // The job removes its directory after it sets the final status.
      await vi.waitFor(() =>
        expect(removeDirectory).toHaveBeenCalledWith(`${root}/cache/assembly/${jobId}`),
      );
      expect(fs.directories.has(`${root}/cache/assembly/${jobId}`)).toBe(false);
    });

    it("removes the work directory after a failed export", async () => {
      const { fs, root } = seeded();
      await saveStoryboard(root, STORYBOARD);
      const registry = await jobRegistry();
      const renderer: SlideRenderer = { render: vi.fn(async () => MANIFEST) };
      const { run } = delayedRunner(fs, true);
      const { deps, removeDirectory } = exportDeps(fs, registry, renderer, run);

      const response = await startExport(deps, {
        root,
        outputPath: out(root, "final.mp4"),
        brand: BRAND,
        geometry: GEOMETRY,
      });
      const jobId = (response.body as { id: string }).id;
      await waitForJob(registry, jobId);

      expect(registry.get(jobId)?.status).toBe("failed");
      // The job removes its directory after it sets the final status.
      await vi.waitFor(() =>
        expect(removeDirectory).toHaveBeenCalledWith(`${root}/cache/assembly/${jobId}`),
      );
      expect(fs.directories.has(`${root}/cache/assembly/${jobId}`)).toBe(false);
    });
  });

  describe("cancellation reaches every subprocess", () => {
    const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

    async function waitUntil(condition: () => boolean, attempts = 200): Promise<void> {
      for (let attempt = 0; attempt < attempts; attempt += 1) {
        if (condition()) {
          return;
        }
        await delay(10);
      }
    }

    async function seedExport() {
      const fixture = seeded();
      await saveStoryboard(fixture.root, STORYBOARD);
      return fixture;
    }

    function isConcat(args: readonly string[]): boolean {
      const flag = args.indexOf("-f");
      return flag !== -1 && args[flag + 1] === "concat";
    }

    function exportDeps(
      fs: DiskFs,
      registry: JobRegistry,
      renderer: SlideRenderer,
      run: (
        file: string,
        args: readonly string[],
        options?: { signal?: AbortSignal },
      ) => Promise<unknown>,
    ) {
      const removeDirectory = vi.fn(async (directory: string) => {
        fs.directories.delete(directory);
      });
      return {
        deps: { fs, registry, renderer, run, now, rendererReady: () => true, removeDirectory },
        removeDirectory,
      };
    }

    /** The sound pass of the join writes one `.wav` file for each step. */
    function isSoundPass(args: readonly string[]): boolean {
      return args.at(-1)?.endsWith(".wav") === true;
    }

    it("moves the progress during the sound pass and keeps a part for the join", async () => {
      const { fs, root } = await seedExport();
      const registry = await jobRegistry();
      const renderer: SlideRenderer = { render: vi.fn(async () => MANIFEST) };
      const seen: { sound: boolean; progress: number }[] = [];
      let jobId = "";
      const run = vi.fn(async (_file: string, args: readonly string[]) => {
        // The job writes its progress on a queue; wait for it.
        await delay(20);
        if (isSoundPass(args) || isConcat(args)) {
          seen.push({ sound: isSoundPass(args), progress: registry.get(jobId)?.progress ?? -1 });
        }
      });

      const { deps, removeDirectory } = exportDeps(fs, registry, renderer, run);
      const response = await startExport(deps, {
        root,
        outputPath: out(root, "final.mp4"),
        brand: BRAND,
        geometry: { fps: 10, width: 320, height: 180 },
      });
      jobId = (response.body as { id: string }).id;
      await waitUntil(() => removeDirectory.mock.calls.length > 0);

      const sound = seen.filter((entry) => entry.sound).map((entry) => entry.progress);
      const join = seen.find((entry) => !entry.sound)?.progress ?? -1;
      expect(sound).toHaveLength(3);
      expect(sound[1]).toBeGreaterThan(sound[0]!);
      expect(sound[2]).toBeGreaterThan(sound[1]!);
      expect(join).toBeGreaterThan(sound[2]!);
      expect(join, "a part is left for the join and the publish").toBeLessThanOrEqual(0.95);
    });

    for (const ending of ["cancel", "failure"] as const) {
      it(`ends the child and leaves no file after a ${ending} in the sound pass`, async () => {
        const { fs, root } = await seedExport();
        const registry = await jobRegistry();
        const renderer: SlideRenderer = { render: vi.fn(async () => MANIFEST) };
        const pidFile = path.join(root, "child.pid");
        const run = async (
          _file: string,
          args: readonly string[],
          options?: { signal?: AbortSignal },
        ) => {
          if (!isSoundPass(args)) return;
          // A real child writes a part of the work file, then hangs or fails.
          const script = [
            'const fs = require("node:fs");',
            `fs.writeFileSync(${JSON.stringify(args.at(-1))}, "partial");`,
            `fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));`,
            ending === "cancel" ? "setInterval(() => {}, 1000);" : "process.exit(1);",
          ].join("");
          await spawnProcess(process.execPath, ["-e", script], { signal: options?.signal });
        };

        const response = await startExport(
          { fs, registry, renderer, run, now, rendererReady: () => true },
          {
            root,
            outputPath: out(root, "final.mp4"),
            brand: BRAND,
            geometry: { fps: 10, width: 320, height: 180 },
          },
        );
        const jobId = (response.body as { id: string }).id;
        if (ending === "cancel") {
          await waitUntil(() => existsSync(pidFile));
          await registry.cancel(jobId);
        }
        const work = path.join(root, "cache", "assembly", jobId);
        await waitUntil(() => registry.get(jobId)?.status !== "running" && !existsSync(work));

        expect(registry.get(jobId)?.status).toBe(ending === "cancel" ? "cancelled" : "failed");
        const pid = Number(await readFile(pidFile, "utf8"));
        expect(() => process.kill(pid, 0), "the child ended").toThrow();
        expect(existsSync(work), "work files").toBe(false);
        expect(existsSync(path.join(root, "exports")) ? readdirSync(path.join(root, "exports")) : []).toEqual([]);
      });
    }

    it("kills a hanging concat and publishes nothing on cancel", async () => {
      const { fs, root } = await seedExport();
      const registry = await jobRegistry();
      const renderer: SlideRenderer = { render: vi.fn(async () => MANIFEST) };

      let concatSawAbort = false;
      let concatSettled = false;
      const run = vi.fn(
        async (_file: string, args: readonly string[], options?: { signal?: AbortSignal }) => {
          if (!isConcat(args)) {
            return;
          }
          await new Promise<void>((_resolve, reject) => {
            const signal = options?.signal;
            const onAbort = () => {
              concatSawAbort = true;
              reject(new ExportError("cancelled", "export cancelled"));
            };
            if (signal?.aborted === true) {
              onAbort();
            } else {
              signal?.addEventListener("abort", onAbort, { once: true });
            }
          }).finally(() => {
            concatSettled = true;
          });
        },
      );

      const { deps, removeDirectory } = exportDeps(fs, registry, renderer, run);
      const response = await startExport(deps, {
        root,
        outputPath: out(root, "final.mp4"),
        brand: BRAND,
        geometry: { fps: 10, width: 320, height: 180 },
      });

      expect(response.status).toBe(202);
      const jobId = (response.body as { id: string }).id;
      await waitUntil(() =>
        run.mock.calls.some((call) => isConcat((call as unknown[])[1] as string[])),
      );

      await registry.cancel(jobId);
      await waitUntil(() => concatSettled);
      await waitUntil(() => removeDirectory.mock.calls.length > 0);

      expect(concatSawAbort).toBe(true);
      expect(registry.get(jobId)?.status).toBe("cancelled");
      expect(fs.files.has(out(root, "final.mp4"))).toBe(false);
      expect(fs.files.has(out(root, "final.mp4.provenance.json"))).toBe(false);
      expect(removeDirectory).toHaveBeenCalledWith(`${root}/cache/assembly/${jobId}`);
      expect(fs.directories.has(`${root}/cache/assembly/${jobId}`)).toBe(false);
    });

    it("kills a hanging segment render and publishes nothing on cancel", async () => {
      const { fs, root } = await seedExport();
      const registry = await jobRegistry();
      const renderer: SlideRenderer = { render: vi.fn(async () => MANIFEST) };

      let segmentSawAbort = false;
      let segmentSettled = false;
      const run = vi.fn(
        async (_file: string, args: readonly string[], options?: { signal?: AbortSignal }) => {
          if (isConcat(args)) {
            return;
          }
          await new Promise<void>((_resolve, reject) => {
            const signal = options?.signal;
            const onAbort = () => {
              segmentSawAbort = true;
              reject(new ExportError("cancelled", "export cancelled"));
            };
            if (signal?.aborted === true) {
              onAbort();
            } else {
              signal?.addEventListener("abort", onAbort, { once: true });
            }
          }).finally(() => {
            segmentSettled = true;
          });
        },
      );

      const { deps, removeDirectory } = exportDeps(fs, registry, renderer, run);
      const response = await startExport(deps, {
        root,
        outputPath: out(root, "final.mp4"),
        brand: BRAND,
        geometry: { fps: 10, width: 320, height: 180 },
      });

      expect(response.status).toBe(202);
      const jobId = (response.body as { id: string }).id;
      await waitUntil(() =>
        run.mock.calls.some((call) => !isConcat((call as unknown[])[1] as string[])),
      );

      await registry.cancel(jobId);
      await waitUntil(() => segmentSettled);
      await waitUntil(() => removeDirectory.mock.calls.length > 0);

      expect(segmentSawAbort).toBe(true);
      expect(registry.get(jobId)?.status).toBe("cancelled");
      expect(fs.files.has(out(root, "final.mp4"))).toBe(false);
      expect(fs.files.has(out(root, "final.mp4.provenance.json"))).toBe(false);
      expect(removeDirectory).toHaveBeenCalledWith(`${root}/cache/assembly/${jobId}`);
      expect(fs.directories.has(`${root}/cache/assembly/${jobId}`)).toBe(false);
    });
  });

  describe("speaker audio", () => {
    const VIDEO_ONLY: MediaInfo = {
      durationSeconds: 4,
      formatName: "mov",
      sizeBytes: 1,
      streams: [{ index: 0, kind: "video", codec: "h264", width: 320, height: 180 }],
    };
    const WITH_AUDIO: MediaInfo = {
      ...VIDEO_ONLY,
      streams: [
        ...VIDEO_ONLY.streams,
        { index: 1, kind: "audio", codec: "aac", channels: 2, sampleRate: 48000 },
      ],
    };

    async function exportWith(probe: (file: string) => Promise<MediaInfo>) {
      const { fs, root, project } = seeded();
      await saveStoryboard(root, STORYBOARD);
      const registry = await jobRegistry();
      const renderer: SlideRenderer = { render: vi.fn(async () => MANIFEST) };
      const run = vi.fn(concatWritingRun(fs));

      const response = await startExport(
        { fs, registry, renderer, run, now, rendererReady: () => true, probe, realpath: identity },
        {
          root,
          outputPath: out(root, "final.mp4"),
          brand: BRAND,
          geometry: { fps: 10, width: 320, height: 180 },
        },
      );
      const jobId = (response.body as { id: string }).id;
      for (let attempt = 0; attempt < 100; attempt += 1) {
        const current = registry.get(jobId)?.status;
        if (current === "done" || current === "failed") {
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 10));
      }

      const calls = run.mock.calls.map((call) => (call as unknown as [string, string[]])[1]);
      const filters = calls
        .filter((args) => args.includes("-filter_complex") && args.includes(sourcePath(project)))
        .map((args) => args[args.indexOf("-filter_complex") + 1] ?? "");
      const composites = calls.filter(
        (args) =>
          args.includes("-filter_complex") && args.some((arg) => arg.includes("slice-media-")),
      );
      return { status: registry.get(jobId)?.status, filters, composites };
    }

    it("plays the slice audio under the slide when the source has audio", async () => {
      const { status, filters, composites } = await exportWith(async () => WITH_AUDIO);

      expect(status).toBe("done");
      expect(filters.some((filter) => filter.includes("[0:a]"))).toBe(true);
      expect(filters.some((filter) => filter.includes("concat=n="))).toBe(true);
      expect(composites.length).toBeGreaterThan(0);
      expect(composites[0]?.some((arg) => arg.includes("slice-media-"))).toBe(true);
    });

    it("feeds silence when the probed source has no audio stream", async () => {
      const { status, filters } = await exportWith(async () => VIDEO_ONLY);

      expect(status).toBe("done");
      expect(filters.length).toBeGreaterThan(0);
      expect(filters.some((filter) => filter.includes("[0:a]"))).toBe(false);
      expect(filters.some((filter) => filter.includes("anullsrc"))).toBe(true);
    });

    it("assumes audio when the probe fails", async () => {
      const { status, filters } = await exportWith(async () => {
        throw new Error("ffprobe failed");
      });

      expect(status).toBe("done");
      expect(filters.some((filter) => filter.includes("[0:a]"))).toBe(true);
    });
  });

  describe("destination alias safety", () => {
    it("rejects a destination equal to the take file before creating a job", async () => {
      const { fs, root, registry, renderer, run, project } = await setup({ media: true });
      const create = vi.spyOn(registry, "create");
      const takePath = sourcePath(project);

      const response = await startExport(
        { fs, registry, renderer, run, now, rendererReady: () => true, realpath: identity },
        { root, outputPath: takePath, brand: BRAND },
      );

      expect(response.status).toBe(400);
      expect((response.body as { error: string }).error).toBe(
        "outputPath must not be the source video",
      );
      expect(create).not.toHaveBeenCalled();
      expect(run).not.toHaveBeenCalled();
    });

    it("rejects a destination that resolves to a generated asset before creating a job", async () => {
      const { fs, root, registry, renderer, run } = await setup({
        media: true,
        words: THREE_WORDS,
        storyboard: {
          schemaVersion: 1,
          scenes: [
            {
              id: "hero",
              anchor: { kind: "words", sourceId: "", transcriptVersion: 0, startWordId: "w0", endWordId: "w1" },
              visual: "generated-image",
              layer: "full-frame",
              assetId: ASSET_ID,
            },
          ],
        },
      });
      const create = vi.spyOn(registry, "create");
      const assetPath = `${root}/assets/generated/${ASSET_ID}`;
      const aliasAsset = async (value: string) =>
        value === out(root, "final.mp4") ? assetPath : value;

      const response = await startExport(
        { fs, registry, renderer, run, now, rendererReady: () => true, realpath: aliasAsset },
        { root, outputPath: out(root, "final.mp4"), brand: BRAND },
      );

      expect(response.status).toBe(400);
      expect((response.body as { error: string }).error).toBe(
        "outputPath must not be an input file of this storyboard",
      );
      expect(create).not.toHaveBeenCalled();
      expect(run).not.toHaveBeenCalled();
    });

    it("rejects a destination that resolves to the brand music before creating a job", async () => {
      const { fs, root, registry, renderer, run } = await setup({ media: true });
      const create = vi.spyOn(registry, "create");
      const musicPath = `${root}/assets/music.mp3`;
      const aliasMusic = async (value: string) =>
        value === out(root, "final.mp4") ? musicPath : value;

      const response = await startExport(
        { fs, registry, renderer, run, now, rendererReady: () => true, realpath: aliasMusic },
        {
          root,
          outputPath: out(root, "final.mp4"),
          brand: { ...BRAND, music: { assetPath: "assets/music.mp3", volume: 0.25 } },
        },
      );

      expect(response.status).toBe(400);
      expect((response.body as { error: string }).error).toBe(
        "outputPath must not be an input file of this storyboard",
      );
      expect(create).not.toHaveBeenCalled();
      expect(run).not.toHaveBeenCalled();
    });

    it("returns 409 destination-exists when destination exists without replaceToken (S8a)", async () => {
      const { fs, root, registry, renderer, run } = await setup({ media: true });
      const create = vi.spyOn(registry, "create");
      const destination = out(root, "final.mp4");
      fs.files.set(destination, "old-bytes");

      const response = await startExport(
        { fs, registry, renderer, run, now, rendererReady: () => true, realpath: identity, lstat: fsOverDiskLstat(fs) } as unknown as Parameters<typeof startExport>[0],
        { root, outputPath: destination, brand: BRAND },
      );

      expect(response.status, JSON.stringify(response.body)).toBe(409);
      const body = response.body as Record<string, unknown>;
      expect(Object.keys(body).sort()).toEqual(["code", "error", "outputPath", "token"]);
      expect(body.code).toBe("destination-exists");
      expect(body.outputPath).toBe(destination);
      expect(typeof body.error).toBe("string");
      expect(String(body.error).toLowerCase()).not.toContain("already exists");
      expect(typeof body.token).toBe("string");
      expect((body.token as string).length).toBeGreaterThan(0);
      expect(create).not.toHaveBeenCalled();
      expect(fs.files.get(destination)).toBe("old-bytes");
    });

    it("keeps alias refusal ahead of destination-exists when destination exists (S8a guard)", async () => {
      const { fs, root, registry, renderer, run, project } = await setup({ media: true });
      const create = vi.spyOn(registry, "create");
      const takePath = sourcePath(project);
      // make "destination" exist on disk in the fake fs too
      fs.files.set(takePath, "take-bytes");

      const response = await startExport(
        { fs, registry, renderer, run, now, rendererReady: () => true, realpath: identity },
        { root, outputPath: takePath, brand: BRAND },
      );

      expect(response.status).toBe(400);
      expect((response.body as { error: string }).error).toBe("outputPath must not be the source video");
      expect((response.body as { code?: string }).code).not.toBe("destination-exists");
      expect(create).not.toHaveBeenCalled();
    });
  });

  it("fails the storyboard export job when destination appears during export (S8a)", async () => {
    const talkBoard = {
      schemaVersion: 1,
      scenes: [
        {
          id: "talk",
          anchor: { kind: "words", sourceId: "", transcriptVersion: 0, startWordId: "w0", endWordId: "w1" },
          visual: "talk",
          layer: "full-frame",
        },
      ],
    };
    const { fs, root, registry, renderer, run } = await setup({
      media: true,
      words: THREE_WORDS,
      storyboard: talkBoard,
    });
    const destination = out(root, "final.mp4");
    const runWithChange = vi.fn(async (file: string, args: readonly string[]) => {
      // The destination appears while FFmpeg runs, before the publish check.
      fs.files.set(destination, "someone-else");
      await writeFile(destination, "someone-else");
      return run(file, args);
    });

    const response = await startExport(
      { fs, registry, renderer, run: runWithChange, now, rendererReady: () => true, realpath: identity, lstat: fsOverDiskLstat(fs) } as unknown as Parameters<typeof startExport>[0],
      { root, outputPath: destination, brand: BRAND, geometry: { fps: 10, width: 320, height: 180 } },
    );
    expect(response.status, JSON.stringify(response.body)).toBe(202);
    const jobId = (response.body as { id: string }).id;
    await vi.waitFor(() => {
      expect(["done", "failed", "cancelled"]).toContain(registry.get(jobId)?.status);
    });
    expect(registry.get(jobId)?.status).toBe("failed");
    expect(registry.get(jobId)?.error).toMatch(/destination changed/i);
    expect(registry.get(jobId)?.error).toMatch(/did not replace/i);
    // The fake fs and the real disk agree: neither holds the export's bytes.
    expect(fs.files.get(destination)).toBe("someone-else");
    expect(await readFile(destination, "utf8")).toBe("someone-else");
  });

describe("storyboard export with a generated run", () => {
  const TALK_BOARD = {
    schemaVersion: 1,
    scenes: [
      {
        id: "talk",
        anchor: { kind: "words", sourceId: "", transcriptVersion: 0, startWordId: "w0", endWordId: "w1" },
        visual: "talk",
        layer: "full-frame",
      },
    ],
  };

  /** Inserts a matched speech row and punches in directly with the stored facts. */
  async function punchForExport(
    project: TestProject,
    options: {
      cover: "auto" | "keep-picture";
      start?: number;
      end?: number;
      assetId?: string;
      withRow?: boolean;
      duration?: number;
    },
  ): Promise<{ assetId: string; itemId: string; wordIds: string[] }> {
    const start = options.start ?? 0.2;
    const end = options.end ?? 0.7;
    const duration = options.duration ?? 1.2;
    const bytes = Buffer.from("matched-bytes");
    const assetId = options.assetId ?? createHash("sha256").update(bytes).digest("hex");
    if (options.withRow !== false) {
      await mkdir(path.join(project.root, "assets", "speech"), { recursive: true });
      await writeFile(path.join(project.root, "assets", "speech", `${assetId}.wav`), bytes);
      const raw = openSpeechDatabase(project.root);
      try {
        raw
          .prepare(
            `INSERT INTO speech_assets
               (asset_id, provider, kind, path, media_type, duration_seconds, sample_rate,
                channels, created_at)
             VALUES (?, 'fake', 'matched', ?, 'audio/wav', ?, 48000, 2, ?)`,
          )
          .run(assetId, `assets/speech/${assetId}.wav`, duration, new Date().toISOString());
      } finally {
        raw.close();
      }
    }
    const db = project.open();
    try {
      const view = db.view();
      const clip = view.items.find((item) => item.kind === "clip");
      if (clip === undefined || clip.kind !== "clip") throw new Error("no clip");
      const opId = randomUUID();
      const outcome = db.applyOperation(
        {
          opId,
          sequenceId: view.sequenceId!,
          expectedRevision: view.revision,
          op: {
            kind: "punchIn",
            targets: [{ itemId: clip.id, inSeconds: start, outSeconds: end }],
            assetId,
            heardId: "heard-1",
            transcriptVersion: 1,
            heardSettingsHash: "hash",
            text: "fixed words",
            cover: options.cover,
            assetDurationSeconds: duration,
            words: [
              { id: "w0", text: "fixed", start: 0, end: duration / 2 },
              { id: "w1", text: "words", start: duration / 2, end: duration },
            ],
            coverSourceSeconds: start,
            providerAssetId: "p".repeat(64),
          },
        },
        'punch in "fixed words"',
      );
      expect(outcome.status).toBe(200);
      const after = db.view();
      const generated = after.items.find((item) => item.kind === "generated");
      if (generated === undefined || generated.kind !== "generated") {
        throw new Error("no generated item");
      }
      return { assetId, itemId: generated.id, wordIds: generated.words.map((word) => word.id) };
    } finally {
      db.close();
    }
  }

  async function waitForJob(registry: JobRegistry, jobId: string) {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const status = registry.get(jobId)?.status;
      if (status === "done" || status === "failed") {
        return status;
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    return registry.get(jobId)?.status;
  }

  function ffmpegCalls(run: ReturnType<typeof vi.fn>): string[][] {
    return (run.mock.calls as unknown as [string, string[]][])
      .filter(([file]) => file === "ffmpeg")
      .map(([, args]) => args);
  }

  it("renders a keep-picture run with the matched audio and no source sound", async () => {
    const { fs, root, registry, renderer, run, project } = await setup({
      media: true,
      words: THREE_WORDS,
      storyboard: TALK_BOARD,
    });
    const { assetId } = await punchForExport(project, { cover: "keep-picture" });

    const response = await startExport(
      { fs, registry, renderer, run, now, rendererReady: () => true, realpath: identity },
      { root, outputPath: out(root, "final.mp4"), brand: BRAND, geometry: { fps: 10, width: 320, height: 180 } },
    );

    expect(response.status).toBe(202);
    const jobId = (response.body as { id: string }).id;
    expect(await waitForJob(registry, jobId), JSON.stringify(registry.get(jobId))).toBe("done");
    const calls = ffmpegCalls(run);
    const generated = calls.filter((args) => args.includes(`${root}/assets/speech/${assetId}.wav`));
    expect(generated).toHaveLength(1);
    const filter = generated[0]![generated[0]!.indexOf("-filter_complex") + 1]!;
    expect(filter).toContain("[1:a]atrim=start=0.000000:end=1.200000");
    expect(filter).toContain("[0:v]trim=start=0.200000");
    expect(filter).not.toContain("[0:a]");
    expect(calls.some((args) => args.join(" ").includes("color=c=black"))).toBe(false);
  });

  it("resolves an auto cover from the slide scene with clamped cues", async () => {
    const { fs, root, registry, renderer, run, project } = await setup({
      media: true,
      words: THREE_WORDS,
      storyboard: {
        schemaVersion: 1,
        scenes: [
          {
            id: "s1",
            anchor: { kind: "words", sourceId: "", transcriptVersion: 0, startWordId: "w0", endWordId: "w1" },
            visual: "slide",
            layer: "full-frame",
            template: "title",
            props: {
              title: "Hello",
              card: { cueWordId: "w1" },
              dropped: { cueWordId: "not-in-transcript" },
            },
          },
        ],
      },
    });
    await punchForExport(project, { cover: "auto" });

    const response = await startExport(
      { fs, registry, renderer, run, now, rendererReady: () => true, realpath: identity },
      { root, outputPath: out(root, "final.mp4"), brand: BRAND, geometry: { fps: 10, width: 320, height: 180 } },
    );

    expect(response.status).toBe(202);
    const jobId = (response.body as { id: string }).id;
    expect(await waitForJob(registry, jobId)).toBe("done");
    const rendered = (renderer.render as ReturnType<typeof vi.fn>).mock.calls.map(
      ([request]) => request as { template: string; durationSeconds: number; props: Record<string, unknown> },
    );
    const covers = rendered.filter((request) => Math.abs(request.durationSeconds - 1.2) < 1e-9);
    expect(covers.length).toBeGreaterThan(0);
    for (const cover of covers) {
      expect(cover.template).toBe("title");
       expect(cover.props).toMatchObject({
         card: { cueSeconds: 0 },
         droppedSuppressed: true,
       });
    }
  });

  it("keeps one cover across a scene boundary with coherent offsets", async () => {
    const { fs, root, registry, renderer, run, project } = await setup({
      media: true,
      words: THREE_WORDS,
      storyboard: TALK_BOARD,
    });
    const punched = await punchForExport(project, { cover: "auto", duration: 2 });
    await saveStoryboard(root, {
      schemaVersion: 1,
      scenes: [
        {
          id: "s1",
          anchor: { kind: "words", sourceId: "", transcriptVersion: 0, startWordId: punched.wordIds[0]!, endWordId: punched.wordIds[0]! },
          visual: "slide",
          layer: "full-frame",
          template: "title",
          props: { title: "One" },
        },
        {
          id: "s2",
          anchor: { kind: "words", sourceId: "", transcriptVersion: 0, startWordId: punched.wordIds[1]!, endWordId: punched.wordIds[1]! },
          visual: "slide",
          layer: "full-frame",
          template: "bullets",
          props: { title: "Two" },
        },
      ],
    });

    const response = await startExport(
      { fs, registry, renderer, run, now, rendererReady: () => true, realpath: identity },
      { root, outputPath: out(root, "final.mp4"), brand: BRAND, geometry: { fps: 10, width: 320, height: 180 } },
    );

    expect(response.status, JSON.stringify(response.body)).toBe(202);
    const exportJobId = (response.body as { id: string }).id;
    const exportStatus = await waitForJob(registry, exportJobId);
    expect(exportStatus).toBe("done");
    const rendered = (renderer.render as ReturnType<typeof vi.fn>).mock.calls.map(
      ([request]) => request as { template: string; durationSeconds: number },
    );
    const calls = (run.mock.calls as unknown[]).filter(
      (call) => (call as unknown[])[0] === "ffmpeg",
    ) as [string, string[]][];
    // All fragments share the whole-item cover render and keep their visual offsets.
    expect(
      rendered.filter(
        (request) => request.template === "title" && Math.abs(request.durationSeconds - 2) < 1e-9,
      ),
    ).toHaveLength(1);
    const steps = calls
      .map(([, args]) => args)
      .filter((args) => args.includes(`${root}/assets/speech/${punched.assetId}.wav`));
    expect(steps).toHaveLength(2);
    const filters = steps.map((args) => args[args.indexOf("-filter_complex") + 1] ?? "");
    expect(filters[0]).toContain("[1:a]atrim=start=0.000000:end=1.000000");
    expect(filters[1]).toContain("[1:a]atrim=start=1.000000:end=2.000000");
    expect(filters[0]).toContain("[0:v]trim=start=0.000000");
    expect(filters[1]).toContain("[0:v]trim=start=1.000000");
    for (const args of steps) {
      expect(args).toContain("-framerate");
    }
    expect(rendered.some((request) => request.template === "bullets")).toBe(true);
  });

  it.each(["assembly", "slides"] as const)(
    "rejects a symlinked storyboard %s directory before rendering into it",
    async (target) => {
      const { fs, root, registry, renderer, run, project } = await setup({
        media: true,
        words: THREE_WORDS,
        storyboard: TALK_BOARD,
      });
      await punchForExport(project, { cover: "auto" });
      const cacheRoot = path.join(root, "cache");
      await mkdir(cacheRoot, { recursive: true });
      const outside = await mkdtemp(path.join(tmpdir(), `verbal-storyboard-${target}-`));
      const symlinkTarget =
        target === "assembly"
          ? path.join(cacheRoot, "assembly")
          : path.join(cacheRoot, "slides");
      await symlink(outside, symlinkTarget);
      try {
        const response = await startExport(
          { fs, registry, renderer, run, now, rendererReady: () => true, realpath: identity },
          { root, outputPath: out(root, "final.mp4"), brand: BRAND, geometry: { fps: 10, width: 320, height: 180 } },
        );
        expect(response.status).toBe(202);
        const jobId = (response.body as { id: string }).id;
        expect(await waitForJob(registry, jobId)).toBe("failed");
        expect(await readdir(outside)).toEqual([]);
        expect(run).not.toHaveBeenCalled();
        if (target === "slides") expect(renderer.render).not.toHaveBeenCalled();
      } finally {
        await rm(outside, { recursive: true, force: true });
      }
    },
  );

  it("does not clean a symlinked assembly path when checked setup refuses it", async () => {
    const { fs, root, registry, renderer, run, project } = await setup({
      media: true,
      words: THREE_WORDS,
      storyboard: TALK_BOARD,
    });
    await punchForExport(project, { cover: "auto" });
    const cacheRoot = path.join(root, "cache");
    await mkdir(cacheRoot, { recursive: true });
    const outside = await mkdtemp(path.join(tmpdir(), "verbal-storyboard-cleanup-"));
    const assemblyPath = path.join(cacheRoot, "assembly");
    await symlink(outside, assemblyPath);
    const sentinel = path.join(outside, "keep.txt");
    await writeFile(sentinel, "keep");
    const removeDirectory = vi.fn(async () => undefined);
    try {
      const response = await startExport(
        {
          fs,
          registry,
          renderer,
          run,
          now,
          rendererReady: () => true,
          realpath: identity,
          removeDirectory,
        },
        { root, outputPath: out(root, "final.mp4"), brand: BRAND, geometry: { fps: 10, width: 320, height: 180 } },
      );
      expect(response.status).toBe(202);
      const jobId = (response.body as { id: string }).id;
      expect(await waitForJob(registry, jobId)).toBe("failed");
      expect(removeDirectory).not.toHaveBeenCalled();
      expect(await readFile(sentinel, "utf8")).toBe("keep");
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });

  it("covers a generated item at the sequence start from the first scene", async () => {
    const { fs, root, registry, renderer, run, project } = await setup({
      media: true,
      words: THREE_WORDS,
      storyboard: {
        schemaVersion: 1,
        scenes: [
          {
            id: "s1",
            anchor: { kind: "words", sourceId: "", transcriptVersion: 0, startWordId: "w0", endWordId: "w1" },
            visual: "slide",
            layer: "full-frame",
            template: "title",
            props: { title: "Hello" },
          },
        ],
      },
    });
    const { assetId } = await punchForExport(project, { cover: "auto", start: 0, end: 0.6 });

    const response = await startExport(
      { fs, registry, renderer, run, now, rendererReady: () => true, realpath: identity },
      { root, outputPath: out(root, "final.mp4"), brand: BRAND, geometry: { fps: 10, width: 320, height: 180 } },
    );

    expect(response.status).toBe(202);
    expect(await waitForJob(registry, (response.body as { id: string }).id)).toBe("done");
    const calls = ffmpegCalls(run);
    const generated = calls.filter(
      (args) => args.includes("-framerate") && args.includes(`${root}/assets/speech/${assetId}.wav`),
    );
    expect(generated.length).toBeGreaterThan(0);
  });

  it("refuses a missing matched asset before the job with one sentence", async () => {
    const { fs, root, registry, renderer, run, project } = await setup({
      media: true,
      words: THREE_WORDS,
      storyboard: TALK_BOARD,
    });
    const { itemId } = await punchForExport(project, {
      cover: "keep-picture",
      assetId: "n".repeat(64),
      withRow: false,
    });
    const create = vi.spyOn(registry, "create");

    const response = await startExport(
      { fs, registry, renderer, run, now, rendererReady: () => true, realpath: identity },
      { root, outputPath: out(root, "final.mp4"), brand: BRAND, geometry: { fps: 10, width: 320, height: 180 } },
    );

    expect(response.status).toBe(409);
    expect(response.body).toEqual({
      code: "asset-missing",
      error: `The generated clip in ${itemId} is missing. Undo the punch-in.`,
    });
    expect(create).not.toHaveBeenCalled();
  });

  it.each(["changed bytes", "wrong provider", "symlinked file"] as const)(
    "refuses storyboard export when the matched asset has %s before creating a job",
    async (failure) => {
      const { fs, root, registry, renderer, run, project } = await setup({
        media: true,
        words: THREE_WORDS,
        storyboard: TALK_BOARD,
      });
      const { assetId, itemId } = await punchForExport(project, {
        cover: "keep-picture",
        start: 0,
        end: 0.6,
      });
      const assetPath = path.join(root, "assets", "speech", `${assetId}.wav`);
      let outside = "";
      if (failure === "changed bytes") await writeFile(assetPath, "modified");
      if (failure === "wrong provider") {
        const raw = openSpeechDatabase(root);
        try {
          raw.prepare("UPDATE speech_assets SET provider = 'minimax' WHERE asset_id = ?").run(assetId);
        } finally {
          raw.close();
        }
      }
      if (failure === "symlinked file") {
        outside = await mkdtemp(path.join(tmpdir(), "verbal-storyboard-asset-"));
        const external = path.join(outside, "asset.wav");
        await writeFile(external, Buffer.from("matched-bytes"));
        await unlinkFile(assetPath);
        await symlink(external, assetPath);
      }
      const create = vi.spyOn(registry, "create");
      try {
        const response = await startExport(
          { fs, registry, renderer, run, now, rendererReady: () => true, realpath: identity },
          { root, outputPath: out(root, "final.mp4"), brand: BRAND, geometry: { fps: 10, width: 320, height: 180 } },
        );
        expect(response).toEqual({
          status: 409,
          body: {
            code: "asset-missing",
            error: `The generated clip in ${itemId} is missing. Undo the punch-in.`,
          },
        });
        expect(create).not.toHaveBeenCalled();
      } finally {
        if (outside !== "") await rm(outside, { recursive: true, force: true });
      }
    },
  );

  it("falls to a text card with a warning when the scene asset is missing", async () => {
    const { fs, root, registry, renderer, run, project } = await setup({
      media: true,
      words: THREE_WORDS,
      storyboard: {
        schemaVersion: 1,
        scenes: [
          {
            id: "g1",
            anchor: { kind: "words", sourceId: "", transcriptVersion: 0, startWordId: "w0", endWordId: "w1" },
            visual: "generated-image",
            layer: "full-frame",
            assetId: ASSET_ID,
          },
        ],
      },
    });
    await punchForExport(project, { cover: "auto" });
    const missing = async (value: string) => {
      if (value.includes("assets/generated")) {
        throw Object.assign(new Error("missing"), { code: "ENOENT" });
      }
      return value;
    };

    const response = await startExport(
      { fs, registry, renderer, run, now, rendererReady: () => true, realpath: missing },
      { root, outputPath: out(root, "final.mp4"), brand: BRAND, geometry: { fps: 10, width: 320, height: 180 } },
    );

    expect(response.status).toBe(202);
    expect(await waitForJob(registry, (response.body as { id: string }).id)).toBe("done");
    const rendered = (renderer.render as ReturnType<typeof vi.fn>).mock.calls.map(
      ([request]) => request as { template: string; props: Record<string, unknown> },
    );
    expect(rendered.some((request) => request.template === "title")).toBe(true);
    const manifest = JSON.parse(fs.files.get(out(root, "final.mp4.provenance.json")) ?? "{}") as {
      coverWarnings?: string[];
    };
    expect(manifest.coverWarnings?.some((warning) => warning.includes(ASSET_ID))).toBe(true);
  });

  it("plays a scene with a missing picture as talk with a warning and no punch-in", async () => {
    const { fs, root, registry, renderer, run } = await setup({
      media: true,
      words: THREE_WORDS,
      storyboard: {
        schemaVersion: 1,
        scenes: [
          {
            id: "g1",
            anchor: { kind: "words", sourceId: "", transcriptVersion: 0, startWordId: "w0", endWordId: "w1" },
            visual: "generated-image",
            layer: "full-frame",
            assetId: ASSET_ID,
          },
        ],
      },
    });
    const missing = async (value: string) => {
      if (value.includes("assets/generated")) {
        throw Object.assign(new Error("missing"), { code: "ENOENT" });
      }
      return value;
    };

    const response = await startExport(
      { fs, registry, renderer, run, now, rendererReady: () => true, realpath: missing },
      { root, outputPath: out(root, "final.mp4"), brand: BRAND, geometry: { fps: 10, width: 320, height: 180 } },
    );

    expect(response.status).toBe(202);
    expect(await waitForJob(registry, (response.body as { id: string }).id)).toBe("done");
    const calls = (run.mock.calls as unknown as [string, string[]][]).filter(
      ([file]) => file === "ffmpeg",
    );
    expect(calls.some(([, args]) => args.includes("-ss"))).toBe(true);
    expect(
      calls.some(([, args]) => args.some((arg) => arg.includes(ASSET_ID))),
    ).toBe(false);
    const manifest = JSON.parse(fs.files.get(out(root, "final.mp4.provenance.json")) ?? "{}") as {
      coverWarnings?: string[];
    };
    const matches = (manifest.coverWarnings ?? []).filter(
      (warning) => warning.includes("g1") && warning.includes(ASSET_ID),
    );
    expect(matches).toHaveLength(1);
  });

  it("writes a provenance file with its optional fields that the next export can replace", async () => {
    const { fs, root, registry, renderer, run } = await setup({
      media: true,
      words: THREE_WORDS,
      storyboard: {
        schemaVersion: 1,
        scenes: [
          {
            id: "g1",
            anchor: { kind: "words", sourceId: "", transcriptVersion: 0, startWordId: "w0", endWordId: "w1" },
            visual: "generated-image",
            layer: "full-frame",
            assetId: ASSET_ID,
          },
          {
            id: "s1",
            anchor: { kind: "words", sourceId: "", transcriptVersion: 0, startWordId: "w2", endWordId: "w2" },
            visual: "slide",
            layer: "full-frame",
            template: "bullets",
            props: { title: "T", items: [{ text: "one", cueWordId: "nope" }] },
          },
        ],
      },
    });
    await mkdir(path.join(root, "assets"), { recursive: true });
    await writeFile(path.join(root, "assets", "music.mp3"), "music");
    const missing = async (value: string) => {
      if (value.includes("assets/generated")) {
        throw Object.assign(new Error("missing"), { code: "ENOENT" });
      }
      return value;
    };

    const response = await startExport(
      { fs, registry, renderer, run, now, rendererReady: () => true, realpath: missing },
      {
        root,
        outputPath: out(root, "final.mp4"),
        brand: { ...BRAND, music: { assetPath: "assets/music.mp3", volume: 0.25 } },
        geometry: { fps: 10, width: 320, height: 180 },
      },
    );

    expect(response.status, JSON.stringify(response.body)).toBe(202);
    expect(await waitForJob(registry, (response.body as { id: string }).id)).toBe("done");
    const text = fs.files.get(out(root, "final.mp4.provenance.json")) ?? "";
    const manifest = JSON.parse(text) as ProvenanceManifest;
    expect(manifest.music).toBeDefined();
    expect(manifest.droppedCues?.length).toBeGreaterThan(0);
    expect(manifest.coverWarnings?.length).toBeGreaterThan(0);
    expect(manifest.scenes.some((scene) => scene.template !== undefined)).toBe(true);
    expect(isVerbalProvenance(text)).toBe(true);
  });
});

describe("storyboard export verified output (S8b)", () => {
  const GEOMETRY_8 = { fps: 8, width: 320, height: 180 };

  /** Waits for the job to settle and answers its status. */
  async function settled(registry: JobRegistry, jobId: string): Promise<string | undefined> {
    await vi.waitFor(
      () => {
        expect(["done", "failed", "cancelled"]).toContain(registry.get(jobId)?.status);
      },
      { timeout: 10_000 },
    );
    return registry.get(jobId)?.status;
  }

  /**
   * Starts one export whose `probeOutput` answers `answer` with the plan values.
   * The plan is available because `onPlanned` runs before the job.
   */
  async function exportWithProbe(
    answer: (observed: { planned: number; frames: number }) =>
      | { durationSeconds: number | null; videoSeconds: number | null; frameCount: number }
      | Error,
  ) {
    const { fs, root, registry, renderer, run } = await setup({ media: true });
    const observed = { planned: 0, frames: 0 };
    const response = await startExport(
      {
        fs,
        registry,
        renderer,
        run,
        now,
        rendererReady: () => true,
        probeOutput: async () => {
          const value = answer(observed);
          if (value instanceof Error) throw value;
          return value;
        },
      },
      { root, outputPath: out(root, "final.mp4"), brand: BRAND, geometry: GEOMETRY_8 },
      {
        onPlanned: (durationSeconds) => {
          observed.planned = durationSeconds;
          observed.frames = Math.round(durationSeconds * GEOMETRY_8.fps);
        },
      },
    );
    expect(response.status).toBe(202);
    const jobId = (response.body as { id: string }).id;
    return { registry, jobId, status: await settled(registry, jobId) };
  }

  it.each([1, -1])("accepts a measured length %s s from the plan", async (off) => {
    const { registry, jobId } = await exportWithProbe(({ planned, frames }) => ({
      durationSeconds: planned + off,
      videoSeconds: null,
      frameCount: frames,
    }));

    expect(registry.get(jobId)?.status).toBe("done");
  });

  it.each([1.01, -1.01])("refuses a measured length %s s from the plan", async (off) => {
    const { registry, jobId } = await exportWithProbe(({ planned, frames }) => ({
      durationSeconds: planned + off,
      videoSeconds: null,
      frameCount: frames,
    }));

    expect(registry.get(jobId)?.status).toBe("failed");
    expect(String(registry.get(jobId)?.error)).toMatch(/planned/);
  });

  it("publishes a different frame count of the right length with a warning", async () => {
    // At 8 fps one frame is more than 0.1 s of picture.
    const { registry, jobId } = await exportWithProbe(({ planned, frames }) => ({
      durationSeconds: planned,
      videoSeconds: null,
      frameCount: frames + 1,
    }));

    expect(registry.get(jobId)).toMatchObject({
      status: "done",
      result: {
        warnings: expect.arrayContaining([
          "The picture has 1 more frame than planned. Look at the cuts before you publish.",
        ]) as string[],
      },
    });
  });

  it("refuses a rendered file that the probe cannot read", async () => {
    const { registry, jobId } = await exportWithProbe(() => new Error("ffprobe failed"));

    expect(registry.get(jobId)?.status).toBe("failed");
    expect(String(registry.get(jobId)?.error)).toMatch(/ffprobe failed/);
  });

  it("refuses a rendered file with no duration", async () => {
    const { registry, jobId } = await exportWithProbe(({ frames }) => ({
      durationSeconds: null,
      videoSeconds: null,
      frameCount: frames,
    }));

    expect(registry.get(jobId)?.status).toBe("failed");
    expect(String(registry.get(jobId)?.error)).toMatch(/found no length/);
  });

  it("keeps the destination and the old sidecar when the verification refuses", async () => {
    const { fs, root, registry, renderer, run } = await setup({ media: true });
    const destination = out(root, "final.mp4");
    const sidecar = `${destination}.provenance.json`;
    await fs.mkdir(path.dirname(destination));
    await writeFile(destination, "old-media");
    await writeFile(sidecar, OLD_PROVENANCE);
    const observed = { planned: 0 };
    const options = {
      onPlanned: (durationSeconds: number) => {
        observed.planned = durationSeconds;
      },
    };
    const deps = {
      fs,
      registry,
      renderer,
      run,
      now,
      rendererReady: () => true,
      probeOutput: async () => ({
        durationSeconds: observed.planned + 1.5,
        videoSeconds: observed.planned + 1.5,
        frameCount: Math.round(observed.planned * GEOMETRY_8.fps),
      }),
    };
    const body = { root, outputPath: destination, brand: BRAND, geometry: GEOMETRY_8 };

    const first = await startExport(deps, body, options);
    expect(first.status).toBe(409);
    const token = (first.body as { token?: string }).token;
    expect(typeof token).toBe("string");
    const second = await startExport(deps, { ...body, replaceToken: token }, options);
    expect(second.status, JSON.stringify(second.body)).toBe(202);
    const jobId = (second.body as { id: string }).id;

    expect(await settled(registry, jobId)).toBe("failed");
    expect(await readFile(destination, "utf8")).toBe("old-media");
    expect(await readFile(sidecar, "utf8")).toBe(OLD_PROVENANCE);
    const partials = (await readdir(path.dirname(destination))).filter((file) =>
      file.includes(".partial"),
    );
    expect(partials).toEqual([]);
  });
});

/** A provenance file that an earlier export wrote: the export may replace it. */
const OLD_PROVENANCE = `${JSON.stringify(
  {
    schemaVersion: 1,
    createdAt: "2026-11-20T00:00:00.000Z",
    outputPath: "/old/film.mp4",
    brandKitHash: "0".repeat(64),
    scenes: [{ sceneId: "s1" }],
  },
  null,
  2,
)}\n`;

describe("storyboard export sidecar and replacement decisions (S8b)", () => {
  async function settled(registry: JobRegistry, jobId: string): Promise<string | undefined> {
    await vi.waitFor(
      () => {
        expect(["done", "failed", "cancelled"]).toContain(registry.get(jobId)?.status);
      },
      { timeout: 10_000 },
    );
    return registry.get(jobId)?.status;
  }

  it("writes the sidecar content with the final path, never a partial", async () => {
    const { fs, root, registry, renderer, run } = await setup({ media: true });

    const response = await startExport(
      { fs, registry, renderer, run, now, rendererReady: () => true },
      { root, outputPath: out(root, "final.mp4"), brand: BRAND },
    );

    expect(response.status).toBe(202);
    const jobId = (response.body as { id: string }).id;
    expect(await settled(registry, jobId)).toBe("done");
    const text = await readFile(out(root, "final.mp4.provenance.json"), "utf8");
    expect(text).not.toContain(".partial");
    expect((JSON.parse(text) as { outputPath?: string }).outputPath).toBe(out(root, "final.mp4"));
  });

  it("replaces a leftover provenance file with no media beside it, without a token", async () => {
    const { fs, root, registry, renderer, run } = await setup({ media: true });
    const destination = out(root, "final.mp4");
    const sidecar = `${destination}.provenance.json`;
    await fs.mkdir(path.dirname(destination));
    await writeFile(sidecar, OLD_PROVENANCE);

    const response = await startExport(
      { fs, registry, renderer, run, now, rendererReady: () => true },
      { root, outputPath: destination, brand: BRAND },
    );

    expect(response.status, JSON.stringify(response.body)).toBe(202);
    const jobId = (response.body as { id: string }).id;
    expect(await settled(registry, jobId)).toBe("done");
    expect(await readFile(sidecar, "utf8")).not.toBe(OLD_PROVENANCE);
    expect(await readFile(destination, "utf8")).toBe("assembled");
  });

  it("covers the media and its provenance file with one token", async () => {
    const { fs, root, registry, renderer, run } = await setup({ media: true });
    const destination = out(root, "final.mp4");
    const sidecar = `${destination}.provenance.json`;
    await fs.mkdir(path.dirname(destination));
    await writeFile(destination, "old-media");
    await writeFile(sidecar, OLD_PROVENANCE);
    const deps = { fs, registry, renderer, run, now, rendererReady: () => true };
    const body = { root, outputPath: destination, brand: BRAND };

    const first = await startExport(deps, body);
    expect(first.status).toBe(409);
    const token = (first.body as { token?: string }).token;
    expect(typeof token).toBe("string");

    const second = await startExport(deps, { ...body, replaceToken: token });
    expect(second.status, JSON.stringify(second.body)).toBe(202);
    const jobId = (second.body as { id: string }).id;
    expect(await settled(registry, jobId)).toBe("done");
    expect(await readFile(destination, "utf8")).toBe("assembled");
    expect(await readFile(sidecar, "utf8")).not.toBe(OLD_PROVENANCE);
  });

  it("fails the second of two real jobs for one new path at its check and keeps the first file", async () => {
    const { fs, root, registry, renderer } = await setup({ media: true });
    const destination = out(root, "final.mp4");
    const gates: (() => void)[] = [];
    const waits = [
      new Promise<void>((resolve) => gates.push(resolve)),
      new Promise<void>((resolve) => gates.push(resolve)),
    ];
    let concat = 0;
    const run = vi.fn(async (_file: string, args: readonly string[]) => {
      const format = args.indexOf("-f");
      if (format === -1 || args[format + 1] !== "concat") return;
      const current = concat;
      concat += 1;
      await waits[current];
      await fs.writeFileDurable(args[args.length - 1]!, current === 0 ? "first-bytes" : "second-bytes");
    });
    const deps = { fs, registry, renderer, run, now, rendererReady: () => true };
    const body = { root, outputPath: destination, brand: BRAND };

    const first = await startExport(deps, body);
    const second = await startExport(deps, body);
    expect(first.status).toBe(202);
    expect(second.status).toBe(202);
    const firstId = (first.body as { id: string }).id;
    const secondId = (second.body as { id: string }).id;

    gates[0]!();
    await vi.waitFor(() => expect(registry.get(firstId)?.status).toBe("done"), { timeout: 10_000 });
    gates[1]!();
    await vi.waitFor(() => expect(registry.get(secondId)?.status).toBe("failed"), {
      timeout: 10_000,
    });

    expect(String(registry.get(secondId)?.error)).toMatch(/destination changed/i);
    expect(await readFile(destination, "utf8")).toBe("first-bytes");
  });
});

});

describe("storyboard export atomic publication", () => {
  const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  async function waitForJob(registry: JobRegistry, jobId: string) {
    for (let attempt = 0; attempt < 200; attempt += 1) {
      const status = registry.get(jobId)?.status;
      if (status === "done" || status === "failed") {
        return;
      }
      await delay(10);
    }
  }

  async function externalProject(directory: string) {
    const source = path.join(directory, "take.mp4");
    await writeFile(source, "source");
    const { fs, root, project } = seeded();
    const hash = createHash("sha256").update(source).digest("hex");
    const info = statSync(source);
    const db = project.open();
    try {
      db.addSource({
        contentHash: hash,
        path: source,
        mode: "external",
        sizeBytes: info.size,
        mtimeMs: Math.round(info.mtimeMs),
        durationSeconds: 10,
        hasVideo: true,
        hasAudio: true,
      });
    } finally {
      db.close();
    }
    await saveStoryboard(root, STORYBOARD);
    const registry = await jobRegistry();
    const renderer: SlideRenderer = { render: vi.fn(async () => MANIFEST) };
    return { fs, root, registry, renderer, source };
  }

  it("rejects a destination equal to the source before creating a job", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "sb-alias-"));
    try {
      const { fs, root, registry, renderer, source } = await externalProject(directory);
      const run = vi.fn(async () => undefined);
      const create = vi.spyOn(registry, "create");

      const response = await startExport(
        { fs, registry, renderer, run, now, rendererReady: () => true },
        { root, outputPath: source, brand: BRAND },
      );

      expect(response.status).toBe(400);
      expect((response.body as { error: string }).error).toBe(
        "outputPath must not be the source video",
      );
      expect(create).not.toHaveBeenCalled();
      expect(run).not.toHaveBeenCalled();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("rejects a destination symlink to the source before creating a job", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "sb-alias-"));
    try {
      const { fs, root, registry, renderer, source } = await externalProject(directory);
      const alias = path.join(directory, "alias.mp4");
      await symlink(source, alias);
      const run = vi.fn(async () => undefined);
      const create = vi.spyOn(registry, "create");

      const response = await startExport(
        { fs, registry, renderer, run, now, rendererReady: () => true },
        { root, outputPath: alias, brand: BRAND },
      );

      expect(response.status).toBe(400);
      expect((response.body as { error: string }).error).toBe(
        "outputPath must not be the source video",
      );
      expect(create).not.toHaveBeenCalled();
      expect(run).not.toHaveBeenCalled();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("rejects a destination hardlink to the source before creating a job", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "sb-alias-"));
    try {
      const { fs, root, registry, renderer, source } = await externalProject(directory);
      const alias = path.join(directory, "hard.mp4");
      await link(source, alias);
      const run = vi.fn(async () => undefined);
      const create = vi.spyOn(registry, "create");

      const response = await startExport(
        { fs, registry, renderer, run, now, rendererReady: () => true },
        { root, outputPath: alias, brand: BRAND },
      );

      expect(response.status).toBe(400);
      expect((response.body as { error: string }).error).toBe(
        "outputPath must not be the source video",
      );
      expect(create).not.toHaveBeenCalled();
      expect(run).not.toHaveBeenCalled();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("leaves a pre-existing destination byte-identical and no partial when the concat fails", async () => {
    const { fs, root } = seeded();
    await saveStoryboard(root, STORYBOARD);
    const destination = out(root, "final.mp4");
    fs.files.set(destination, "old-bytes");
    await writeFile(destination, "old-bytes");

    const registry = await jobRegistry();
    const renderer: SlideRenderer = { render: vi.fn(async () => MANIFEST) };
    const run = vi.fn(async (_file: string, args: readonly string[]) => {
      if (args[args.indexOf("-f") + 1] === "concat") {
        const out = args[args.length - 1];
        if (out !== undefined) {
          await fs.writeFileDurable(out, "corrupt-bytes");
        }
        throw new Error("concat failed");
      }
    });
    const deps = { fs, registry, renderer, run, now, rendererReady: () => true };

    // The consent of S8a: the destination exists, so the first request names its token.
    const refused = await startExport(deps, { root, outputPath: destination, brand: BRAND });
    expect(refused.status).toBe(409);
    const token = (refused.body as { token?: string }).token;
    expect(typeof token).toBe("string");
    const response = await startExport(deps, {
      root,
      outputPath: destination,
      brand: BRAND,
      replaceToken: token,
    });

    expect(response.status).toBe(202);
    const jobId = (response.body as { id: string }).id;
    await waitForJob(registry, jobId);

    expect(registry.get(jobId)?.status).toBe("failed");
    expect(fs.files.get(destination)).toBe("old-bytes");
    const partialKeys = [...fs.files.keys()].filter((key) => key.includes(".partial"));
    expect(partialKeys).toEqual([]);
  });

  it("renames the video over the destination before it renames the provenance file", async () => {
    const { fs, root } = seeded();
    await saveStoryboard(root, STORYBOARD);

    const registry = await jobRegistry();
    const renderer: SlideRenderer = { render: vi.fn(async () => MANIFEST) };
    const run = vi.fn(concatWritingRun(fs));

    const renamed: string[] = [];
    const originalRename = fs.rename.bind(fs);
    vi.spyOn(fs, "rename").mockImplementation(async (from: string, to: string) => {
      renamed.push(to);
      return originalRename(from, to);
    });

    const response = await startExport(
      { fs, registry, renderer, run, now, rendererReady: () => true },
      { root, outputPath: out(root, "final.mp4"), brand: BRAND },
    );

    expect(response.status).toBe(202);
    const jobId = (response.body as { id: string }).id;
    await waitForJob(registry, jobId);

    expect(registry.get(jobId)?.status).toBe("done");
    expect(fs.files.get(out(root, "final.mp4"))).toBe("assembled");
    expect(fs.files.has(out(root, "final.mp4.provenance.json"))).toBe(true);
    expect(renamed.indexOf(out(root, "final.mp4"))).toBeGreaterThan(-1);
    expect(renamed.indexOf(out(root, "final.mp4.provenance.json"))).toBeGreaterThan(
      renamed.indexOf(out(root, "final.mp4")),
    );
  });
});

describe("sliceAudioItems", () => {
  it("passes source items through for the slice audio", () => {
    expect(
      sliceAudioItems([
        { kind: "video", startSeconds: 0, endSeconds: 1 },
        { kind: "silence", durationSeconds: 0.5 },
      ]),
    ).toEqual([
      { kind: "video", startSeconds: 0, endSeconds: 1 },
      { kind: "silence", durationSeconds: 0.5 },
    ]);
  });

  it("refuses a generated run, which needs its own matched-audio step", () => {
    expect(() =>
      sliceAudioItems([
        {
          kind: "generated",
          itemId: "g",
          assetId: "asset-sha",
          inSeconds: 0,
          durationSeconds: 1,
          cover: { kind: "text-card", text: "fixed" },
          visualOffsetSeconds: 0,
        },
      ]),
    ).toThrow(/its own step/);
  });
});
