import { createHash } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, rm, symlink } from "node:fs/promises";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import handler from "../pages/api/media/file";
import speechHandler from "../pages/api/media/speech/[assetId]";
import animaticHandler from "../pages/api/media/animatic";
import {
  createMediaFileApi,
  mimeTypeFor,
  planMediaResponse,
  type MediaFileDeps,
} from "./media-file";
import { makeTestProject, type TestProject } from "./test-project";

describe("mimeTypeFor", () => {
  it("maps the container extensions the app imports", () => {
    expect(mimeTypeFor("/media/take.mp4")).toBe("video/mp4");
    expect(mimeTypeFor("/media/take.webm")).toBe("video/webm");
    expect(mimeTypeFor("/media/take.mov")).toBe("video/quicktime");
    expect(mimeTypeFor("/media/take.mkv")).toBe("video/x-matroska");
    expect(mimeTypeFor("/media/take.m4a")).toBe("audio/mp4");
    expect(mimeTypeFor("/media/take.mp3")).toBe("audio/mpeg");
    expect(mimeTypeFor("/media/take.wav")).toBe("audio/wav");
  });

  it("is case-insensitive and falls back to a byte stream", () => {
    expect(mimeTypeFor("/media/TAKE.MP4")).toBe("video/mp4");
    expect(mimeTypeFor("/media/take.unknownext")).toBe("application/octet-stream");
  });
});

describe("planMediaResponse", () => {
  it("serves the whole file when no range is requested", () => {
    const plan = planMediaResponse({
      method: "GET",
      rangeHeader: null,
      size: 1000,
      mimeType: "video/mp4",
    });

    expect(plan.status).toBe(200);
    expect(plan.range).toBeNull();
    expect(plan.headers).toMatchObject({
      "Content-Type": "video/mp4",
      "Content-Length": "1000",
      "Accept-Ranges": "bytes",
    });
  });

  it("serves a closed range with 206 and the range length", () => {
    const plan = planMediaResponse({
      method: "GET",
      rangeHeader: "bytes=100-199",
      size: 1000,
      mimeType: "video/mp4",
    });

    expect(plan.status).toBe(206);
    expect(plan.range).toEqual({ start: 100, end: 199 });
    expect(plan.headers).toMatchObject({
      "Content-Range": "bytes 100-199/1000",
      "Content-Length": "100",
      "Accept-Ranges": "bytes",
    });
  });

  it("answers a range past the end with 416 and the current size", () => {
    const plan = planMediaResponse({
      method: "GET",
      rangeHeader: "bytes=5000-",
      size: 1000,
      mimeType: "video/mp4",
    });

    expect(plan.status).toBe(416);
    expect(plan.headers).toMatchObject({ "Content-Range": "bytes */1000" });
  });

  it("ignores a malformed range and serves the whole file", () => {
    const plan = planMediaResponse({
      method: "GET",
      rangeHeader: "bytes=nonsense",
      size: 1000,
      mimeType: "video/mp4",
    });

    expect(plan.status).toBe(200);
    expect(plan.range).toBeNull();
  });

  it("plans headers for HEAD without a body", () => {
    const plan = planMediaResponse({
      method: "HEAD",
      rangeHeader: null,
      size: 1000,
      mimeType: "video/mp4",
    });

    expect(plan.status).toBe(200);
    expect(plan.headers["Content-Length"]).toBe("1000");
    expect(plan.body).toBe(false);
  });

  it("gets a body for GET", () => {
    const plan = planMediaResponse({
      method: "GET",
      rangeHeader: null,
      size: 1000,
      mimeType: "video/mp4",
    });

    expect(plan.body).toBe(true);
  });
});

const SCRATCH = process.env.TMPDIR ?? tmpdir();
const projects: TestProject[] = [];

function newProject(options: Parameters<typeof makeTestProject>[0] = {}): TestProject {
  const project = makeTestProject(options);
  projects.push(project);
  return project;
}

afterEach(() => {
  for (const project of projects.splice(0)) project.cleanup();
});

