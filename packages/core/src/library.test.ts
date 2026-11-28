import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createFakeFileSystem } from "../../../apps/web/server/test-support";
import type { SourceWord } from "@verbal/sequence";
import { scanLibrary } from "./library";
import { PROJECT_DB_FILE, ProjectDb } from "./project-db";

const SCRATCH = process.env.TMPDIR ?? tmpdir();
const roots: string[] = [];

function tempFolder(): string {
  const folder = mkdtempSync(path.join(SCRATCH, "verbal-library-"));
  roots.push(folder);
  return folder;
}

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

const WORDS: SourceWord[] = [
  { id: "w0", text: "one", start: 0, end: 0.3 },
  { id: "w1", text: "two", start: 0.4, end: 0.7 },
  { id: "w2", text: "three", start: 0.8, end: 1.1 },
];

function createDbProject(
  folder: string,
  entry: string,
  options: { name: string; createdAt: string; words?: SourceWord[] },
): string {
  const root = path.join(folder, entry);
  const db = ProjectDb.create(root, {
    name: options.name,
    now: () => new Date(options.createdAt),
  });
  try {
    if (options.words !== undefined) {
      const hash = "a".repeat(64);
      const added = db.addSource({
        contentHash: hash,
        path: `assets/sources/${hash}.mp4`,
        mode: "copy",
        sizeBytes: 1024,
        mtimeMs: 1_700_000_000_000,
        durationSeconds: 10,
        hasVideo: true,
        hasAudio: true,
      });
      db.addTranscriptVersion(added.source.id, {
        engine: "test",
        language: "en",
        words: options.words,
      });
    }
  } finally {
    db.close();
  }
  return root;
}

describe("scanLibrary", () => {
  it("summarises each project in the folder", async () => {
    const folder = tempFolder();
    createDbProject(folder, "alpha", { name: "Alpha", createdAt: "2026-11-20T00:00:00.000Z" });
    createDbProject(folder, "beta", {
      name: "Beta",
      createdAt: "2026-11-21T00:00:00.000Z",
      words: WORDS,
    });

    const summaries = await scanLibrary(folder, {
      fs: createFakeFileSystem(),
      listDirectory: async () => ["alpha", "beta"],
    });

    const beta = summaries.find((summary) => summary.name === "Beta");
    expect(beta).toMatchObject({
      root: path.join(folder, "beta"),
      hasMedia: true,
      transcriptWords: 3,
      removedWords: 0,
      durationSeconds: 10,
    });

    const alpha = summaries.find((summary) => summary.name === "Alpha");
    expect(alpha).toMatchObject({
      hasMedia: false,
      transcriptWords: 0,
      removedWords: 0,
      durationSeconds: 0,
    });
  });

  it("counts kept and removed words from the transcript view", async () => {
    const folder = tempFolder();
    const root = createDbProject(folder, "beta", {
      name: "Beta",
      createdAt: "2026-11-21T00:00:00.000Z",
      words: WORDS,
    });
    const db = ProjectDb.open(root);
    try {
      const view = db.view();
      const item = view.items[0];
      expect(item?.kind).toBe("clip");
      if (item?.kind !== "clip" || view.sequenceId === null) {
        throw new Error("the fixture sequence has no clip");
      }
      const outcome = db.applyOperation(
        {
          opId: "11111111-1111-4111-8111-111111111111",
          sequenceId: view.sequenceId,
          expectedRevision: view.revision,
          op: {
            kind: "cut",
            targets: [{ itemId: item.id, inSeconds: 0, outSeconds: 10 }],
          },
        },
        "cut all",
      );
      expect(outcome.status).toBe(200);
    } finally {
      db.close();
    }

    const summaries = await scanLibrary(folder, {
      fs: createFakeFileSystem(),
      listDirectory: async () => ["beta"],
    });

    expect(summaries).toHaveLength(1);
    expect(summaries[0]).toMatchObject({ transcriptWords: 0, removedWords: 3 });
  });

  it("lists an old project with its old-version flag", async () => {
    const folder = tempFolder();
    mkdirSync(path.join(folder, "old"), { recursive: true });
    writeFileSync(
      path.join(folder, "old", "project.json"),
      JSON.stringify({
        schemaVersion: 1,
        id: "old-1",
        name: "Old",
        createdAt: "2026-11-19T00:00:00.000Z",
      }),
    );

    const summaries = await scanLibrary(folder, {
      fs: createFakeFileSystem(),
      listDirectory: async () => ["old"],
    });

    expect(summaries).toHaveLength(1);
    expect(summaries[0]).toMatchObject({
      name: "Old",
      oldVersion: true,
      hasMedia: false,
      transcriptWords: 0,
      removedWords: 0,
      durationSeconds: 0,
    });
  });

  it("falls back to the folder name when the old document is unreadable", async () => {
    const folder = tempFolder();
    mkdirSync(path.join(folder, "old"), { recursive: true });
    writeFileSync(path.join(folder, "old", "project.json"), "{ not json");

    const summaries = await scanLibrary(folder, {
      fs: createFakeFileSystem(),
      listDirectory: async () => ["old"],
    });

    expect(summaries).toHaveLength(1);
    expect(summaries[0]).toMatchObject({ name: "old", oldVersion: true });
  });

  it("skips a folder that is not a project", async () => {
    const folder = tempFolder();
    createDbProject(folder, "alpha", { name: "Alpha", createdAt: "2026-11-20T00:00:00.000Z" });
    mkdirSync(path.join(folder, "not-a-project"), { recursive: true });

    const summaries = await scanLibrary(folder, {
      fs: createFakeFileSystem(),
      listDirectory: async () => ["alpha", "not-a-project"],
    });

    expect(summaries.map((summary) => summary.name)).toEqual(["Alpha"]);
  });

  it("lists the newest project first, then by name", async () => {
    const folder = tempFolder();
    createDbProject(folder, "old", { name: "Old", createdAt: "2026-01-01T00:00:00.000Z" });
    createDbProject(folder, "new", { name: "New", createdAt: "2026-11-01T00:00:00.000Z" });
    createDbProject(folder, "zed", { name: "Zed", createdAt: "2026-11-01T00:00:00.000Z" });

    const summaries = await scanLibrary(folder, {
      fs: createFakeFileSystem(),
      listDirectory: async () => ["old", "zed", "new"],
    });

    expect(summaries.map((summary) => summary.name)).toEqual(["New", "Zed", "Old"]);
  });

  it("lists a damaged database instead of failing", async () => {
    const folder = tempFolder();
    createDbProject(folder, "good", { name: "Good", createdAt: "2026-11-20T00:00:00.000Z" });
    mkdirSync(path.join(folder, "bad"), { recursive: true });
    writeFileSync(path.join(folder, "bad", PROJECT_DB_FILE), "not a database");

    const summaries = await scanLibrary(folder, {
      fs: createFakeFileSystem(),
      listDirectory: async () => ["good", "bad"],
    });

    expect(summaries.find((summary) => summary.name === "Good")).toBeDefined();
    const bad = summaries.find((summary) => summary.damaged === true);
    expect(bad).toMatchObject({
      root: path.join(folder, "bad"),
      name: "bad",
      damaged: true,
      hasMedia: false,
      transcriptWords: 0,
      durationSeconds: 0,
    });
    expect(typeof bad?.error).toBe("string");
    expect(bad?.error).not.toBe("");
  });
});
