import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { nodeFileSystem } from "./atomic";
import {
  PROJECT_SCHEMA_VERSION,
  ProjectError,
  createProject,
  openProject,
  parseProjectDocument,
  saveProject,
  serializeProjectDocument,
  type ProjectErrorCode,
} from "./project";
import { ProjectDb } from "./project-db";

const SCRATCH = process.env.TMPDIR ?? tmpdir();
const roots: string[] = [];

function tempRoot(): string {
  const root = mkdtempSync(path.join(SCRATCH, "verbal-project-"));
  roots.push(root);
  return root;
}

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function addCopySource(root: string, hash: string, durationSeconds = 10): void {
  const db = ProjectDb.open(root);
  try {
    db.addSource({
      contentHash: hash,
      path: `assets/sources/${hash}.mp4`,
      mode: "copy",
      sizeBytes: 1024,
      mtimeMs: 1_700_000_000_000,
      durationSeconds,
      hasVideo: true,
      hasAudio: true,
    });
  } finally {
    db.close();
  }
}

function writeOldProject(root: string, name: string): string {
  const raw = JSON.stringify({
    schemaVersion: 1,
    id: "old-1",
    name,
    createdAt: "2026-11-20T00:00:00.000Z",
  });
  writeFileSync(path.join(root, "project.json"), raw);
  return raw;
}

function validDocument(): Record<string, unknown> {
  return {
    schemaVersion: PROJECT_SCHEMA_VERSION,
    id: "p-1",
    name: "Demo",
    createdAt: "2026-11-20T00:00:00.000Z",
    media: { assetPath: "assets/take.mp4" },
  };
}

function errorCode(run: () => unknown): ProjectErrorCode | undefined {
  try {
    run();
  } catch (error) {
    return error instanceof ProjectError ? error.code : undefined;
  }
  return undefined;
}

describe("parseProjectDocument", () => {
  it("parses a valid document", () => {
    expect(parseProjectDocument(JSON.stringify(validDocument()))).toEqual(validDocument());
  });

  it("rejects invalid JSON", () => {
    expect(errorCode(() => parseProjectDocument("{not json"))).toBe("invalid-json");
  });

  it("rejects a document without a name", () => {
    const document = validDocument();
    delete document.name;

    expect(errorCode(() => parseProjectDocument(JSON.stringify(document)))).toBe(
      "invalid-document",
    );
  });

  it("rejects a non-numeric schema version", () => {
    expect(
      errorCode(() =>
        parseProjectDocument(JSON.stringify({ ...validDocument(), schemaVersion: "1" })),
      ),
    ).toBe("invalid-document");
  });

  it("rejects a newer schema version instead of guessing", () => {
    expect(
      errorCode(() =>
        parseProjectDocument(
          JSON.stringify({ ...validDocument(), schemaVersion: PROJECT_SCHEMA_VERSION + 1 }),
        ),
      ),
    ).toBe("unsupported-version");
  });

  it("rejects an absolute media path", () => {
    expect(
      errorCode(() =>
        parseProjectDocument(
          JSON.stringify({ ...validDocument(), media: { assetPath: "/etc/passwd" } }),
        ),
      ),
    ).toBe("invalid-path");
  });

  it("rejects a media path that escapes the project", () => {
    expect(
      errorCode(() =>
        parseProjectDocument(
          JSON.stringify({ ...validDocument(), media: { assetPath: "../take.mp4" } }),
        ),
      ),
    ).toBe("invalid-path");
  });
});

describe("serializeProjectDocument", () => {
  it("round-trips through parse", () => {
    const document = parseProjectDocument(JSON.stringify(validDocument()));

    expect(parseProjectDocument(serializeProjectDocument(document))).toEqual(document);
  });

  it("ends with a newline", () => {
    const document = parseProjectDocument(JSON.stringify(validDocument()));

    expect(serializeProjectDocument(document).endsWith("\n")).toBe(true);
  });
});

