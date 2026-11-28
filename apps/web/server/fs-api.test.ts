import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ProjectDb } from "@verbal/core/project-db";
import type { SourceWord } from "@verbal/sequence";
import { createFsApi } from "./fs-api";

describe("fs listing", () => {
  let root = "";

  const WORDS: SourceWord[] = [
    { id: "w0", text: "hello", start: 0, end: 1.2 },
    { id: "w1", text: "world", start: 1.2, end: 2.4 },
  ];

  beforeAll(async () => {
    root = await mkdtemp(path.join(process.env.TMPDIR ?? tmpdir(), "verbal-fs-"));
    await mkdir(path.join(root, "zeta"), { recursive: true });
    await mkdir(path.join(root, "alpha"), { recursive: true });

    const db = ProjectDb.create(path.join(root, "take-one"), {
      name: "Take one",
      now: () => new Date("2026-11-21T00:00:00.000Z"),
    });
    try {
      const hash = "c".repeat(64);
      const added = db.addSource({
        contentHash: hash,
        path: `assets/sources/${hash}.mp4`,
        mode: "copy",
        sizeBytes: 1024,
        mtimeMs: 1_700_000_000_000,
        durationSeconds: 2.4,
        hasVideo: true,
        hasAudio: true,
      });
      db.addTranscriptVersion(added.source.id, { engine: "test", language: "en", words: WORDS });
    } finally {
      db.close();
    }

    await mkdir(path.join(root, "old-one"), { recursive: true });
    await writeFile(
      path.join(root, "old-one", "project.json"),
      JSON.stringify({
        schemaVersion: 1,
        id: "old-1",
        name: "Old one",
        createdAt: "2026-11-20T00:00:00.000Z",
      }),
    );
    await writeFile(path.join(root, "clip.mp4"), "x");
    await writeFile(path.join(root, "notes.txt"), "x");
    await writeFile(path.join(root, ".hidden.mp4"), "x");
  });

  afterAll(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("lists subdirectories as paths the UI can enter", async () => {
    const listing = await createFsApi().listing(root);

    expect(listing.path).toBe(path.resolve(root));
    expect(listing.entries.map((entry) => entry.name).sort()).toEqual([
      "alpha",
      "old-one",
      "take-one",
      "zeta",
    ]);
    expect(listing.entries.every((entry) => entry.path.startsWith(root))).toBe(true);
  });

  it("flags directories that hold a project and sorts them first", async () => {
    const listing = await createFsApi().listing(root);

    expect(listing.entries.slice(0, 2).map((entry) => entry.name)).toEqual([
      "old-one",
      "take-one",
    ]);
    expect(listing.entries.slice(0, 2).every((entry) => entry.isProject)).toBe(true);
    expect(listing.entries.slice(2).every((entry) => entry.isProject === false)).toBe(true);
  });

  it("lists media files only when asked, with folders first", async () => {
    const api = createFsApi();

    const foldersOnly = await api.listing(root);
    expect(foldersOnly.entries.some((entry) => entry.kind === "file")).toBe(false);

    const withFiles = await api.listing(root, { includeFiles: true });
    const names = withFiles.entries.map((entry) => entry.name);
    expect(names).toContain("clip.mp4");
    expect(names).not.toContain("notes.txt");
    expect(names).not.toContain(".hidden.mp4");

    const firstFile = withFiles.entries.findIndex((entry) => entry.kind === "file");
    const lastFolder = withFiles.entries.reduce(
      (latest, entry, index) => (entry.kind === "directory" ? index : latest),
      -1,
    );
    expect(firstFile).toBeGreaterThan(lastFolder);
    expect(withFiles.entries[firstFile]).toMatchObject({
      isMedia: true,
      isProject: false,
      kind: "file",
    });
  });

  it("summarises words and duration from the project database", async () => {
    const listing = await createFsApi().listing(root);
    const project = listing.entries.find((entry) => entry.name === "take-one");

    expect(project?.summary).toMatchObject({
      name: "Take one",
      transcriptWords: 2,
      durationSeconds: 2.4,
      hasMedia: true,
    });
  });

  it("marks a folder with only project.json as an old version", async () => {
    const listing = await createFsApi().listing(root);
    const project = listing.entries.find((entry) => entry.name === "old-one");

    expect(project?.isProject).toBe(true);
    expect(project?.summary).toMatchObject({
      name: "Old one",
      oldVersion: true,
      transcriptWords: 0,
      durationSeconds: 0,
      hasMedia: false,
    });
  });

  it("lists a damaged database instead of failing", async () => {
    const parent = await mkdtemp(path.join(tmpdir(), "verbal-fs-damaged-"));
    try {
      await mkdir(path.join(parent, "bad"), { recursive: true });
      await writeFile(path.join(parent, "bad", "project.db"), "not a database");
      const db = ProjectDb.create(path.join(parent, "fine"), { name: "Fine" });
      db.close();

      const listing = await createFsApi().listing(parent);

      const damaged = listing.entries.find((entry) => entry.name === "bad");
      expect(damaged?.isProject).toBe(true);
      expect(damaged?.summary).toMatchObject({
        name: "bad",
        damaged: true,
        hasMedia: false,
        transcriptWords: 0,
        durationSeconds: 0,
      });
      expect(typeof damaged?.summary?.error).toBe("string");
      expect(damaged?.summary?.error).not.toBe("");

      expect(listing.entries.find((entry) => entry.name === "fine")?.summary).toMatchObject({
        name: "Fine",
      });
      expect(listing.entries.find((entry) => entry.name === "fine")?.summary?.damaged).toBeUndefined();
    } finally {
      await rm(parent, { recursive: true, force: true });
    }
  });

  it("offers the parent folder, but not above the filesystem root", async () => {
    expect((await createFsApi().listing(root)).parent).toBe(path.dirname(path.resolve(root)));
    expect((await createFsApi().listing(path.parse(root).root)).parent).toBeNull();
  });

  it("defaults to the home folder", async () => {
    const api = createFsApi({ home: () => root, list: async () => [] });

    expect((await api.listing(undefined)).path).toBe(path.resolve(root));
  });

  it("rejects a relative path and reports a missing folder", async () => {
    const api = createFsApi();

    await expect(api.listing("relative/path")).rejects.toThrow(/absolute/i);
    await expect(api.listing(path.join(root, "nope"))).rejects.toThrow(/no folder/i);
  });
});
