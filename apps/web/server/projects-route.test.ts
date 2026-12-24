import { mkdtemp, rm } from "node:fs/promises";
import { EventEmitter } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import handler from "../pages/api/projects";
import { MAX_JSON_BYTES } from "./http";

const parents: string[] = [];

afterEach(async () => {
  await Promise.all(parents.map((parent) => rm(parent, { recursive: true, force: true })));
  parents.length = 0;
});

async function tempRoot(): Promise<string> {
  const parent = await mkdtemp(path.join(process.env.TMPDIR ?? os.tmpdir(), "verbal-projects-"));
  parents.push(parent);
  return path.join(parent, "project");
}

function request(method: string, url: string, body?: unknown): IncomingMessage {
  const request = new EventEmitter() as IncomingMessage & { body?: unknown };
  request.method = method;
  request.headers = { host: "127.0.0.1" };
  request.url = url;
  request.body = body;
  return request;
}

function streamRequest(
  method: string,
  url: string,
  text: string,
  headers: Record<string, string> = {},
): IncomingMessage {
  const request = new EventEmitter() as IncomingMessage;
  request.method = method;
  request.headers = { host: "127.0.0.1", ...headers };
  request.url = url;
  (request as unknown as AsyncIterable<Buffer>)[Symbol.asyncIterator] = async function* () {
    yield Buffer.from(text);
  };
  return request;
}

function response(): ServerResponse & { statusCode?: number; body?: unknown } {
  const result = {
    statusCode: undefined as number | undefined,
    body: undefined as unknown,
    setHeader() {
      return result;
    },
    end(body?: string) {
      if (typeof body === "string") result.body = JSON.parse(body);
    },
  };
  return result as unknown as ServerResponse & { statusCode?: number; body?: unknown };
}

async function createProject(root: string): Promise<void> {
  const res = response();
  await handler(request("POST", "/api/projects", { root, name: "Demo" }), res);
  expect(res.statusCode).toBe(201);
}

describe("project language route", () => {
  it("returns the stored language on GET", async () => {
    const root = await tempRoot();
    await createProject(root);

    const res = response();
    await handler(request("GET", `/api/projects?root=${encodeURIComponent(root)}`), res);

    expect(res.statusCode).toBe(200);
    expect(res.body).toMatchObject({ language: "auto" });
  });

  it("sets the language on PATCH and returns it on the next GET", async () => {
    const root = await tempRoot();
    await createProject(root);

    const patched = response();
    await handler(request("PATCH", "/api/projects", { root, language: "th" }), patched);
    expect(patched.statusCode).toBe(200);
    expect(patched.body).toEqual({ language: "th" });

    const opened = response();
    await handler(request("GET", `/api/projects?root=${encodeURIComponent(root)}`), opened);
    expect(opened.body).toMatchObject({ language: "th" });
  });

  it("refuses an unknown language with one sentence", async () => {
    const root = await tempRoot();
    await createProject(root);

    const res = response();
    await handler(request("PATCH", "/api/projects", { root, language: "fr" }), res);

    expect(res.statusCode).toBe(400);
    expect(res.body).toEqual({ error: "language must be th, en or auto" });
  });

  it("returns a JSON 400 for invalid JSON", async () => {
    const res = response();

    await handler(streamRequest("PATCH", "/api/projects", "{not json"), res);

    expect(res.statusCode).toBe(400);
    expect(res.body).toMatchObject({ error: expect.any(String) });
  });

  it("returns a JSON 413 for a body above the limit", async () => {
    const root = await tempRoot();
    await createProject(root);
    const res = response();

    await handler(
      streamRequest("PATCH", "/api/projects", "", {
        "content-length": String(MAX_JSON_BYTES + 1),
      }),
      res,
    );

    expect(res.statusCode).toBe(413);
    expect(res.body).toMatchObject({ error: expect.any(String) });
  });
});
