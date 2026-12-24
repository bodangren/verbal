import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import { tmpdir } from "node:os";
import type { Operation, SourceWord } from "@verbal/sequence";
import { openSpeechDatabase } from "./speech-db";
import { LINKED_SOURCE_CHANGED_MESSAGE, type SourceRow } from "@verbal/core/project-db";
import { makeTestProject, type TestProject } from "./test-project";
import { STORYBOARD_SCHEMA_VERSION, serializeStoryboard } from "@verbal/storyboard";

const { runExport, create, probeMedia, realpath, spawnProcess } = vi.hoisted(() => ({
  runExport: vi.fn(),
  create: vi.fn(),
  probeMedia: vi.fn(),
  realpath: vi.fn(async (path: string) => path),
  spawnProcess: vi.fn(),
}));

/** The value the route's work function returned for the last job. */
const jobResults = vi.hoisted(() => ({ current: undefined as unknown }));

vi.mock("@verbal/media", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@verbal/media")>();
  return {
    ...actual,
    probeMedia,
    runCommand: vi.fn(),
    spawnProcess,
    resolveExportDestination: async (
      source: string,
      destination: string,
      realpath: (path: string) => Promise<string>,
      options?: { aliasMessage?: string },
    ) => {
      let left: string;
      let right: string;
      try {
        [left, right] = await Promise.all([realpath(source), realpath(destination)]);
      } catch (error) {
        const code =
          typeof error === "object" && error !== null && "code" in error
            ? (error as { code?: unknown }).code
            : undefined;
        if (code !== "ENOENT") {
          throw new Error(`cannot check the export destination: ${String(code ?? "unknown")}`);
        }
        throw error;
      }
      if (left.toLowerCase() === right.toLowerCase()) {
        throw new Error(options?.aliasMessage ?? "outputPath must not be the source video");
      }
    },
    runExport,
  };
});
vi.mock("@verbal/media/presets", () => ({
  resolvePreset: () => ({ id: "default", codecs: { videoCodec: "libx264", audioCodec: "aac" } }),
  withPresetExtension: (path: string) => path,
}));
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, realpath };
});
// The output of these tests is the probe of `probeMedia`, not a packet list.
vi.mock("./render-probe", () => ({
  probeRenderedVideo: async () => ({
    durationSeconds: (await probeMedia())?.durationSeconds ?? null,
    frameCount: 0,
  }),
  checkRenderedVideo: () => undefined,
}));
vi.mock("./registry", () => ({
  getJobRegistry: async () => ({ create, beginPublish: async () => undefined }),
}));
vi.mock("./export-job", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./export-job")>();
  return {
    ...actual,
    runExportJob: vi.fn(
      async (
        _registry: unknown,
        _jobId: string,
        work: (report: () => void, signal: AbortSignal) => Promise<unknown>,
      ) => {
        jobResults.current = await work(() => undefined, new AbortController().signal);
      },
    ),
  };
});
vi.mock("./api-errors", () => ({
  failure: (error: Error) => ({
    status: error.message.startsWith("cannot check the export destination") ? 502 : 400,
    body: { error: error.message },
  }),
}));

const { rendererMock } = vi.hoisted(() => ({
  rendererMock: {
    render: vi.fn(async () => ({
      frames: 10,
      fps: 10,
      width: 320,
      height: 180,
      hasAlpha: true,
      pattern: "element-%02d.png",
    })),
  },
}));

vi.mock("./remotion-renderer", () => ({
  createStoryboardRenderer: () => rendererMock,
  rendererDependenciesInstalled: () => true,
  resolveRendererPath: () => "/renderer",
}));

import handler from "../pages/api/export";

function request(body: unknown): IncomingMessage {
  const request = new EventEmitter() as IncomingMessage;
  request.method = "POST";
  request.headers = { host: "127.0.0.1" };
  (request as unknown as AsyncIterable<Buffer>)[Symbol.asyncIterator] = async function* () {
    yield Buffer.from(JSON.stringify(body));
  };
  return request;
}

function response(): ServerResponse & { statusCode?: number; body?: unknown } {
  const result: { statusCode?: number; body?: unknown; writeHead(status: number): unknown; setHeader(): unknown; end(body: string): void } = {
    writeHead(status: number) {
      result.statusCode = status;
      return result;
    },
    setHeader() {
      return result;
    },
    end(body: string) {
      result.body = JSON.parse(body);
    },
  };
  return result as unknown as ServerResponse & { statusCode?: number; body?: unknown };
}

const WORDS: SourceWord[] = [
  { id: "w0", text: "one", start: 0, end: 1 },
  { id: "w1", text: "two", start: 1, end: 2 },
  { id: "w2", text: "three", start: 2, end: 3 },
];

function projectWithWords(words: SourceWord[], durationSeconds = 10): TestProject {
  return makeTestProject({
    media: { fileName: "take.mp4", durationSeconds },
    words,
  });
}

/** Reads the sequence view of a fixture. */
function viewOf(project: TestProject): string | undefined {
  const db = project.open();
  try {
    const view = db.view();
    const clip = view.items[0];
    return clip?.kind === "clip" ? clip.id : undefined;
  } finally {
    db.close();
  }
}