describe("createProject", () => {
  it("creates a project.db and no old-format files", async () => {
    const root = path.join(tempRoot(), "demo");

    const document = await createProject(nodeFileSystem, root, {
      name: "Demo",
      id: "p-1",
      now: () => new Date("2026-11-20T00:00:00.000Z"),
    });

    expect(document).toEqual({
      schemaVersion: PROJECT_SCHEMA_VERSION,
      id: "p-1",
      name: "Demo",
      createdAt: "2026-11-20T00:00:00.000Z",
    });
    expect(existsSync(path.join(root, "project.json"))).toBe(false);
    expect(existsSync(path.join(root, "transcript.json"))).toBe(false);
    expect(existsSync(path.join(root, "edit.json"))).toBe(false);
    const db = ProjectDb.open(root);
    try {
      expect(db.project()).toMatchObject({ id: "p-1", name: "Demo" });
    } finally {
      db.close();
    }
  });

  it("leaves no half-made database when create fails", async () => {
    const root = path.join(tempRoot(), "demo");

    await expect(
      createProject(nodeFileSystem, root, {
        name: "Demo",
        now: () => {
          throw new Error("clock exploded");
        },
      }),
    ).rejects.toThrow(/clock exploded/);

    expect(existsSync(path.join(root, "project.db"))).toBe(false);
  });

  it("re-creates over a database without tables (a crashed create)", async () => {
    const root = path.join(tempRoot(), "demo");
    mkdirSync(root, { recursive: true });
    const raw = new DatabaseSync(path.join(root, "project.db"));
    raw.exec("PRAGMA user_version = 0");
    raw.close();

    await expect(
      createProject(nodeFileSystem, root, { name: "Fresh", id: "p-2" }),
    ).resolves.toMatchObject({ name: "Fresh", id: "p-2" });

    const db = ProjectDb.open(root);
    try {
      expect(db.project()).toMatchObject({ id: "p-2", name: "Fresh" });
    } finally {
      db.close();
    }
  });

  it("refuses a folder whose project.db belongs to another program", async () => {
    const root = path.join(tempRoot(), "demo");
    mkdirSync(root, { recursive: true });
    const file = path.join(root, "project.db");
    const foreign = new DatabaseSync(file);
    foreign.exec("CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT)");
    foreign.prepare("INSERT INTO notes (body) VALUES (?)").run("my only copy of this text");
    foreign.close();
    const before = readFileSync(file);

    await expect(
      createProject(nodeFileSystem, root, { name: "Fresh" }),
    ).rejects.toMatchObject({ code: "already-exists" });

    expect(readFileSync(file).equals(before)).toBe(true);
    const check = new DatabaseSync(file);
    try {
      expect(check.prepare("SELECT body FROM notes").get()).toMatchObject({
        body: "my only copy of this text",
      });
    } finally {
      check.close();
    }
  });

  it("refuses a project.db that is not a database and keeps its bytes", async () => {
    const root = path.join(tempRoot(), "demo");
    mkdirSync(root, { recursive: true });
    const file = path.join(root, "project.db");
    writeFileSync(file, "not a database at all");
    const before = readFileSync(file);

    await expect(
      createProject(nodeFileSystem, root, { name: "Fresh" }),
    ).rejects.toMatchObject({ code: "already-exists" });

    expect(readFileSync(file).equals(before)).toBe(true);
  });

  it("opens a project.db that is not a database with a plain damaged error", async () => {
    const root = path.join(tempRoot(), "demo");
    mkdirSync(root, { recursive: true });
    writeFileSync(path.join(root, "project.db"), "not a database at all");

    await expect(openProject(nodeFileSystem, root)).rejects.toMatchObject({
      code: "invalid-document",
      message: "This project database is damaged and cannot be opened.",
    });
  });

  it("refuses a database made before the state_json column", async () => {
    const root = path.join(tempRoot(), "demo");
    await createProject(nodeFileSystem, root, { name: "Earlier build" });
    const raw = new DatabaseSync(path.join(root, "project.db"));
    raw.exec("ALTER TABLE operations DROP COLUMN state_json");
    raw.exec("PRAGMA user_version = 1");
    raw.close();

    try {
      ProjectDb.open(root);
      throw new Error("open must refuse a version-1 database");
    } catch (error) {
      expect(error).toBeInstanceOf(ProjectError);
      expect((error as ProjectError).code).toBe("invalid-document");
      expect((error as ProjectError).message).toBe(
        "This project database was made by a different build of Verbal and cannot be opened.",
      );
    }
  });

  it("refuses to overwrite an existing project", async () => {
    const root = path.join(tempRoot(), "demo");
    await createProject(nodeFileSystem, root, { name: "Demo" });

    await expect(createProject(nodeFileSystem, root, { name: "Other" })).rejects.toMatchObject({
      code: "already-exists",
    });
    await expect(openProject(nodeFileSystem, root)).resolves.toMatchObject({ name: "Demo" });
  });

  it("refuses a folder that holds an old project.json", async () => {
    const root = path.join(tempRoot(), "demo");
    await nodeFileSystem.mkdir(root);
    writeOldProject(root, "Old");

    await expect(createProject(nodeFileSystem, root, { name: "New" })).rejects.toMatchObject({
      code: "already-exists",
    });
  });

  it("rejects a blank name", async () => {
    const root = path.join(tempRoot(), "demo");

    await expect(createProject(nodeFileSystem, root, { name: "   " })).rejects.toMatchObject({
      code: "invalid-document",
    });
  });
});

