import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { nodeFileSystem } from "./atomic";
import {
  PROJECT_SCHEMA_VERSION,
  ProjectError,
  computeMediaRevision,
  createProject,
  mediaRevisionMismatch,
  openProject,
  parseProjectDocument,
  replaceProjectMedia,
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
  it("creates a project.db and no project.json", async () => {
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
    const db = ProjectDb.open(root);
    try {
      expect(db.project()).toMatchObject({ id: "p-1", name: "Demo" });
    } finally {
      db.close();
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

describe("media revisions", () => {
  it("parses and preserves a media revision on a copy", () => {
    const raw = JSON.stringify({
      ...validDocument(),
      media: { assetPath: "assets/take.mp4", mediaRevision: "rev-1" },
    });

    expect(parseProjectDocument(raw).media).toEqual({
      assetPath: "assets/take.mp4",
      mediaRevision: "rev-1",
    });
  });

  it("parses and preserves a media revision on a reference", () => {
    const raw = JSON.stringify({
      ...validDocument(),
      media: { externalPath: "/media/take.mp4", mediaRevision: "rev-1" },
    });

    expect(parseProjectDocument(raw).media).toEqual({
      externalPath: "/media/take.mp4",
      mediaRevision: "rev-1",
    });
  });

  it("round-trips a revision through serialize and parse", () => {
    const document = parseProjectDocument(
      JSON.stringify({
        ...validDocument(),
        media: { assetPath: "assets/take.mp4", mediaRevision: "rev-1" },
      }),
    );

    expect(parseProjectDocument(serializeProjectDocument(document))).toEqual(document);
  });

  it("rejects a non-string media revision", () => {
    expect(
      errorCode(() =>
        parseProjectDocument(
          JSON.stringify({
            ...validDocument(),
            media: { assetPath: "assets/take.mp4", mediaRevision: 7 },
          }),
        ),
      ),
    ).toBe("invalid-document");
  });
});

describe("computeMediaRevision", () => {
  it("hashes path, size and mtime into a short revision", async () => {
    const revision = await computeMediaRevision({
      mediaPath: "/media/a.mp4",
      stat: async () => ({ size: 100, mtimeMs: 2000 }),
    });

    expect(typeof revision).toBe("string");
    expect(revision).toHaveLength(16);
  });

  it("changes when the path changes", async () => {
    const stat = async () => ({ size: 100, mtimeMs: 2000 });
    const left = await computeMediaRevision({ mediaPath: "/media/a.mp4", stat });
    const right = await computeMediaRevision({ mediaPath: "/media/b.mp4", stat });

    expect(left).not.toBe(right);
  });

  it("changes when size or mtime changes", async () => {
    const left = await computeMediaRevision({
      mediaPath: "/media/a.mp4",
      stat: async () => ({ size: 100, mtimeMs: 2000 }),
    });
    const right = await computeMediaRevision({
      mediaPath: "/media/a.mp4",
      stat: async () => ({ size: 101, mtimeMs: 2000 }),
    });

    expect(left).not.toBe(right);
  });
});

describe("mediaRevisionMismatch", () => {
  it("is false when either revision is missing", () => {
    expect(mediaRevisionMismatch(undefined, "rev-1")).toBe(false);
    expect(mediaRevisionMismatch("rev-1", undefined)).toBe(false);
    expect(mediaRevisionMismatch(undefined, undefined)).toBe(false);
  });

  it("is false when both revisions match", () => {
    expect(mediaRevisionMismatch("rev-1", "rev-1")).toBe(false);
  });

  it("is true when both revisions exist and differ", () => {
    expect(mediaRevisionMismatch("rev-1", "rev-2")).toBe(true);
  });
});

describe("replaceProjectMedia", () => {
  it("sets an asset reference with a fresh revision", async () => {
    const project = parseProjectDocument(JSON.stringify(validDocument()));
    const source = {
      mediaPath: "/projects/p/assets/b.mp4",
      stat: async () => ({ size: 100, mtimeMs: 2000 }),
    };

    const updated = await replaceProjectMedia(project, { assetPath: "assets/b.mp4" }, source);

    expect(updated.media).toEqual({
      assetPath: "assets/b.mp4",
      mediaRevision: await computeMediaRevision(source),
    });
    expect(updated.id).toBe("p-1");
    expect(updated.name).toBe("Demo");
  });

  it("sets an external reference with a fresh revision", async () => {
    const project = parseProjectDocument(JSON.stringify(validDocument()));
    const source = {
      mediaPath: "/media/b.mp4",
      stat: async () => ({ size: 7, mtimeMs: 9 }),
    };

    const updated = await replaceProjectMedia(project, { externalPath: "/media/b.mp4" }, source);

    expect(updated.media).toEqual({
      externalPath: "/media/b.mp4",
      mediaRevision: await computeMediaRevision(source),
    });
  });

  it("replaces an existing revision", async () => {
    const project = parseProjectDocument(
      JSON.stringify({
        ...validDocument(),
        media: { assetPath: "assets/a.mp4", mediaRevision: "rev-old" },
      }),
    );
    const source = {
      mediaPath: "/projects/p/assets/b.mp4",
      stat: async () => ({ size: 1, mtimeMs: 1 }),
    };

    const updated = await replaceProjectMedia(project, { assetPath: "assets/b.mp4" }, source);

    expect(updated.media?.mediaRevision).toBe(await computeMediaRevision(source));
  });
});
