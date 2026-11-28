import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { IncomingMessage, ServerResponse } from "node:http";
import { OLD_PROJECT_MESSAGE } from "@verbal/core/project-db";
import handler from "../pages/api/transcript";
import { makeTestProject, sampleWords, type TestProject } from "./test-project";

const cleanups: Array<() => void> = [];

function track(project: TestProject): TestProject {
  cleanups.push(project.cleanup);
  return project;
}

function trackFolder(parent: string): string {
  cleanups.push(() => rmSync(parent, { recursive: true, force: true }));
  return parent;
}

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
});

function getRequest(root: string): IncomingMessage {
  const request = new EventEmitter() as IncomingMessage;
  request.method = "GET";
  request.url = `/api/transcript?root=${encodeURIComponent(root)}`;
  request.headers = {};
  return request;
}

function putRequest(body: unknown): IncomingMessage {
  const request = new EventEmitter() as IncomingMessage;
  request.method = "PUT";
  request.url = "/api/transcript";
  request.headers = {};
  (request as unknown as AsyncIterable<Buffer>)[Symbol.asyncIterator] = async function* () {
    yield Buffer.from(JSON.stringify(body));
  };
  return request;
}

function requestFor(method: string): IncomingMessage {
  const request = new EventEmitter() as IncomingMessage;
  request.method = method;
  request.url = "/api/transcript";
  request.headers = {};
  return request;
}

function response(): ServerResponse & { statusCode?: number; body?: unknown } {
  const result: { statusCode?: number; body?: unknown; setHeader(): unknown; end(body?: string): void } = {
    setHeader() {
      return result;
    },
    end(body?: string) {
      if (typeof body === "string") result.body = JSON.parse(body);
    },
  };
  return result as unknown as ServerResponse & { statusCode?: number; body?: unknown };
}

describe("GET /api/transcript", () => {
  it("returns the adapter view of the active source", async () => {
    const project = track(
      makeTestProject({
        media: { fileName: "clip.mp4", durationSeconds: 5 },
        words: sampleWords(["hello", "world"]),
      }),
    );
    const res = response();

    await handler(getRequest(project.root), res);

    expect(res.statusCode).toBe(200);
    const body = res.body as { words: { text: string }[]; removedWordIds: string[] };
    expect(body.words.map((word) => word.text)).toEqual(["hello", "world"]);
    expect(body.removedWordIds).toEqual([]);
  });

  it("answers 404 when the project has no transcript", async () => {
    const project = track(makeTestProject({ media: { fileName: "clip.mp4" } }));
    const res = response();

    await handler(getRequest(project.root), res);

    expect(res.statusCode).toBe(404);
    expect(res.body).toEqual({ error: "no transcript" });
  });

  it("answers 410 for a folder with project.json only", async () => {
    const parent = mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), "verbal-transcript-old-"));
    trackFolder(parent);
    const root = path.join(parent, "old");
    mkdirSync(root, { recursive: true });
    writeFileSync(path.join(root, "project.json"), "{}");
    const res = response();

    await handler(getRequest(root), res);

    expect(res.statusCode).toBe(410);
    expect(res.body).toEqual({ code: "old-project", error: OLD_PROJECT_MESSAGE });
  });
});

describe("PUT /api/transcript", () => {
  it("answers 410 and points at the operations route", async () => {
    const project = track(
      makeTestProject({
        media: { fileName: "clip.mp4", durationSeconds: 5 },
        words: sampleWords(["hello"]),
      }),
    );
    const res = response();

    await handler(putRequest({ root: project.root, document: {} }), res);

    expect(res.statusCode).toBe(410);
    expect(res.body).toEqual({
      code: "edits-are-operations",
      error: "Edits are saved as operations. Reload the page.",
    });
  });
});

describe("other methods", () => {
  it("answers 405 for POST", async () => {
    track(makeTestProject());
    const res = response();

    await handler(requestFor("POST"), res);

    expect(res.statusCode).toBe(405);
  });
});