/** Applies one sequence edit to a project fixture. */
function edit(project: TestProject, op: Operation): void {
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

function outputPath(project: TestProject, name = "out.mp4"): string {
  return path.join(project.root, "exports", name);
}

async function waitForExportJob(): Promise<void> {
  for (let attempt = 0; attempt < 200 && jobResults.current === undefined; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  expect(jobResults.current).toBeDefined();
}

/** The sequence id and the current revision of a fixture. */
function revisionOf(project: TestProject): { sequenceId: string; revision: number } {
  const db = project.open();
  try {
    const view = db.view();
    if (view.sequenceId === null) throw new Error("no sequence");
    return { sequenceId: view.sequenceId, revision: view.revision };
  } finally {
    db.close();
  }
}

/** A POST body that names the current revision of a fixture. */
function bodyOf(
  project: TestProject,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return { projectRoot: project.root, ...revisionOf(project), ...extra };
}

const LINKED_BYTES = "linked-media-bytes";

/** Registers a real linked (external) file as the project's active source. */
function addLinkedSource(project: TestProject, words: SourceWord[]): SourceRow {
  const file = path.join(project.root, "linked-take.mp4");
  writeFileSync(file, LINKED_BYTES);
  const info = statSync(file);
  const db = project.open();
  try {
    const added = db.addSource({
      contentHash: createHash("sha256").update(LINKED_BYTES).digest("hex"),
      path: file,
      mode: "external",
      sizeBytes: info.size,
      mtimeMs: Math.round(info.mtimeMs),
      durationSeconds: 10,
      hasVideo: true,
      hasAudio: true,
    });
    db.addTranscriptVersion(added.source.id, { engine: "test", language: "en", words });
    return added.source;
  } finally {
    db.close();
  }
}

describe("POST /api/export linked-source check", () => {
  afterEach(() => {
    vi.clearAllMocks();
    jobResults.current = undefined;
  });

  it("answers 409 before any job starts when the linked source changed on disk", async () => {
    const project = projectWithWords(WORDS);
    try {
      addLinkedSource(project, WORDS);
      const db = project.open();
      const source = db.activeSource();
      db.close();
      if (source === null) throw new Error("no source");
      utimesSync(source.path, new Date(), new Date(1_700_000_100_000));

      const res = response();
      await handler(
        request({
          projectRoot: project.root,
          sequenceId: "seq-missing",
          revision: 0,
          outputPath: outputPath(project),
        }),
        res,
      );

      expect(res.statusCode).toBe(409);
      expect(res.body).toEqual({ code: "source-changed", error: LINKED_SOURCE_CHANGED_MESSAGE });
      expect(create).not.toHaveBeenCalled();
      expect(runExport).not.toHaveBeenCalled();
    } finally {
      project.cleanup();
    }
  });

  it("exports when the linked source still matches its recorded size and mtime", async () => {
    const project = projectWithWords(WORDS);
    try {
      addLinkedSource(project, WORDS);
      probeMedia.mockResolvedValue({
        durationSeconds: 10,
        streams: [
          { kind: "video", width: 1920, height: 1080, frameRate: 30 },
          { kind: "audio" },
        ],
      });
      create.mockResolvedValue({ id: "job-linked" });

      const res = response();
      await handler(request(bodyOf(project, { outputPath: outputPath(project) })), res);

      expect(res.statusCode).toBe(202);
      const input = runExport.mock.calls[0]?.[0] as { inputPath: string };
      expect(input.inputPath).not.toBe(project.mediaPath);
      expect(input.inputPath.endsWith("linked-take.mp4")).toBe(true);
    } finally {
      project.cleanup();
    }
  });
});

describe("POST /api/export destination safety", () => {
  afterEach(() => {
    vi.clearAllMocks();
    jobResults.current = undefined;
  });

  it("rejects a destination equal to the source before creating a job", async () => {
    const project = projectWithWords(WORDS);
    try {
      probeMedia.mockResolvedValue({ durationSeconds: 1, streams: [] });
      create.mockResolvedValue({ id: "job-1" });
      const res = response();
      const db = project.open();
      const source = db.activeSource();
      db.close();
      if (source === null) throw new Error("no source");
      await handler(
        request({
          ...bodyOf(project, {
            outputPath:
              source.mode === "copy" ? path.join(project.root, source.path) : source.path,
          }),
        }),
        res,
      );
      expect(res.statusCode).toBe(400);
      expect(res.body).toEqual({ error: "outputPath must not be the source video" });
      expect(create).not.toHaveBeenCalled();
    } finally {
      project.cleanup();
    }
  });

  it("rejects a destination symlink to the source before creating a job", async () => {
    const project = projectWithWords(WORDS);
    try {
      const db = project.open();
      const source = db.activeSource();
      db.close();
      if (source === null) throw new Error("no source");
      const mediaPath = source.mode === "copy" ? path.join(project.root, source.path) : source.path;
      realpath.mockImplementation(async (value: string) =>
        value === "/alias.mp4" ? mediaPath : value,
      );
      probeMedia.mockResolvedValue({ durationSeconds: 1, streams: [] });
      const res = response();
      await handler(request(bodyOf(project, { outputPath: "/alias.mp4" })), res);
      expect(res.statusCode).toBe(400);
      expect(res.body).toEqual({ error: "outputPath must not be the source video" });
      expect(create).not.toHaveBeenCalled();
    } finally {
      project.cleanup();
    }
  });

  it("answers 400 when the export destination cannot be checked", async () => {
    const project = projectWithWords(WORDS);
    try {
      realpath.mockImplementation(async (value: string) => {
        if (value === "/cannot-check.mp4") {
          throw Object.assign(new Error("permission denied"), { code: "EACCES" });
        }
        return value;
      });
      probeMedia.mockResolvedValue({ durationSeconds: 1, streams: [] });
      const res = response();
      await handler(request(bodyOf(project, { outputPath: "/cannot-check.mp4" })), res);
      expect(res.statusCode).toBe(400);
      expect(res.body).toEqual({ error: "cannot check the export destination: EACCES" });
      expect(create).not.toHaveBeenCalled();
    } finally {
      project.cleanup();
    }
  });
});

describe("POST /api/export request validation", () => {
  afterEach(() => {
    vi.clearAllMocks();
    jobResults.current = undefined;
  });

  it("answers 400 when sequenceId is missing or empty", async () => {
    const project = projectWithWords(WORDS, 3);
    try {
      for (const sequenceId of [undefined, "", "  "]) {
        const res = response();
        await handler(
          request({
            projectRoot: project.root,
            sequenceId,
            revision: 0,
            outputPath: outputPath(project),
          }),
          res,
        );
        expect(res.statusCode).toBe(400);
        expect(res.body).toEqual({ error: "sequenceId is required" });
      }
      expect(create).not.toHaveBeenCalled();
    } finally {
      project.cleanup();
    }
  });

  it("answers 400 when revision is not a non-negative integer", async () => {
    const project = projectWithWords(WORDS, 3);
    try {
      for (const revision of [undefined, -1, 1.5, "2", null]) {
        const res = response();
        await handler(
          request({
            projectRoot: project.root,
            ...revisionOf(project),
            revision,
            outputPath: outputPath(project),
          }),
          res,
        );
        expect(res.statusCode).toBe(400);
        expect(res.body).toEqual({ error: "revision must be a non-negative integer" });
      }
      expect(create).not.toHaveBeenCalled();
    } finally {
      project.cleanup();
    }
  });

  it("answers 422 unknown-revision for a revision that does not exist", async () => {
    const project = projectWithWords(WORDS, 3);
    try {
      const body = bodyOf(project, { outputPath: outputPath(project) });
      const res = response();
      await handler(request({ ...body, revision: 7 }), res);

      expect(res.statusCode).toBe(422);
      expect(res.body).toEqual({
        code: "unknown-revision",
        error: "revision 7 does not exist",
      });
      expect(create).not.toHaveBeenCalled();
      expect(runExport).not.toHaveBeenCalled();
    } finally {
      project.cleanup();
    }
  });

  it("answers 422 unknown-revision for an unknown sequence", async () => {
    const project = projectWithWords(WORDS, 3);
    try {
      const res = response();
      await handler(
        request({
          projectRoot: project.root,
          sequenceId: "seq-missing",
          revision: 0,
          outputPath: outputPath(project),
        }),
        res,
      );

      expect(res.statusCode).toBe(422);
      expect(res.body).toEqual({
        code: "unknown-revision",
        error: "revision 0 does not exist",
      });
      expect(create).not.toHaveBeenCalled();
    } finally {
      project.cleanup();
    }
  });
});

describe("POST /api/export timeline", () => {
  afterEach(() => {
    vi.clearAllMocks();
    jobResults.current = undefined;
  });

  function videoStream(fps = 30) {
    return {
      durationSeconds: 3,
      streams: [
        { kind: "video", width: 1920, height: 1080, frameRate: fps },
        { kind: "audio" },
      ],
    };
  }

  it("passes a reordered sequence's pieces in the new order to the runner", async () => {
    const project = projectWithWords(WORDS, 3);
    try {
      const clipId = viewOf(project);
      if (clipId === undefined) throw new Error("no clip");
      edit(project, {
        kind: "move",
        targets: [{ itemId: clipId, inSeconds: 2, outSeconds: 3 }],
        to: { itemId: clipId, atSeconds: 1 },
      });
      probeMedia.mockResolvedValue(videoStream());
      create.mockResolvedValue({ id: "job-1" });

      const res = response();
      await handler(request(bodyOf(project, { outputPath: outputPath(project) })), res);

      expect(res.statusCode).toBe(202);
      expect(runExport).toHaveBeenCalledTimes(1);
      const input = runExport.mock.calls[0]?.[0] as { items: unknown[] };
      expect(input.items).toEqual([
        { kind: "video", startSeconds: 0, endSeconds: 1 },
        { kind: "video", startSeconds: 2, endSeconds: 3 },
        { kind: "video", startSeconds: 1, endSeconds: 2 },
      ]);
    } finally {
      project.cleanup();
    }
  });

  it("exports a plain recording when the unrelated storyboard is invalid", async () => {
    const project = projectWithWords(WORDS, 3);
    try {
      writeFileSync(path.join(project.root, "storyboard.json"), "{ invalid");
      probeMedia.mockResolvedValue(videoStream());
      create.mockResolvedValue({ id: "job-invalid-storyboard" });
      const res = response();
      await handler(request(bodyOf(project, { outputPath: outputPath(project) })), res);
      expect(res.statusCode).toBe(202);
      expect(runExport).toHaveBeenCalledTimes(1);
    } finally {
      project.cleanup();
    }
  });

  it("passes an inserted gap to the runner, rounded to whole frames", async () => {
    const project = projectWithWords(WORDS.slice(0, 2), 2);
    try {
      const clipId = viewOf(project);
      if (clipId === undefined) throw new Error("no clip");
      edit(project, { kind: "insertGap", at: { itemId: clipId, atSeconds: 1 }, seconds: 1.5 });
      probeMedia.mockResolvedValue({
        durationSeconds: 2,
        streams: [
          { kind: "video", width: 1280, height: 720, frameRate: 25 },
          { kind: "audio" },
        ],
      });
      create.mockResolvedValue({ id: "job-2" });

      const res = response();
      await handler(request(bodyOf(project, { outputPath: outputPath(project) })), res);

      expect(res.statusCode).toBe(202);
      expect(runExport).toHaveBeenCalledTimes(1);
      const input = runExport.mock.calls[0]?.[0] as {
        items: unknown[];
        video: { width: number; height: number; fps: number };
      };
      expect(input.items).toEqual([
        { kind: "video", startSeconds: 0, endSeconds: 1 },
        { kind: "silence", durationSeconds: 38 / 25 },
        { kind: "video", startSeconds: 1, endSeconds: 2 },
      ]);
      expect(input.video).toEqual({ width: 1280, height: 720, fps: 25 });
    } finally {
      project.cleanup();
    }
  });

  it("passes the display geometry to the runner for a rotated source", async () => {
    const project = projectWithWords(WORDS.slice(0, 2), 2);
    try {
      const clipId = viewOf(project);
      if (clipId === undefined) throw new Error("no clip");
      edit(project, { kind: "insertGap", at: { itemId: clipId, atSeconds: 1 }, seconds: 1.5 });
      probeMedia.mockResolvedValue({
        durationSeconds: 2,
        streams: [
          {
            kind: "video",
            width: 160,
            height: 120,
            displayWidth: 120,
            displayHeight: 160,
            frameRate: 25,
            rotation: 90,
          },
          { kind: "audio" },
        ],
      });
      create.mockResolvedValue({ id: "job-rot" });

      const res = response();
      await handler(request(bodyOf(project, { outputPath: outputPath(project) })), res);

      expect(res.statusCode).toBe(202);
      const input = runExport.mock.calls[0]?.[0] as {
        video: { width: number; height: number; fps: number };
      };
      expect(input.video).toEqual({ width: 120, height: 160, fps: 25 });
    } finally {
      project.cleanup();
    }
  });

  it("exports the initial sequence as one clip to the media duration", async () => {
    const project = projectWithWords(
      [
        { id: "w0", text: "start", start: 2, end: 30 },
        { id: "w1", text: "end", start: 31, end: 58 },
      ],
      60,
    );
    try {
      probeMedia.mockResolvedValue({
        durationSeconds: 60,
        streams: [
          { kind: "video", width: 1920, height: 1080, frameRate: 30 },
          { kind: "audio" },
        ],
      });
      create.mockResolvedValue({ id: "job-3" });

      const res = response();
      await handler(request(bodyOf(project, { outputPath: outputPath(project) })), res);

      expect(res.statusCode).toBe(202);
      const input = runExport.mock.calls[0]?.[0] as { items: unknown[] };
      expect(input.items).toEqual([{ kind: "video", startSeconds: 0, endSeconds: 60 }]);
    } finally {
      project.cleanup();
    }
  });

  it("exports the requested revision, not the newest one", async () => {
    const project = projectWithWords(WORDS, 3);
    try {
      const clipId = viewOf(project);
      if (clipId === undefined) throw new Error("no clip");
      edit(project, {
        kind: "cut",
        targets: [{ itemId: clipId, inSeconds: 1, outSeconds: 2 }],
      });
      probeMedia.mockResolvedValue(videoStream());
      create.mockResolvedValue({ id: "job-4" });

      const res = response();
      await handler(
        request({
          projectRoot: project.root,
          sequenceId: revisionOf(project).sequenceId,
          revision: 0,
          outputPath: outputPath(project),
        }),
        res,
      );

      expect(res.statusCode).toBe(202);
      const input = runExport.mock.calls[0]?.[0] as { items: unknown[] };
      expect(input.items).toEqual([{ kind: "video", startSeconds: 0, endSeconds: 3 }]);
    } finally {
      project.cleanup();
    }
  });

  it("names the exported revision in the job result", async () => {
    const project = projectWithWords(WORDS, 3);
    try {
      probeMedia.mockResolvedValue(videoStream());
      create.mockResolvedValue({ id: "job-5" });

      const res = response();
      await handler(request(bodyOf(project, { outputPath: outputPath(project) })), res);

      expect(res.statusCode).toBe(202);
      await vi.waitFor(() =>
        expect(jobResults.current).toEqual({
          outputPath: outputPath(project),
          preset: "default",
          sequenceId: revisionOf(project).sequenceId,
          revision: 0,
        }),
      );
    } finally {
      project.cleanup();
    }
  });

  it("rounds the compiled duration to whole frames at the source rate", async () => {
    const project = projectWithWords(WORDS, 2.03);
    try {
      probeMedia.mockResolvedValue({
        durationSeconds: 2.03,
        streams: [
          { kind: "video", width: 1920, height: 1080, frameRate: 30 },
          { kind: "audio" },
        ],
      });
      create.mockResolvedValue({ id: "job-6" });

      const res = response();
      await handler(request(bodyOf(project, { outputPath: outputPath(project) })), res);

      expect(res.statusCode).toBe(202);
      const input = runExport.mock.calls[0]?.[0] as { items: unknown[] };
      expect(input.items).toEqual([{ kind: "video", startSeconds: 0, endSeconds: 61 / 30 }]);
    } finally {
      project.cleanup();
    }
  });

  it("answers 400 when rounding leaves no playable frame", async () => {
    const project = projectWithWords(WORDS, 0.01);
    try {
      probeMedia.mockResolvedValue({
        durationSeconds: 0.01,
        streams: [
          { kind: "video", width: 1920, height: 1080, frameRate: 30 },
          { kind: "audio" },
        ],
      });

      const res = response();
      await handler(request(bodyOf(project, { outputPath: outputPath(project) })), res);

      expect(res.statusCode).toBe(400);
      expect(res.body).toEqual({ error: "the sequence has no playable items" });
      expect(create).not.toHaveBeenCalled();
    } finally {
      project.cleanup();
    }
  });

  it("answers 400 when the sequence plays nothing", async () => {
    const project = projectWithWords(WORDS.slice(0, 1), 1);
    try {
      const clipId = viewOf(project);
      if (clipId === undefined) throw new Error("no clip");
      edit(project, {
        kind: "cut",
        targets: [{ itemId: clipId, inSeconds: 0, outSeconds: 1 }],
      });
      probeMedia.mockResolvedValue(videoStream());

      const res = response();
      await handler(request(bodyOf(project, { outputPath: outputPath(project) })), res);

      expect(res.statusCode).toBe(400);
      expect(res.body).toEqual({ error: "the sequence has no playable items" });
      expect(create).not.toHaveBeenCalled();
    } finally {
      project.cleanup();
    }
  });
});

describe("POST /api/export with a generated item", () => {
  it("refuses before the job when the matched asset is missing", async () => {
    const project = projectWithWords(WORDS);
    try {
      const clipId = viewOf(project);
      if (clipId === undefined) throw new Error("no clip");
      edit(project, {
        kind: "punchIn",
        targets: [{ itemId: clipId, inSeconds: 1, outSeconds: 2 }],
        assetId: "missing-asset",
        heardId: "heard-1",
        transcriptVersion: 1,
        heardSettingsHash: "hash",
        text: "fixed",
        cover: "auto",
        assetDurationSeconds: 1,
        words: [{ id: "x", text: "fixed", start: 0.1, end: 0.5 }],
        coverSourceSeconds: 1,
        providerAssetId: "provider-sha",
      });
      probeMedia.mockResolvedValue({
        streams: [
          { kind: "video", width: 1280, height: 720, frameRate: 30 },
          { kind: "audio" },
        ],
      });

      const res = response();
      await handler(request(bodyOf(project, { outputPath: outputPath(project) })), res);

      expect(res.statusCode).toBe(409);
      expect(res.body).toEqual({
        code: "asset-missing",
        error: expect.stringContaining("is missing. Undo the punch-in."),
      });
      expect(create).not.toHaveBeenCalled();
    } finally {
      project.cleanup();
    }
  });
});

describe("POST /api/export with a generated cover", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    jobResults.current = undefined;
  });

  /** Inserts a matched speech row and punches in directly with the stored facts. */
  function punchForExport(
    project: TestProject,
    options: {
      cover: "auto" | "keep-picture";
      assetSeconds?: number;
      coverSourceSeconds?: number;
    } = { cover: "keep-picture" },
  ): { assetId: string } {
    jobResults.current = undefined;
    vi.stubEnv("SPEECH_PROVIDER", "fake");
    const duration = options.assetSeconds ?? 1;
    const coverSourceSeconds = options.coverSourceSeconds ?? 1;
    const bytes = Buffer.from("matched-bytes");
    const assetId = createHash("sha256").update(bytes).digest("hex");
    mkdirSync(path.join(project.root, "assets", "speech"), { recursive: true });
    writeFileSync(path.join(project.root, "assets", "speech", `${assetId}.wav`), bytes);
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
    const clipId = viewOf(project);
    if (clipId === undefined) throw new Error("no clip");
    edit(project, {
      kind: "punchIn",
      targets: [{ itemId: clipId, inSeconds: 1, outSeconds: 2 }],
      assetId,
      heardId: "heard-1",
      transcriptVersion: 1,
      heardSettingsHash: "hash",
      text: "fixed",
      cover: options.cover,
      assetDurationSeconds: duration,
      words: [{ id: "x", text: "fixed", start: 0.1, end: duration - 0.1 }],
      coverSourceSeconds,
      providerAssetId: "p".repeat(64),
    });
    return { assetId };
  }

  function spawnCalls(): string[][] {
    return (spawnProcess.mock.calls as unknown as [string, string[]][]).map(([, args]) => args);
  }

  /** Emulates ffmpeg by writing every output file it names. */
  function emulateFfmpeg(): void {
    spawnProcess.mockImplementation(async (_file: string, args: string[]) => {
      const { writeFile } = await import("node:fs/promises");
      const output = args[args.length - 1];
      if (output !== undefined) {
        mkdirSync(path.dirname(output), { recursive: true });
        await writeFile(output, "x");
      }
    });
  }

  it("renders a keep-picture run with the matched audio and no source sound", async () => {
    const project = projectWithWords(WORDS);
    try {
      const { assetId } = punchForExport(project, { cover: "keep-picture" });
      writeFileSync(path.join(project.root, "storyboard.json"), "{ invalid");
      probeMedia.mockResolvedValue({
        durationSeconds: 10,
        streams: [
          { kind: "video", width: 1280, height: 720, frameRate: 30 },
          { kind: "audio" },
        ],
      });
      create.mockResolvedValue({ id: "job-keep" });
      emulateFfmpeg();

      const res = response();
      await handler(request(bodyOf(project, { outputPath: outputPath(project) })), res);

      expect(res.statusCode, JSON.stringify(res.body)).toBe(202);
      await waitForExportJob();
      expect(runExport).not.toHaveBeenCalled();
      const generated = spawnCalls().filter((args) =>
        args.includes(`${project.root}/assets/speech/${assetId}.wav`),
      );
      expect(generated).toHaveLength(1);
      const filter = generated[0]![generated[0]!.indexOf("-filter_complex") + 1]!;
      expect(filter).toContain("[1:a]atrim=start=0.000000:end=1.000000");
      expect(filter).toContain("[0:v]trim=start=1.000000");
      expect(filter).not.toContain("[0:a]");
      expect(
        spawnCalls().some((args) => args.includes("-f") && args.includes("concat")),
      ).toBe(true);
    } finally {
      project.cleanup();
    }
  });

  it("refuses a cover asset as the output and leaves the asset unchanged", async () => {
    const project = projectWithWords(WORDS);
    try {
      punchForExport(project, { cover: "auto" });
      const assetId = "b".repeat(64);
      const assetPath = path.join(project.root, "assets", "generated", assetId);
      mkdirSync(path.dirname(assetPath), { recursive: true });
      writeFileSync(assetPath, "cover-bytes");
      const db = project.open();
      const source = db.activeSource();
      db.close();
      if (source === null) throw new Error("no source");
      writeFileSync(
        path.join(project.root, "storyboard.json"),
        serializeStoryboard({
          schemaVersion: STORYBOARD_SCHEMA_VERSION,
          scenes: [
            {
              id: "cover-scene",
              anchor: {
                kind: "words",
                sourceId: source.id,
                transcriptVersion: 1,
                startWordId: "w0",
                endWordId: "w2",
              },
              visual: "generated-video",
              layer: "full-frame",
              assetId,
            },
          ],
        }),
      );
      probeMedia.mockResolvedValue({
        durationSeconds: 10,
        streams: [
          { kind: "video", width: 1280, height: 720, frameRate: 30 },
          { kind: "audio" },
        ],
      });
      create.mockResolvedValue({ id: "unexpected-job" });
      const res = response();
      await handler(request(bodyOf(project, { outputPath: assetPath })), res);
      if (res.statusCode === 202) await waitForExportJob();
      expect(res.statusCode).toBe(400);
      expect(res.body).toMatchObject({ error: "outputPath must not be a scene picture" });
      expect(readFileSync(assetPath, "utf8")).toBe("cover-bytes");
      expect(create).not.toHaveBeenCalled();
    } finally {
      project.cleanup();
    }
  });

  it.each(["changed bytes", "wrong provider", "symlinked file"] as const)(
    "refuses plain export when the matched asset has %s before creating a job",
    async (failure) => {
      const project = projectWithWords(WORDS);
      let outside = "";
      try {
        const { assetId } = punchForExport(project, { cover: "keep-picture" });
        const file = path.join(project.root, "assets", "speech", `${assetId}.wav`);
        if (failure === "changed bytes") writeFileSync(file, "changed bytes");
        if (failure === "wrong provider") {
          const raw = openSpeechDatabase(project.root);
          try {
            raw.prepare("UPDATE speech_assets SET provider = 'minimax' WHERE asset_id = ?").run(assetId);
          } finally {
            raw.close();
          }
        }
        if (failure === "symlinked file") {
          outside = mkdtempSync(path.join(tmpdir(), "verbal-export-asset-"));
          const external = path.join(outside, "asset.wav");
          writeFileSync(external, Buffer.from("matched-bytes"));
          unlinkSync(file);
          symlinkSync(external, file);
        }
        probeMedia.mockResolvedValue({
          durationSeconds: 10,
          streams: [
            { kind: "video", width: 1280, height: 720, frameRate: 30 },
            { kind: "audio" },
          ],
        });
        const res = response();
        await handler(request(bodyOf(project, { outputPath: outputPath(project) })), res);
        expect(res.statusCode).toBe(409);
        expect(res.body).toMatchObject({
          code: "asset-missing",
          error: expect.stringContaining("is missing. Undo the punch-in."),
        });
        expect(create).not.toHaveBeenCalled();
      } finally {
        if (outside !== "") {
          rmSync(outside, { recursive: true, force: true });
        }
        project.cleanup();
      }
    },
  );

  it("renders an auto cover through the title slide", async () => {
    const project = projectWithWords(WORDS);
    try {
      const { assetId } = punchForExport(project, { cover: "auto" });
      const db = project.open();
      const source = db.activeSource();
      db.close();
      if (source === null) throw new Error("no source");
      writeFileSync(
        path.join(project.root, "storyboard.json"),
        serializeStoryboard({
          schemaVersion: STORYBOARD_SCHEMA_VERSION,
          scenes: [
            {
              id: "slide-cues",
              anchor: {
                kind: "words",
                sourceId: source.id,
                transcriptVersion: 1,
                startWordId: "w0",
                endWordId: "w2",
              },
              visual: "slide",
              layer: "full-frame",
              template: "title",
              props: {
                title: "Scene cover",
                card: { cueWordId: "w2" },
                dropped: { cueWordId: "not-in-transcript" },
              },
            },
          ],
        }),
      );
      probeMedia.mockResolvedValue({
        durationSeconds: 10,
        streams: [
          { kind: "video", width: 1280, height: 720, frameRate: 30 },
          { kind: "audio" },
        ],
      });
      create.mockResolvedValue({ id: "job-auto" });
      emulateFfmpeg();

      const res = response();
      await handler(request(bodyOf(project, { outputPath: outputPath(project) })), res);

      expect(res.statusCode).toBe(202);
      await waitForExportJob();
      expect(rendererMock.render).toHaveBeenCalledWith(
        expect.objectContaining({
          template: "title",
          props: {
            title: "Scene cover",
            card: { cueWordId: "w2", cueSeconds: 0 },
            droppedSuppressed: true,
          },
        }),
        expect.anything(),
      );
      const generated = spawnCalls().filter((args) =>
        args.includes(`${project.root}/assets/speech/${assetId}.wav`),
      );
      expect(generated).toHaveLength(1);
      expect(generated[0]).toContain("-framerate");
    } finally {
      project.cleanup();
    }
  });

  it("records a missing scene picture warning in the plain export job result", async () => {
    const project = projectWithWords(WORDS);
    const assetId = "d".repeat(64);
    try {
      punchForExport(project, { cover: "auto" });
      const db = project.open();
      const source = db.activeSource();
      db.close();
      if (source === null) throw new Error("no source");
      writeFileSync(
        path.join(project.root, "storyboard.json"),
        serializeStoryboard({
          schemaVersion: STORYBOARD_SCHEMA_VERSION,
          scenes: [
            {
              id: "missing-picture",
              anchor: {
                kind: "words",
                sourceId: source.id,
                transcriptVersion: 1,
                startWordId: "w0",
                endWordId: "w2",
              },
              visual: "generated-image",
              layer: "full-frame",
              assetId,
            },
          ],
        }),
      );
      probeMedia.mockResolvedValue({
        durationSeconds: 10,
        streams: [
          { kind: "video", width: 1280, height: 720, frameRate: 30 },
          { kind: "audio" },
        ],
      });
      create.mockResolvedValue({ id: "job-cover-warning" });
      emulateFfmpeg();
      const res = response();
      await handler(request(bodyOf(project, { outputPath: outputPath(project) })), res);
      expect(res.statusCode, JSON.stringify(res.body)).toBe(202);
      await waitForExportJob();
      expect(jobResults.current).toMatchObject({
        warnings: [`The scene picture ${assetId} is missing. A text card is shown instead.`],
      });
    } finally {
      project.cleanup();
    }
  });

  it("answers with the job id while a generated export render is pending", async () => {
    const project = projectWithWords(WORDS);
    let releaseRender!: () => void;
    let renderEntered!: () => void;
    const heldRender = new Promise<void>((resolve) => {
      releaseRender = resolve;
    });
    const entered = new Promise<void>((resolve) => {
      renderEntered = resolve;
    });
    try {
      vi.stubEnv("SPEECH_PROVIDER", "fake");
      punchForExport(project, { cover: "keep-picture" });
      probeMedia.mockResolvedValue({
        durationSeconds: 10,
        streams: [
          { kind: "video", width: 1280, height: 720, frameRate: 30 },
          { kind: "audio" },
        ],
      });
      create.mockResolvedValue({ id: "job-pending" });
      mkdirSync(path.dirname(outputPath(project)), { recursive: true });
      jobResults.current = undefined;
      spawnProcess.mockImplementation(async (_file: string, args: string[]) => {
        renderEntered();
        await heldRender;
        const output = args.at(-1);
        if (output !== undefined) {
          const { writeFile } = await import("node:fs/promises");
          await writeFile(output, "x");
        }
      });

      const res = response();
      const requestPromise = handler(
        request(bodyOf(project, { outputPath: outputPath(project) })),
        res,
      );
      await entered;
      await requestPromise;
      expect(res.statusCode).toBe(202);
      expect(res.body).toMatchObject({ id: "job-pending" });
      expect(spawnProcess).toHaveBeenCalled();
      releaseRender();
      await waitForExportJob();
    } finally {
      releaseRender();
      vi.unstubAllEnvs();
      project.cleanup();
    }
  });

  it("refuses an output path that resolves to a matched audio file", async () => {
    const project = projectWithWords(WORDS);
    try {
      const { assetId } = punchForExport(project, { cover: "keep-picture" });
      probeMedia.mockResolvedValue({
        durationSeconds: 10,
        streams: [
          { kind: "video", width: 1280, height: 720, frameRate: 30 },
          { kind: "audio" },
        ],
      });
      create.mockResolvedValue({ id: "job-alias" });

      const res = response();
      await handler(
        request(
          bodyOf(project, {
            outputPath: path.join(project.root, "assets", "speech", `${assetId}.wav`),
          }),
        ),
        res,
      );

      expect(res.statusCode).toBe(400);
      expect(create).not.toHaveBeenCalled();
    } finally {
      project.cleanup();
    }
  });

  it("renders a 0.3 s clip with its planned frame count", async () => {
    const project = projectWithWords(WORDS);
    try {
      punchForExport(project, { cover: "keep-picture", assetSeconds: 0.3 });
      probeMedia.mockResolvedValueOnce({
        durationSeconds: 10,
        streams: [
          { kind: "video", width: 1280, height: 720, frameRate: 30 },
          { kind: "audio" },
        ],
      });
      probeMedia.mockResolvedValue({ durationSeconds: 9.3, streams: [] });
      create.mockResolvedValue({ id: "job-short" });
      emulateFfmpeg();

      const res = response();
      await handler(request(bodyOf(project, { outputPath: outputPath(project) })), res);

      expect(res.statusCode).toBe(202);
      await waitForExportJob();
      const generated = spawnCalls().filter((args) =>
        args.some((arg) => arg.includes("assets/speech")),
      );
      expect(generated).toHaveLength(1);
      const frames = generated[0]![generated[0]!.indexOf("-frames:v") + 1];
      expect(frames).toBe("9");
    } finally {
      project.cleanup();
    }
  });
});