describe("media file resolution", () => {
  function makeApi(overrides: Partial<MediaFileDeps> = {}) {
    return createMediaFileApi({
      statSize: async () => 4242,
      ...overrides,
    });
  }

  it("resolves the copied source inside the project", async () => {
    const project = newProject({ media: { fileName: "take.mp4", bytes: "media bytes" } });
    const hash = createHash("sha256").update("media bytes").digest("hex");

    const file = await makeApi().resolve(project.root);

    expect(file.path).toBe(path.join(project.root, "assets", "sources", `${hash}.mp4`));
    expect(file.size).toBe(4242);
  });

  it("reports a project without media as not found", async () => {
    const project = newProject();

    await expect(makeApi().resolve(project.root)).rejects.toThrow(/no media/i);
  });

  it("reports a missing project as not found", async () => {
    const empty = await mkdtemp(path.join(SCRATCH, "verbal-media-empty-"));
    await rm(empty, { recursive: true, force: true });

    await expect(makeApi().resolve(empty)).rejects.toThrow(/no project/i);
  });

  it("reports a missing file as not found", async () => {
    const project = newProject({ media: { fileName: "take.mp4", bytes: "media bytes" } });
    if (project.mediaPath === null) throw new Error("the fixture wrote no media");
    rmSync(project.mediaPath);
    const missing = Object.assign(new Error("ENOENT"), { code: "ENOENT" });

    await expect(
      makeApi({ statSize: async () => Promise.reject(missing) }).resolve(project.root),
    ).rejects.toThrow(/no media file/i);
  });
});

