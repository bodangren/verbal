import { EventEmitter } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const { startPlaybackRender, create } = vi.hoisted(() => ({
  startPlaybackRender: vi.fn(),
  create: vi.fn(async () => ({ id: "job-1" })),
}));

vi.mock("./playback", () => ({ startPlaybackRender }));
vi.mock("./registry", () => ({ getJobRegistry: async () => ({ create }) }));
vi.mock("@verbal/media", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@verbal/media")>();
  return { ...actual, spawnProcess: vi.fn() };
});

import { spawnProcess } from "@verbal/media";
import handler from "../pages/api/media/playback";
import { makeTestProject } from "./test-project";

function postRequest(body: unknown, url = "/api/media/playback"): IncomingMessage {
  const request = new EventEmitter() as IncomingMessage;
  request.method = "POST";
  request.url = url;
  request.headers = { host: "127.0.0.1" };
  (request as unknown as AsyncIterable<Buffer>)[Symbol.asyncIterator] = async function* () {
    yield Buffer.from(JSON.stringify(body));
  };
  return request;
}

function getRequest(url: string): IncomingMessage {
  const request = new EventEmitter() as IncomingMessage;
  request.method = "GET";
  request.url = url;
  request.headers = { host: "127.0.0.1" };
  return request;
}

type Captured = {
  res: ServerResponse & { statusCode?: number; body: Buffer[]; headers: Record<string, string> };
};

function response(): Captured {
  const chunks: Buffer[] = [];
  const headers: Record<string, string> = {};
  const emitter = new EventEmitter();
  const res = {
    writeHead(status: number) {
      res.statusCode = status;
      return res;
    },
    setHeader(name: string, value: string) {
      headers[name.toLowerCase()] = value;
    },
    write(chunk: Buffer) {
      chunks.push(Buffer.from(chunk));
      return true;
    },
    end(chunk?: Buffer) {
      if (chunk !== undefined) chunks.push(Buffer.from(chunk));
      emitter.emit("finish");
      return res;
    },
    on: emitter.on.bind(emitter),
    once: emitter.once.bind(emitter),
    emit: emitter.emit.bind(emitter),
    removeListener: emitter.removeListener.bind(emitter),
    destroy() {
      emitter.emit("close");
    },
  } as unknown as Captured["res"];
  res.body = chunks;
  res.headers = headers;
  return { res };
}

function jsonResponse(): ServerResponse & { statusCode?: number; body?: unknown } {
  const result: { statusCode?: number; body?: unknown; writeHead(s: number): unknown; setHeader(): unknown; end(b: string): void } = {
    writeHead(status: number) {
      result.statusCode = status;
      return result;
    },
    setHeader() {
      return result;
    },
    end(body: string) {
      try {
        result.body = JSON.parse(body);
      } catch {
        result.body = body;
      }
    },
  };
  return result as unknown as ServerResponse & { statusCode?: number; body?: unknown };
}

afterEach(() => {
  vi.clearAllMocks();
});

describe("POST /api/media/playback", () => {
  it("starts a play-edit job without spawning in the handler", async () => {
    startPlaybackRender.mockResolvedValue({
      status: 202,
      body: { jobId: "job-1", playbackId: "a".repeat(64) },
    });
    const res = jsonResponse();

    await handler(
      postRequest({ root: "/p", sequenceId: "seq_1", revision: 3 }),
      res,
    );

    expect(res.statusCode).toBe(202);
    expect(res.body).toEqual({ jobId: "job-1", playbackId: "a".repeat(64) });
    expect(startPlaybackRender).toHaveBeenCalledTimes(1);
    expect(startPlaybackRender.mock.calls[0]?.[1]).toEqual({
      root: "/p",
      sequenceId: "seq_1",
      revision: 3,
    });
    expect(spawnProcess).not.toHaveBeenCalled();
  });

  it("answers a missing matched asset with the one sentence", async () => {
    startPlaybackRender.mockResolvedValue({
      status: 409,
      body: {
        code: "asset-missing",
        error: "The generated clip in op-1:2 is missing. Undo the punch-in.",
        itemId: "op-1:2",
      },
    });
    const res = jsonResponse();

    await handler(
      postRequest({ root: "/p", sequenceId: "seq_1", revision: 3 }),
      res,
    );

    expect(res.statusCode).toBe(409);
    expect(res.body).toEqual({
      code: "asset-missing",
      error: "The generated clip in op-1:2 is missing. Undo the punch-in.",
      itemId: "op-1:2",
    });
  });
});

describe("GET /api/media/playback", () => {
  it("streams a cached play-edit", async () => {
    const project = makeTestProject({ media: { fileName: "take.mp4", durationSeconds: 4 } });
    try {
      const dir = path.join(project.root, "cache", "playback");
      mkdirSync(dir, { recursive: true });
      const id = "b".repeat(64);
      writeFileSync(path.join(dir, `${id}.mp4`), Buffer.from("playback bytes"));
      const { res } = response();
      const done = new Promise<void>((resolve) => res.on("finish", () => resolve()));
      await handler(
        getRequest(`/api/media/playback?root=${encodeURIComponent(project.root)}&id=${id}`),
        res,
      );
      await done;
      expect(res.statusCode).toBe(200);
      expect(Buffer.concat(res.body).toString()).toBe("playback bytes");
    } finally {
      project.cleanup();
    }
  });

  it("answers 404 for an unknown playback", async () => {
    const project = makeTestProject({ media: { fileName: "take.mp4", durationSeconds: 4 } });
    try {
      const res = jsonResponse();
      await handler(
        getRequest(
          `/api/media/playback?root=${encodeURIComponent(project.root)}&id=${"c".repeat(64)}`,
        ),
        res,
      );
      expect(res.statusCode).toBe(404);
      expect(res.body).toEqual({
        code: "unknown-playback",
        error: "unknown playback",
      });
    } finally {
      project.cleanup();
    }
  });
});
