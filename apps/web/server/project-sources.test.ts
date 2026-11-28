import { createHash } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { registerProjectMedia, type MediaProbe } from "./project-sources";
import { makeTestProject, type TestProject } from "./test-project";

const SCRATCH = process.env.TMPDIR ?? os.tmpdir();
const projects: TestProject[] = [];
const parents: string[] = [];

function setup(): TestProject {
  const parent = mkdtempSync(path.join(SCRATCH, "verbal-sources-"));
  parents.push(parent);
  const project = makeTestProject({ parent });
  projects.push(project);
  return project;
}

function writeMedia(directory: string, name: string, bytes: string): string {
  const file = path.join(directory, name);
  writeFileSync(file, bytes);
  return file;
}

function probeResult(): { durationSeconds: number; hasVideo: boolean; hasAudio: boolean } {
  return { durationSeconds: 12, hasVideo: true, hasAudio: true };
}

function sourcesDirectory(root: string): string {
  return path.join(root, "assets", "sources");
}

afterEach(() => {
  for (const project of projects.splice(0)) project.cleanup();
  for (const parent of parents.splice(0)) rmSync(parent, { recursive: true, force: true });
});

describe("registerProjectMedia", () => {
  it("copies a new file under assets/sources and makes it active", async () => {
    const project = setup();
    const source = writeMedia(project.root, "in.mp4", "hello media");
    const hash = createHash("sha256").update("hello media").digest("hex");
    const probe = vi.fn(async () => probeResult());

    const result = await registerProjectMedia(project.root, source, {
      mode: "copy",
      probe,
    });

    expect(result.reused).toBe(false);
    expect(result.source.path).toBe(`assets/sources/${hash}.mp4`);
    expect(result.source.mode).toBe("copy");
    expect(result.source.sizeBytes).toBe(Buffer.byteLength("hello media"));
    expect(result.source.durationSeconds).toBe(12);
    expect(probe).toHaveBeenCalledTimes(1);
    expect(existsSync(path.join(sourcesDirectory(project.root), `${hash}.mp4`))).toBe(true);

    const db = project.open();
    try {
      expect(db.project().activeSourceId).toBe(result.source.id);
      const view = db.view();
      expect(view.sequenceId).toBe(result.sequenceId);
      expect(view.revision).toBe(0);
      expect(view.items).toHaveLength(1);
      expect(view.items[0]).toMatchObject({ kind: "clip", inSeconds: 0, outSeconds: 12 });
    } finally {
      db.close();
    }
  });

  it("reuses the same bytes without a second copy", async () => {
    const project = setup();
    const source = writeMedia(project.root, "in.mp4", "same bytes");
    const probe = vi.fn(async () => probeResult());

    const first = await registerProjectMedia(project.root, source, { mode: "copy", probe });
    const second = await registerProjectMedia(project.root, source, { mode: "copy", probe });

    expect(second.reused).toBe(true);
    expect(second.source.id).toBe(first.source.id);
    expect(second.sequenceId).toBe(first.sequenceId);
    expect(readdirSync(sourcesDirectory(project.root))).toHaveLength(1);

    const db = project.open();
    try {
      expect(db.project().activeSourceId).toBe(first.source.id);
    } finally {
      db.close();
    }
  });

  it("keeps an external path and copies nothing", async () => {
    const project = setup();
    const external = writeMedia(project.root, "linked.mp4", "linked bytes");
    const probe = vi.fn(async () => probeResult());

    const result = await registerProjectMedia(project.root, external, {
      mode: "external",
      probe,
    });

    expect(result.source.mode).toBe("external");
    expect(result.source.path).toBe(external);
    expect(readdirSync(sourcesDirectory(project.root))).toEqual([]);

    const db = project.open();
    try {
      expect(db.project().activeSourceId).toBe(result.source.id);
    } finally {
      db.close();
    }
  });

  it("makes a second different file active and keeps the first sequence", async () => {
    const project = setup();
    const first = await registerProjectMedia(
      project.root,
      writeMedia(project.root, "a.mp4", "first bytes"),
      { mode: "copy", probe: async () => probeResult() },
    );
    const second = await registerProjectMedia(
      project.root,
      writeMedia(project.root, "b.mp4", "second bytes"),
      { mode: "copy", probe: async () => probeResult() },
    );

    expect(second.source.id).not.toBe(first.source.id);
    expect(second.sequenceId).not.toBe(first.sequenceId);

    const db = project.open();
    try {
      expect(db.project().activeSourceId).toBe(second.source.id);
      expect(db.source(first.source.id)).not.toBeNull();
      expect(db.stateAt(first.sequenceId, 0)?.sourceId).toBe(first.source.id);
    } finally {
      db.close();
    }
  });

  it("uses the injected probe for duration and streams", async () => {
    const project = setup();
    const source = writeMedia(project.root, "quiet.mp4", "quiet bytes");
    const probe: MediaProbe = vi.fn(async () => ({
      durationSeconds: 7.5,
      hasVideo: false,
      hasAudio: true,
    }));

    const result = await registerProjectMedia(project.root, source, {
      mode: "copy",
      probe,
    });

    expect(probe).toHaveBeenCalledWith(source);
    expect(result.source).toMatchObject({
      durationSeconds: 7.5,
      hasVideo: false,
      hasAudio: true,
    });
  });

  it("keeps only assets/sources and stores a real copy of the user's file", async () => {
    const project = setup();
    const source = writeMedia(project.root, "in.mp4", "original bytes");
    const hash = createHash("sha256").update("original bytes").digest("hex");

    const result = await registerProjectMedia(project.root, source, {
      mode: "copy",
      probe: async () => probeResult(),
    });

    expect(result.source.path).toBe(`assets/sources/${hash}.mp4`);
    expect(readdirSync(path.join(project.root, "assets"))).toEqual(["sources"]);

    const stored = path.join(sourcesDirectory(project.root), `${hash}.mp4`);
    expect(statSync(stored).nlink).toBe(1);

    // A write to the user's file changes nothing in the stored source (spec D2).
    appendFileSync(source, " more");
    const after = createHash("sha256").update(readFileSync(stored)).digest("hex");
    expect(after).toBe(hash);
  });

  it("places no file for a hash the store already knows as external", async () => {
    const project = setup();
    const source = writeMedia(project.root, "linked.mp4", "linked bytes");
    const probe = vi.fn(async () => probeResult());

    const linked = await registerProjectMedia(project.root, source, {
      mode: "external",
      probe,
    });
    const copied = await registerProjectMedia(project.root, source, {
      mode: "copy",
      probe,
    });

    expect(copied.reused).toBe(true);
    expect(copied.sequenceId).toBe(linked.sequenceId);
    // The result is the stored row: the reused source stays a linked file.
    expect(copied.source.mode).toBe("external");
    expect(copied.source.path).toBe(linked.source.path);
    expect(readdirSync(sourcesDirectory(project.root))).toEqual([]);

    const db = project.open();
    try {
      expect(db.source(linked.source.id)?.mode).toBe("external");
      expect(db.project().activeSourceId).toBe(linked.source.id);
    } finally {
      db.close();
    }
  });

  it("replaces a truncated stored file with the full original", async () => {
    const project = setup();
    const bytes = "The quick brown fox jumps over the lazy dog 0123456789abc";
    const source = writeMedia(project.root, "in.mp4", bytes);
    const hash = createHash("sha256").update(bytes).digest("hex");
    const stored = path.join(sourcesDirectory(project.root), `${hash}.mp4`);
    mkdirSync(path.dirname(stored), { recursive: true });
    writeFileSync(stored, bytes.slice(0, 8));

    const result = await registerProjectMedia(project.root, source, {
      mode: "copy",
      probe: async () => probeResult(),
    });

    expect(result.source.path).toBe(`assets/sources/${hash}.mp4`);
    expect(statSync(stored).size).toBe(Buffer.byteLength(bytes));
    expect(readFileSync(stored, "utf8")).toBe(bytes);
  });

  it("removes a leftover .part so it does not block a registration", async () => {
    const project = setup();
    const bytes = "complete bytes for the part test";
    const source = writeMedia(project.root, "in.mp4", bytes);
    const hash = createHash("sha256").update(bytes).digest("hex");
    const stored = path.join(sourcesDirectory(project.root), `${hash}.mp4`);
    mkdirSync(path.dirname(stored), { recursive: true });
    const part = `${stored}.part`;
    writeFileSync(part, "stale partial");

    await registerProjectMedia(project.root, source, {
      mode: "copy",
      probe: async () => probeResult(),
    });

    expect(readFileSync(stored, "utf8")).toBe(bytes);
    expect(existsSync(part)).toBe(false);
  });
});