describe("animatic cache containment", () => {
  const animaticId = "d".repeat(64);

  function seedAnimatic(project: TestProject): string {
    const dir = path.join(project.root, "cache", "animatic");
    mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${animaticId}.mp4`);
    writeFileSync(file, Buffer.from("animatic bytes"));
    return file;
  }

  it("resolves a regular cache file inside the project", async () => {
    const project = newProject();
    const file = seedAnimatic(project);

    const resolved = await createMediaFileApi().resolveAnimatic(project.root, animaticId);

    expect(resolved.path).toBe(file);
    expect(resolved.size).toBeGreaterThan(0);
  });

  it("refuses a symlinked cache directory that points outside the project", async () => {
    const project = newProject();
    const outside = await mkdtemp(path.join(SCRATCH, "verbal-animatic-outside-"));
    try {
      const outsideAnimatic = path.join(outside, "animatic");
      mkdirSync(outsideAnimatic, { recursive: true });
      writeFileSync(path.join(outsideAnimatic, `${animaticId}.mp4`), "outside bytes");
      rmSync(path.join(project.root, "cache"), { recursive: true, force: true });
      await symlink(outside, path.join(project.root, "cache"));

      await expect(createMediaFileApi().resolveAnimatic(project.root, animaticId)).rejects.toThrow(
        /unknown animatic/i,
      );
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });

  it("refuses a symlinked animatic directory that points outside the project", async () => {
    const project = newProject();
    const outside = await mkdtemp(path.join(SCRATCH, "verbal-animatic-outside-"));
    try {
      mkdirSync(path.join(project.root, "cache"), { recursive: true });
      writeFileSync(path.join(outside, `${animaticId}.mp4`), "outside bytes");
      await symlink(outside, path.join(project.root, "cache", "animatic"));

      await expect(createMediaFileApi().resolveAnimatic(project.root, animaticId)).rejects.toThrow(
        /unknown animatic/i,
      );
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });

  it("refuses a symlinked animatic file that points outside the project", async () => {
    const project = newProject();
    const outside = await mkdtemp(path.join(SCRATCH, "verbal-animatic-outside-"));
    try {
      const dir = path.join(project.root, "cache", "animatic");
      mkdirSync(dir, { recursive: true });
      const target = path.join(outside, "secret.mp4");
      writeFileSync(target, "outside bytes");
      await symlink(target, path.join(dir, `${animaticId}.mp4`));

      await expect(createMediaFileApi().resolveAnimatic(project.root, animaticId)).rejects.toThrow(
        /unknown animatic/i,
      );
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });

  it("refuses a directory named like the cached animatic", async () => {
    const project = newProject();
    const dir = path.join(project.root, "cache", "animatic");
    mkdirSync(dir, { recursive: true });
    mkdirSync(path.join(dir, `${animaticId}.mp4`), { recursive: true });

    await expect(createMediaFileApi().resolveAnimatic(project.root, animaticId)).rejects.toThrow(
      /unknown animatic/i,
    );
  });
});

describe("media file route", () => {
  let root = "";
  let server: ReturnType<typeof createServer>;
  let base = "";
  const BYTES = Buffer.from(Array.from({ length: 1000 }, (_unused, index) => index % 251));
  let routeProject: TestProject;

  beforeAll(async () => {
    routeProject = makeTestProject({ media: { fileName: "take.mp4", bytes: BYTES } });
    root = routeProject.root;

    server = createServer((request, response) => {
      void handler(request, response);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address() as AddressInfo;
    base = `http://127.0.0.1:${address.port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    routeProject.cleanup();
  });

  it("serves the whole file with the right headers", async () => {
    const response = await fetch(`${base}/api/media/file?root=${encodeURIComponent(root)}`);

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("video/mp4");
    expect(response.headers.get("content-length")).toBe("1000");
    expect(response.headers.get("accept-ranges")).toBe("bytes");
    expect(Buffer.from(await response.arrayBuffer()).equals(BYTES)).toBe(true);
  });

  it("serves exactly the requested bytes for a range", async () => {
    const response = await fetch(`${base}/api/media/file?root=${encodeURIComponent(root)}`, {
      headers: { Range: "bytes=100-199" },
    });

    expect(response.status).toBe(206);
    expect(response.headers.get("content-range")).toBe("bytes 100-199/1000");
    const body = Buffer.from(await response.arrayBuffer());
    expect(body.length).toBe(100);
    expect(body.equals(BYTES.subarray(100, 200))).toBe(true);
  });

  it("serves the tail for a suffix range", async () => {
    const response = await fetch(`${base}/api/media/file?root=${encodeURIComponent(root)}`, {
      headers: { Range: "bytes=-10" },
    });

    expect(response.status).toBe(206);
    expect(Buffer.from(await response.arrayBuffer()).equals(BYTES.subarray(990))).toBe(true);
  });

  it("answers a past-the-end range with 416", async () => {
    const response = await fetch(`${base}/api/media/file?root=${encodeURIComponent(root)}`, {
      headers: { Range: "bytes=5000-" },
    });

    expect(response.status).toBe(416);
    expect(response.headers.get("content-range")).toBe("bytes */1000");
  });

  it("answers HEAD with headers and no body", async () => {
    const response = await fetch(`${base}/api/media/file?root=${encodeURIComponent(root)}`, {
      method: "HEAD",
    });

    expect(response.status).toBe(200);
    expect(response.headers.get("content-length")).toBe("1000");
    expect((await response.arrayBuffer()).byteLength).toBe(0);
  });

  it("rejects a relative root and a non-read method", async () => {
    const relative = await fetch(`${base}/api/media/file?root=relative%2Fpath`);
    expect(relative.status).toBe(400);

    const post = await fetch(`${base}/api/media/file?root=${encodeURIComponent(root)}`, {
      method: "POST",
    });
    expect(post.status).toBe(405);
  });

  it("reports a project with no media as 404", async () => {
    const empty = newProject();
    const response = await fetch(`${base}/api/media/file?root=${encodeURIComponent(empty.root)}`);
    expect(response.status).toBe(404);
  });
});

