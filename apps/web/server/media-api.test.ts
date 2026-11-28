import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { nodeFileSystem, openProject } from "@verbal/core";
import { importMedia as realImportMedia, type MediaInfo } from "@verbal/media";
import { createMediaApi } from "./media-api";
import { registerProjectMedia } from "./project-sources";
import { makeTestProject, type TestProject } from "./test-project";

const SCRATCH = process.env.TMPDIR ?? os.tmpdir();
const parents: string[] = [];
const projects: TestProject[] = [];

const INFO: MediaInfo = {
  durationSeconds: 3,
  formatName: "mp4",
  sizeBytes: 100,
  streams: [
    { index: 0, kind: "video", codec: "h264" },
    { index: 1, kind: "audio", codec: "aac" },
  ],
};

function makeApi() {
  return createMediaApi({ probe: async () => INFO });
}

function tempParent(): string {
  const parent = mkdtempSync(path.join(SCRATCH, "verbal-media-api-"));
  parents.push(parent);
  return parent;
}

function setupProject(): TestProject {
  const project = makeTestProject({ parent: tempParent() });
  projects.push(project);
  return project;
}

function writeMedia(directory: string, name: string, bytes: string): string {
  const file = path.join(directory, name);
  writeFileSync(file, bytes);
  return file;
}

afterEach(() => {
  for (const project of projects.splice(0)) project.cleanup();
  for (const parent of parents.splice(0)) rmSync(parent, { recursive: true, force: true });
});

