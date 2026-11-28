import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import type { Operation, SourceWord } from "@verbal/sequence";
import { makeTestProject, type TestProject } from "./test-project";

const { runExport, create, probeMedia, realpath } = vi.hoisted(() => ({
  runExport: vi.fn(),
  create: vi.fn(),
  probeMedia: vi.fn(),
  realpath: vi.fn(async (path: string) => path),
}));

vi.mock("@verbal/media", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@verbal/media")>();
  return {
    ...actual,
    probeMedia,
    runCommand: vi.fn(),
    resolveExportDestination: async (
      source: string,
      destination: string,
      realpath: (path: string) => Promise<string>,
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
        throw new Error("outputPath must not be the source video");
      }
    },
    runExport,
  };
});
vi.mock("@verbal/media/presets", () => ({
  resolvePreset: () => ({ id: "default", codecs: {} }),
  withPresetExtension: (path: string) => path,
}));
vi.mock("node:fs/promises", () => ({ realpath }));
vi.mock("./registry", () => ({ getJobRegistry: async () => ({ create }) }));
vi.mock("./export-job", () => ({
  runExportJob: vi.fn(
    (
      _registry: unknown,
      _jobId: string,
      work: (report: () => void, signal: AbortSignal) => Promise<unknown>,
    ) => work(() => undefined, new AbortController().signal),
  ),
}));
vi.mock("./api-errors", () => ({
  failure: (error: Error) => ({
    status: error.message.startsWith("cannot check the export destination") ? 502 : 400,
    body: { error: error.message },
  }),
}));

import handler from "../pages/api/export";

function request(body: unknown): IncomingMessage {
  const request = new EventEmitter() as IncomingMessage;
  request.method = "POST";
  request.headers = {};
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

describe("POST /api/export destination safety", () => {
  afterEach(() => vi.clearAllMocks());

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
          projectRoot: project.root,
          outputPath: source.mode === "copy" ? path.join(project.root, source.path) : source.path,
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
      await handler(request({ projectRoot: project.root, outputPath: "/alias.mp4" }), res);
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
      await handler(request({ projectRoot: project.root, outputPath: "/cannot-check.mp4" }), res);
      expect(res.statusCode).toBe(400);
      expect(res.body).toEqual({ error: "cannot check the export destination: EACCES" });
      expect(create).not.toHaveBeenCalled();
    } finally {
      project.cleanup();
    }
  });
});

describe("POST /api/export timeline", () => {
  afterEach(() => vi.clearAllMocks());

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
      probeMedia.mockResolvedValue({
        durationSeconds: 3,
        streams: [
          { kind: "video", width: 1920, height: 1080, frameRate: 30 },
          { kind: "audio" },
        ],
      });
      create.mockResolvedValue({ id: "job-1" });

      const res = response();
      await handler(
        request({ projectRoot: project.root, outputPath: outputPath(project) }),
        res,
      );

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

  it("passes an inserted gap to the runner", async () => {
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
      await handler(
        request({ projectRoot: project.root, outputPath: outputPath(project) }),
        res,
      );

      expect(res.statusCode).toBe(202);
      expect(runExport).toHaveBeenCalledTimes(1);
      const input = runExport.mock.calls[0]?.[0] as {
        items: unknown[];
        video: { width: number; height: number; fps: number };
      };
      expect(input.items).toEqual([
        { kind: "video", startSeconds: 0, endSeconds: 1 },
        { kind: "silence", durationSeconds: 1.5 },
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
      await handler(
        request({ projectRoot: project.root, outputPath: outputPath(project) }),
        res,
      );

      expect(res.statusCode).toBe(202);
      const input = runExport.mock.calls[0]?.[0] as {
        video: { width: number; height: number; fps: number };
      };
      expect(input.video).toEqual({ width: 120, height: 160, fps: 25 });
    } finally {
      project.cleanup();
    }
  });

  it("extends an unedited transcript to the probed media duration", async () => {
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
      await handler(
        request({ projectRoot: project.root, outputPath: outputPath(project) }),
        res,
      );

      expect(res.statusCode).toBe(202);
      const input = runExport.mock.calls[0]?.[0] as { items: unknown[] };
      expect(input.items).toEqual([{ kind: "video", startSeconds: 0, endSeconds: 60 }]);
    } finally {
      project.cleanup();
    }
  });

  it("reads Thai and English words from the adapter view", async () => {
    const project = projectWithWords(
      [
        { id: "w0", text: "สวัสดี", start: 0, end: 1 },
        { id: "w1", text: "hello", start: 1, end: 2 },
      ],
      2,
    );
    try {
      probeMedia.mockResolvedValue({
        durationSeconds: 2,
        streams: [{ kind: "video", width: 320, height: 180, frameRate: 30 }],
      });
      create.mockResolvedValue({ id: "job-th" });

      const res = response();
      await handler(
        request({ projectRoot: project.root, outputPath: outputPath(project) }),
        res,
      );

      expect(res.statusCode).toBe(202);
      const db = project.open();
      try {
        expect(db.readTranscriptView()?.words.map((word) => word.text)).toEqual([
          "สวัสดี",
          "hello",
        ]);
      } finally {
        db.close();
      }
    } finally {
      project.cleanup();
    }
  });
});