describe("speech asset route", () => {
  const BYTES = Buffer.from("speech bytes for the route");
  const assetId = createHash("sha256").update(BYTES).digest("hex");
  let server: ReturnType<typeof createServer>;
  let base = "";
  let project: TestProject;
  let otherProject: TestProject;

  beforeAll(async () => {
    vi.stubEnv("SPEECH_PROVIDER", "fake");
    project = makeTestProject();
    const db = project.open();
    const projectId = db.project().id;
    db.close();

    const relative = path.posix.join("assets", "speech", `${assetId}.wav`);
    const file = path.join(project.root, relative);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, BYTES);

    const raw = new DatabaseSync(path.join(project.root, "project.db"));
    try {
      raw
        .prepare(
          `INSERT INTO speech_assets
             (asset_id, provider, kind, path, media_type, duration_seconds, sample_rate,
              channels, created_at)
           VALUES (?, 'fake', 'provider', ?, 'audio/wav', 0.5, 44100, 1, ?)`,
        )
        .run(assetId, relative, new Date().toISOString());
      raw
        .prepare(
          `INSERT INTO speech_requests
             (request_key, provider, project_id, voice_id, model, language, text,
              settings_json, characters, status, charge_state, asset_id, duration_seconds,
              created_at, updated_at, sent_at)
           VALUES ('k1', 'fake', ?, 'voice-1', 'speech-2.8-hd', 'en', 'Hello.', '{}', 6,
                   'ready', 'none', ?, 0.5, ?, ?, ?)`,
        )
        .run(
          projectId,
          assetId,
          new Date().toISOString(),
          new Date().toISOString(),
          new Date().toISOString(),
        );
    } finally {
      raw.close();
    }

    otherProject = makeTestProject();
    server = createServer((request, response) => {
      void speechHandler(request, response);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address() as AddressInfo;
    base = `http://127.0.0.1:${address.port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    vi.unstubAllEnvs();
    project.cleanup();
    otherProject.cleanup();
  });

  function url(root: string, id: string): string {
    return `${base}/api/media/speech/${id}?root=${encodeURIComponent(root)}`;
  }

  it("serves the stored WAV and its ranges", async () => {
    const response = await fetch(url(project.root, assetId));
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("audio/wav");
    expect(Buffer.from(await response.arrayBuffer()).equals(BYTES)).toBe(true);

    const range = await fetch(url(project.root, assetId), {
      headers: { Range: "bytes=0-4" },
    });
    expect(range.status).toBe(206);
    expect(Buffer.from(await range.arrayBuffer()).equals(BYTES.subarray(0, 5))).toBe(true);
  });

  it("refuses an invalid id, an unknown id and a path traversal", async () => {
    expect((await fetch(url(project.root, "not-a-hash"))).status).toBe(404);
    const unknown = await fetch(url(project.root, "a".repeat(64)));
    expect(unknown.status).toBe(404);
    expect(await unknown.json()).toMatchObject({ code: "unknown-asset" });
    const traversal = await fetch(
      `${base}/api/media/speech/${encodeURIComponent("../../project.json")}?root=${encodeURIComponent(project.root)}`,
    );
    expect(traversal.status).toBe(404);
  });

  it("refuses an asset from another project", async () => {
    const response = await fetch(url(otherProject.root, assetId));
    expect(response.status).toBe(404);
  });

  it("requires the asset and request provider to match the runtime provider", async () => {
    vi.stubEnv("SPEECH_PROVIDER", "");
    expect((await fetch(url(project.root, assetId))).status).toBe(404);
    vi.stubEnv("SPEECH_PROVIDER", "fake");

    const raw = new DatabaseSync(path.join(project.root, "project.db"));
    try {
      raw.prepare("UPDATE speech_requests SET provider = 'minimax' WHERE request_key = 'k1'").run();
    } finally {
      raw.close();
    }
    expect((await fetch(url(project.root, assetId))).status).toBe(404);

    const restore = new DatabaseSync(path.join(project.root, "project.db"));
    try {
      restore.prepare("UPDATE speech_requests SET provider = 'fake' WHERE request_key = 'k1'").run();
    } finally {
      restore.close();
    }
  });

  it("refuses a missing or a corrupt file", async () => {
    const file = path.join(project.root, "assets", "speech", `${assetId}.wav`);
    const original = Buffer.from(BYTES);
    writeFileSync(file, Buffer.from("corrupt"));
    expect((await fetch(url(project.root, assetId))).status).toBe(404);

    writeFileSync(file, original);
    rmSync(file);
    expect((await fetch(url(project.root, assetId))).status).toBe(404);
    writeFileSync(file, original);
  });

  it.each(["changed bytes", "wrong provider", "symlinked file"] as const)(
    "does not serve a matched asset with %s",
    async (failure) => {
      const bytes = Buffer.from(`matched route bytes ${failure}`);
      const id = createHash("sha256").update(bytes).digest("hex");
      const relative = `assets/speech/${id}.wav`;
      const file = path.join(project.root, relative);
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, bytes);
      const projectDb = project.open();
      const view = projectDb.view();
      const projectId = projectDb.project().id;
      const sourceId = view.sourceId!;
      const sequenceId = view.sequenceId!;
      projectDb.close();
      const raw = new DatabaseSync(path.join(project.root, "project.db"));
      try {
        raw.prepare(
          `INSERT INTO speech_assets
             (asset_id, provider, kind, path, media_type, duration_seconds, sample_rate,
              channels, created_at)
           VALUES (?, 'fake', 'matched', ?, 'audio/wav', 0.5, 48000, 2, ?)`,
        ).run(id, relative, new Date().toISOString());
        raw.prepare(
          `INSERT INTO hear_records
             (heard_id, project_id, source_id, sequence_id, transcript_version, revision,
              targets_json, text_hash, settings_hash, asset_id, provider_asset_id,
              duration_seconds, words_json, cover_source_seconds, created_at, expires_at)
           VALUES (?, ?, ?, ?, 1, 0, '[]', ?, ?, ?, ?, 0.5, '[]', 0, ?, ?)`,
        ).run(
          `heard-${id}`,
          projectId,
          sourceId ?? "source",
          sequenceId ?? "sequence",
          "a".repeat(64),
          "b".repeat(64),
          id,
          "provider",
          new Date().toISOString(),
          new Date(Date.now() + 60_000).toISOString(),
        );
        if (failure === "wrong provider") {
          raw.prepare("UPDATE speech_assets SET provider = 'minimax' WHERE asset_id = ?").run(id);
        }
      } finally {
        raw.close();
      }
      let outside = "";
      try {
        if (failure === "changed bytes") writeFileSync(file, "changed");
        if (failure === "symlinked file") {
          outside = mkdtempSync(path.join(tmpdir(), "verbal-media-asset-"));
          const outsideFile = path.join(outside, "asset.wav");
          writeFileSync(outsideFile, bytes);
          unlinkSync(file);
          symlinkSync(outsideFile, file);
        }
        const response = await fetch(url(project.root, id));
        expect(response.status).toBe(404);
      } finally {
        if (outside !== "") rmSync(outside, { recursive: true, force: true });
        rmSync(file, { force: true });
      }
    },
  );

  it("rejects a relative root and a non-read method", async () => {
    const relative = await fetch(`${base}/api/media/speech/${assetId}?root=relative`);
    expect(relative.status).toBe(400);

    const post = await fetch(url(project.root, assetId), { method: "POST" });
    expect(post.status).toBe(405);
  });

  it("serves a matched punch-in asset bound to the project by its Hear record", async () => {
    const matchedBytes = Buffer.from("matched speech bytes");
    const matchedId = createHash("sha256").update(matchedBytes).digest("hex");
    const relative = path.posix.join("assets", "speech", `${matchedId}.wav`);
    const file = path.join(project.root, relative);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, matchedBytes);
    const db = project.open();
    const projectId = db.project().id;
    db.close();
    const raw = new DatabaseSync(path.join(project.root, "project.db"));
    try {
      raw
        .prepare(
          `INSERT INTO speech_assets
             (asset_id, provider, kind, path, media_type, duration_seconds, sample_rate,
              channels, created_at)
           VALUES (?, 'fake', 'matched', ?, 'audio/wav', 0.5, 48000, 2, ?)`,
        )
        .run(matchedId, relative, new Date().toISOString());
      raw
        .prepare(
          `INSERT INTO hear_records
             (heard_id, project_id, source_id, sequence_id, transcript_version, revision,
              targets_json, text_hash, settings_hash, asset_id, provider_asset_id,
              duration_seconds, words_json, cover_source_seconds, created_at, expires_at)
           VALUES ('heard-1', ?, 'src-1', 'seq-1', 1, 1, '[]', 'text', 'settings', ?,
                   ?, 0.5, '[]', 0, ?, ?)`,
        )
        .run(
          projectId,
          matchedId,
          assetId,
          new Date().toISOString(),
          new Date(Date.now() + 30 * 60 * 1000).toISOString(),
        );
    } finally {
      raw.close();
    }
    const response = await fetch(url(project.root, matchedId));
    expect(response.status).toBe(200);
    expect(Buffer.from(await response.arrayBuffer()).equals(matchedBytes)).toBe(true);
    expect((await fetch(url(otherProject.root, matchedId))).status).toBe(404);
  });
});

describe("animatic route", () => {
  const BYTES = Buffer.from("fake animatic bytes");
  const animaticId = "c".repeat(64);
  let server: ReturnType<typeof createServer>;
  let base = "";
  let project: TestProject;

  beforeAll(async () => {
    project = makeTestProject();
    const dir = path.join(project.root, "cache", "animatic");
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, `${animaticId}.mp4`), BYTES);

    server = createServer((request, response) => {
      void animaticHandler(request, response);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address() as AddressInfo;
    base = `http://127.0.0.1:${address.port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    project.cleanup();
  });

  function url(root: string, id: string): string {
    return `${base}/api/media/animatic?root=${encodeURIComponent(root)}&id=${encodeURIComponent(id)}`;
  }

  function urlNoId(root: string): string {
    return `${base}/api/media/animatic?root=${encodeURIComponent(root)}`;
  }

  it("serves the cached animatic with its range", async () => {
    const response = await fetch(url(project.root, animaticId));
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("video/mp4");
    expect(Buffer.from(await response.arrayBuffer()).equals(BYTES)).toBe(true);

    const range = await fetch(url(project.root, animaticId), {
      headers: { Range: "bytes=0-4" },
    });
    expect(range.status).toBe(206);
    expect(Buffer.from(await range.arrayBuffer()).equals(BYTES.subarray(0, 5))).toBe(true);
  });

    it("refuses an invalid id, an unknown id, and a path traversal", async () => {
      expect(await (await fetch(url(project.root, "not-a-hash"))).json()).toMatchObject({
        code: "unknown-animatic",
      });
      const unknown = await fetch(url(project.root, "a".repeat(64)));
      expect(unknown.status).toBe(404);
      expect(await unknown.json()).toMatchObject({ code: "unknown-animatic" });
      const traversal = await fetch(url(project.root, "../../project.json"));
      expect(traversal.status).toBe(404);
      expect(await traversal.json()).toMatchObject({ code: "unknown-animatic" });
    });

  it("rejects a relative root, a missing id, and a non-read method", async () => {
    expect((await fetch(urlNoId(project.root))).status).toBe(400);
    const relative = await fetch(url("relative/path", animaticId));
    expect(relative.status).toBe(400);

    const post = await fetch(url(project.root, animaticId), { method: "POST" });
    expect(post.status).toBe(405);
  });
});

describe("playback cache containment", () => {
  const playbackId = "e".repeat(64);

  function newProject() {
    return makeTestProject();
  }

  function seedPlayback(project: TestProject): string {
    const dir = path.join(project.root, "cache", "playback");
    mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${playbackId}.mp4`);
    writeFileSync(file, Buffer.from("playback bytes"));
    return file;
  }

  it("resolves a regular cached play-edit", async () => {
    const project = newProject();
    try {
      const file = seedPlayback(project);

      const resolved = await createMediaFileApi().resolvePlayback(project.root, playbackId);

      expect(resolved.path).toBe(file);
      expect(resolved.size).toBeGreaterThan(0);
    } finally {
      project.cleanup();
    }
  });

  it("refuses a symlinked playback file that points outside the project", async () => {
    const project = newProject();
    const outside = await mkdtemp(path.join(tmpdir(), "verbal-playback-outside-"));
    try {
      const dir = path.join(project.root, "cache", "playback");
      mkdirSync(dir, { recursive: true });
      const target = path.join(outside, "secret.mp4");
      writeFileSync(target, Buffer.from("outside bytes"));
      await symlink(target, path.join(dir, `${playbackId}.mp4`));

      await expect(
        createMediaFileApi().resolvePlayback(project.root, playbackId),
      ).rejects.toThrow(/unknown playback/i);
    } finally {
      await rm(outside, { recursive: true, force: true });
      project.cleanup();
    }
  });

  it("refuses an invalid id and an unknown playback", async () => {
    const project = newProject();
    try {
      await expect(createMediaFileApi().resolvePlayback(project.root, "not-a-hash")).rejects.toThrow(
        /unknown playback/i,
      );
      await expect(
        createMediaFileApi().resolvePlayback(project.root, "a".repeat(64)),
      ).rejects.toThrow(/unknown playback/i);
    } finally {
      project.cleanup();
    }
  });
});