describe("openProject", () => {
  it("reads a project that createProject wrote", async () => {
    const root = path.join(tempRoot(), "demo");
    const created = await createProject(nodeFileSystem, root, { name: "Demo", id: "p-1" });

    await expect(openProject(nodeFileSystem, root)).resolves.toEqual(created);
  });

  it("reports the copy source as media", async () => {
    const root = path.join(tempRoot(), "demo");
    await createProject(nodeFileSystem, root, { name: "Demo", id: "p-1" });
    addCopySource(root, "a".repeat(64));

    await expect(openProject(nodeFileSystem, root)).resolves.toMatchObject({
      media: { assetPath: `assets/sources/${"a".repeat(64)}.mp4` },
    });
  });

  it("reports an external source as media", async () => {
    const root = path.join(tempRoot(), "demo");
    await createProject(nodeFileSystem, root, { name: "Demo", id: "p-1" });
    const db = ProjectDb.open(root);
    try {
      db.addSource({
        contentHash: "b".repeat(64),
        path: "/media/take.mp4",
        mode: "external",
        sizeBytes: 512,
        mtimeMs: 5,
        durationSeconds: 8,
        hasVideo: true,
        hasAudio: false,
      });
    } finally {
      db.close();
    }

    await expect(openProject(nodeFileSystem, root)).resolves.toMatchObject({
      media: { externalPath: "/media/take.mp4" },
    });
  });

  it("omits media when the project has no source", async () => {
    const root = path.join(tempRoot(), "demo");
    await createProject(nodeFileSystem, root, { name: "Demo", id: "p-1" });

    const opened = await openProject(nodeFileSystem, root);
    expect(opened.media).toBeUndefined();
  });

  it("reports a missing project as not-found", async () => {
    const root = path.join(tempRoot(), "missing");

    await expect(openProject(nodeFileSystem, root)).rejects.toMatchObject({ code: "not-found" });
  });

  it("refuses an old project and changes no file", async () => {
    const root = path.join(tempRoot(), "demo");
    await nodeFileSystem.mkdir(root);
    const before = writeOldProject(root, "Old");
    const listingBefore = readdirSync(root).sort();

    const error = await openProject(nodeFileSystem, root).catch((cause: unknown) => cause);

    expect(error).toBeInstanceOf(ProjectError);
    expect(error instanceof ProjectError && error.code).toBe("old-project");
    expect(readdirSync(root).sort()).toEqual(listingBefore);
    expect(readFileSync(path.join(root, "project.json"), "utf8")).toBe(before);
  });
});