describe("POST /api/export cover clamp", () => {
  it("clamps the keep-picture cover to the probed video length, not the state length", async () => {
    const project = projectWithWords(WORDS);
    try {
      vi.stubEnv("SPEECH_PROVIDER", "fake");
      const { assetId } = ((): { assetId: string } => {
        const duration = 1;
        const bytes = Buffer.from("matched-bytes");
        const id = createHash("sha256").update(bytes).digest("hex");
        mkdirSync(path.join(project.root, "assets", "speech"), { recursive: true });
        writeFileSync(path.join(project.root, "assets", "speech", `${id}.wav`), bytes);
        const raw = openSpeechDatabase(project.root);
        try {
          raw
            .prepare(
              `INSERT INTO speech_assets
                 (asset_id, provider, kind, path, media_type, duration_seconds, sample_rate,
                  channels, created_at)
               VALUES (?, 'fake', 'matched', ?, 'audio/wav', ?, 48000, 2, ?)`,
            )
            .run(id, `assets/speech/${id}.wav`, duration, new Date().toISOString());
        } finally {
          raw.close();
        }
        const clipId = viewOf(project);
        if (clipId === undefined) throw new Error("no clip");
        edit(project, {
          kind: "punchIn",
          targets: [{ itemId: clipId, inSeconds: 1, outSeconds: 2 }],
          assetId: id,
          heardId: "heard-1",
          transcriptVersion: 1,
          heardSettingsHash: "hash",
          text: "fixed",
          cover: "keep-picture",
          assetDurationSeconds: duration,
          words: [{ id: "x", text: "fixed", start: 0.1, end: duration - 0.1 }],
          coverSourceSeconds: 8,
          providerAssetId: "p".repeat(64),
        });
        return { assetId: id };
      })();
      probeMedia.mockResolvedValue({
        durationSeconds: 10,
        streams: [
          { kind: "video", width: 1280, height: 720, frameRate: 30, durationSeconds: 6 },
          { kind: "audio" },
        ],
      });
      create.mockResolvedValue({ id: "job-clamp" });
      const { writeFile } = await import("node:fs/promises");
      spawnProcess.mockImplementation(async (_file: string, args: string[]) => {
        const output = args[args.length - 1];
        if (output !== undefined) {
          mkdirSync(path.dirname(output), { recursive: true });
          await writeFile(output, "x");
        }
      });

      const res = response();
      await handler(request(bodyOf(project, { outputPath: outputPath(project) })), res);

      expect(res.statusCode).toBe(202);
      await waitForExportJob();
      const generated = (spawnProcess.mock.calls as unknown as [string, string[]][])
        .map(([, args]) => args)
        .filter((args) => args.includes(`${project.root}/assets/speech/${assetId}.wav`));
      expect(generated).toHaveLength(1);
      const filter = generated[0]![generated[0]!.indexOf("-filter_complex") + 1]!;
      // The cover clamps to the probed 6 s (not the state 10 s), then the
      // last-frame rule pulls the start onto the last frame at 30 fps.
      expect(filter).toContain("[0:v]trim=start=5.966666");
      expect(filter).not.toContain("start=8.000000");
    } finally {
      project.cleanup();
    }
  });
});
