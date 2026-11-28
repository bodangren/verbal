import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import takeTranscriptHandler from "../pages/api/take-transcript";
import type { IncomingMessage, ServerResponse } from "node:http";
import { EventEmitter } from "node:events";

const parents: string[] = [];

afterEach(async () => {
  await Promise.all(parents.map((parent) => rm(parent, { recursive: true, force: true })));
  parents.length = 0;
});

/** A folder with `project.json` only. */
async function oldFolder(): Promise<string> {
  const parent = await mkdtemp(path.join(process.env.TMPDIR ?? os.tmpdir(), "verbal-ttr-old-"));
  parents.push(parent);
  const root = path.join(parent, "old");
  await mkdir(root, { recursive: true });
  await writeFile(
    path.join(root, "project.json"),
    JSON.stringify({
      schemaVersion: 1,
      id: "old-1",
      name: "Old",
      createdAt: "2026-01-01T00:00:00.000Z",
    }),
  );
  return root;
}

function request(method: string, body: unknown): IncomingMessage {
  const request = new EventEmitter() as IncomingMessage;
  request.method = method;
  request.headers = {};
  (request as unknown as AsyncIterable<Buffer>)[Symbol.asyncIterator] = async function* () {
    yield Buffer.from(JSON.stringify(body));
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

describe("POST /api/take-transcript project guard", () => {
  it("answers 410 and starts no job on an old folder", async () => {
    const root = await oldFolder();
    const res = response();

    await takeTranscriptHandler(request("POST", { root, takeId: "take-1" }), res);

    expect(res.statusCode).toBe(410);
    expect((res.body as { code?: string }).code).toBe("old-project");
    expect(existsSync(path.join(root, "takes"))).toBe(false);
  });

  it("answers 404 on a folder with no project", async () => {
    const parent = await mkdtemp(path.join(process.env.TMPDIR ?? os.tmpdir(), "verbal-ttr-missing-"));
    parents.push(parent);
    const root = path.join(parent, "empty");
    await mkdir(root, { recursive: true });
    const res = response();

    await takeTranscriptHandler(request("POST", { root, takeId: "take-1" }), res);

    expect(res.statusCode).toBe(404);
  });
});