describe("media API", () => {
  it("probes a media file", async () => {
    const api = makeApi();

    const response = await api.probe({ path: "/media/a.mp4" });

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ durationSeconds: 3 });
  });

  it("rejects a relative probe path", async () => {
    const api = makeApi();

    expect((await api.probe({ path: "media/a.mp4" })).status).toBe(400);
  });

  it("rejects a missing path", async () => {
    const api = makeApi();

    expect((await api.probe({})).status).toBe(400);
  });

  it("imports media as a source and returns the project document", async () => {
    const project = setupProject();
    const source = writeMedia(tempParent(), "clip.mp4", "clip bytes");
    const api = makeApi();

    const response = await api.import({
      projectRoot: project.root,
      sourcePath: source,
      mode: "copy",
    });

    expect(response.status).toBe(200);

    const opened = await openProject(nodeFileSystem, project.root);
    expect(opened.media?.assetPath).toMatch(/^assets\/sources\/[0-9a-f]{64}\.mp4$/);
    expect((response.body as { project: unknown }).project).toEqual(opened);

    const db = project.open();
    try {
      const active = db.activeSource();
      expect(active?.durationSeconds).toBe(3);
      expect(active?.hasVideo).toBe(true);
      expect(active?.hasAudio).toBe(true);
      expect(db.view().items).toHaveLength(1);
    } finally {
      db.close();
    }
  });

  it("reuses the source when the same bytes are imported twice", async () => {
    const project = setupProject();
    const source = writeMedia(tempParent(), "clip.mp4", "the same bytes");
    const api = makeApi();

    await api.import({ projectRoot: project.root, sourcePath: source, mode: "copy" });
    const first = project.open();
    const firstId = first.activeSource()?.id;
    const firstSequence = first.view().sequenceId;
    first.close();

    await api.import({ projectRoot: project.root, sourcePath: source, mode: "copy" });

    expect(readdirSync(path.join(project.root, "assets", "sources"))).toHaveLength(1);

    const db = project.open();
    try {
      expect(db.activeSource()?.id).toBe(firstId);
      expect(db.view().sequenceId).toBe(firstSequence);
    } finally {
      db.close();
    }
  });

  it("links a referenced file in place", async () => {
    const project = setupProject();
    const external = writeMedia(tempParent(), "linked.mp4", "linked bytes");
    const api = makeApi();

    const response = await api.import({
      projectRoot: project.root,
      sourcePath: external,
      mode: "reference",
    });

    expect(response.status).toBe(200);
    const opened = await openProject(nodeFileSystem, project.root);
    expect(opened.media).toEqual({ externalPath: path.resolve(external) });
    expect(readdirSync(path.join(project.root, "assets", "sources"))).toEqual([]);
  });

  it("imports two different files with the same name as two sources", async () => {
    const project = setupProject();
    const dirA = tempParent();
    const dirB = tempParent();
    const first = writeMedia(dirA, "clip.mp4", "first recording");
    const second = writeMedia(dirB, "clip.mp4", "second recording");
    const api = makeApi();

    const firstResponse = await api.import({
      projectRoot: project.root,
      sourcePath: first,
      mode: "copy",
    });
    const secondResponse = await api.import({
      projectRoot: project.root,
      sourcePath: second,
      mode: "copy",
    });

    expect(firstResponse.status).toBe(200);
    expect(secondResponse.status).toBe(200);
    const body = secondResponse.body as { import: { hash?: string } };
    expect(body.import.hash).toBe(
      createHash("sha256").update("second recording").digest("hex"),
    );

    // One content-addressed file per source, and no assets/<name> step.
    expect(readdirSync(path.join(project.root, "assets"))).toEqual(["sources"]);
    expect(readdirSync(path.join(project.root, "assets", "sources"))).toHaveLength(2);

    const db = project.open();
    try {
      expect(db.activeSource()?.contentHash).toBe(
        createHash("sha256").update("second recording").digest("hex"),
      );
    } finally {
      db.close();
    }
  });

  it("runs no copy step for bytes the store already holds", async () => {
    const project = setupProject();
    const source = writeMedia(tempParent(), "linked.mp4", "linked bytes");
    const linked = await registerProjectMedia(project.root, source, {
      mode: "external",
      probe: async () => ({ durationSeconds: 3, hasVideo: true, hasAudio: true }),
    });

    let copySteps = 0;
    const api = createMediaApi({
      probe: async () => INFO,
      importMedia: async (fs, request) => {
        copySteps += 1;
        return realImportMedia(fs, request);
      },
    });

    const response = await api.import({
      projectRoot: project.root,
      sourcePath: source,
      mode: "copy",
    });

    expect(response.status).toBe(200);
    expect(copySteps).toBe(0);
    expect(readdirSync(path.join(project.root, "assets"))).toEqual(["sources"]);
    expect(readdirSync(path.join(project.root, "assets", "sources"))).toEqual([]);

    const body = response.body as { import: { hash?: string } };
    expect(body.import.hash).toBe(createHash("sha256").update("linked bytes").digest("hex"));

    const db = project.open();
    try {
      expect(db.activeSource()?.id).toBe(linked.source.id);
      expect(db.activeSource()?.mode).toBe("external");
    } finally {
      db.close();
    }
  });

  it("replaces a truncated file at the hash name with the full original", async () => {
    const project = setupProject();
    const bytes = "The quick brown fox jumps over the lazy dog 0123456789abc";
    const source = writeMedia(tempParent(), "clip.mp4", bytes);
    const hash = createHash("sha256").update(bytes).digest("hex");
    const stored = path.join(project.root, "assets", "sources", `${hash}.mp4`);
    mkdirSync(path.dirname(stored), { recursive: true });
    writeFileSync(stored, bytes.slice(0, 8));
    const api = makeApi();

    const response = await api.import({
      projectRoot: project.root,
      sourcePath: source,
      mode: "copy",
    });

    expect(response.status).toBe(200);
    expect(statSync(stored).size).toBe(Buffer.byteLength(bytes));

    const db = project.open();
    try {
      expect(db.activeSource()?.sizeBytes).toBe(Buffer.byteLength(bytes));
    } finally {
      db.close();
    }
  });

  it("returns 404 when the project does not exist", async () => {
    const missing = tempParent();
    const source = writeMedia(tempParent(), "clip.mp4", "clip bytes");
    const api = makeApi();

    const response = await api.import({
      projectRoot: missing,
      sourcePath: source,
      mode: "copy",
    });

    expect(response.status).toBe(404);
    expect(readdirSync(missing)).toEqual([]);
  });
});