describe("saveProject", () => {
  it("renames the project when the name changed", async () => {
    const root = path.join(tempRoot(), "demo");
    const created = await createProject(nodeFileSystem, root, { name: "Demo", id: "p-1" });

    await saveProject(nodeFileSystem, root, { ...created, name: "Renamed" });

    await expect(openProject(nodeFileSystem, root)).resolves.toMatchObject({ name: "Renamed" });
  });

  it("keeps the project when nothing changed", async () => {
    const root = path.join(tempRoot(), "demo");
    const created = await createProject(nodeFileSystem, root, { name: "Demo", id: "p-1" });

    await saveProject(nodeFileSystem, root, created);

    await expect(openProject(nodeFileSystem, root)).resolves.toEqual(created);
  });

  it("refuses to change the media", async () => {
    const root = path.join(tempRoot(), "demo");
    const created = await createProject(nodeFileSystem, root, { name: "Demo", id: "p-1" });

    await expect(
      saveProject(nodeFileSystem, root, {
        ...created,
        media: { assetPath: "assets/other.mp4" },
      }),
    ).rejects.toMatchObject({
      code: "invalid-document",
      message: "saveProject cannot change the media. Register a new source instead.",
    });
  });

  it("compares the media before it renames", async () => {
    const root = path.join(tempRoot(), "demo");
    const created = await createProject(nodeFileSystem, root, { name: "Before", id: "p-1" });

    await expect(
      saveProject(nodeFileSystem, root, {
        ...created,
        name: "After",
        media: { externalPath: "/elsewhere.mp4" },
      }),
    ).rejects.toMatchObject({ code: "invalid-document" });

    await expect(openProject(nodeFileSystem, root)).resolves.toMatchObject({ name: "Before" });
  });

  it("reports a missing project as not-found", async () => {
    const root = path.join(tempRoot(), "missing");

    await expect(
      saveProject(nodeFileSystem, root, {
        schemaVersion: PROJECT_SCHEMA_VERSION,
        id: "p-1",
        name: "Demo",
        createdAt: "2026-11-20T00:00:00.000Z",
      }),
    ).rejects.toMatchObject({ code: "not-found" });
  });

  it("refuses an old project", async () => {
    const root = path.join(tempRoot(), "demo");
    await nodeFileSystem.mkdir(root);
    writeOldProject(root, "Old");

    await expect(
      saveProject(nodeFileSystem, root, {
        schemaVersion: PROJECT_SCHEMA_VERSION,
        id: "old-1",
        name: "Old",
        createdAt: "2026-11-20T00:00:00.000Z",
      }),
    ).rejects.toMatchObject({ code: "old-project" });
  });
});

describe("reference media", () => {
  it("accepts an absolute external path", () => {
    const document = parseProjectDocument(
      JSON.stringify({ ...validDocument(), media: { externalPath: "/media/take.mp4" } }),
    );

    expect(document.media).toEqual({ externalPath: "/media/take.mp4" });
  });

  it("rejects a relative external path", () => {
    expect(
      errorCode(() =>
        parseProjectDocument(
          JSON.stringify({ ...validDocument(), media: { externalPath: "media/take.mp4" } }),
        ),
      ),
    ).toBe("invalid-path");
  });

  it("rejects media that specifies both a copy and a reference", () => {
    expect(
      errorCode(() =>
        parseProjectDocument(
          JSON.stringify({
            ...validDocument(),
            media: { assetPath: "assets/take.mp4", externalPath: "/media/take.mp4" },
          }),
        ),
      ),
    ).toBe("invalid-document");
  });

  it("rejects media that specifies neither path", () => {
    expect(
      errorCode(() => parseProjectDocument(JSON.stringify({ ...validDocument(), media: {} }))),
    ).toBe("invalid-document");
  });
});
