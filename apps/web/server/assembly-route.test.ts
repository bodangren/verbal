import { EventEmitter } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import { mkdir, mkdtemp, rm, stat as statFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { nodeFileSystem, openProject } from "@verbal/core";
import { ProjectDb } from "@verbal/core/project-db";
import { makeTestProject } from "./test-project";

const { runAssemblyJob, getJobRegistry, readTakeTranscript } = vi.hoisted(() => ({
  runAssemblyJob: vi.fn(),
  getJobRegistry: vi.fn(),
  readTakeTranscript: vi.fn(),
}));

vi.mock("./assembly-job", () => ({ runAssemblyJob }));
vi.mock("./registry", () => ({ getJobRegistry }));
vi.mock("./take-transcript", () => ({ readTakeTranscript }));
vi.mock("./script-api", () => ({
  createScriptApi: () => ({ read: async () => "Hello world. This is a test." }),
}));
vi.mock("./capture-spawn", () => ({ spawnCapture: vi.fn() }));
vi.mock("./project-sources", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./project-sources")>();
  return {
    ...actual,
    registerProjectMedia: (
      root: string,
      mediaPath: string,
      options: RegisterProjectMediaOptions,
    ) =>
      actual.registerProjectMedia(root, mediaPath, {
        ...options,
        probe: async () => ({ durationSeconds: 3.2, hasVideo: true, hasAudio: true }),
      }),
  };
});

import handler from "../pages/api/assembly";
import type { RegisterProjectMediaOptions } from "./project-sources";

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })));
  roots.length = 0;
  vi.clearAllMocks();
});

async function setup() {
  const parent = await mkdtemp(path.join(process.env.TMPDIR ?? os.tmpdir(), "verbal-assembly-route-"));
  roots.push(parent);
  const project = makeTestProject({ parent });
  getJobRegistry.mockResolvedValue({ create: async () => ({ id: "job-1" }) });
  readTakeTranscript.mockResolvedValue({
    words: [
      { text: "hello", start: 0, end: 0.5 },
      { text: "world", start: 0.5, end: 1 },
      { text: "this", start: 1.5, end: 2 },
      { text: "is", start: 2, end: 2.5 },
      { text: "a", start: 2.5, end: 2.8 },
      { text: "test", start: 2.8, end: 3.2 },
    ],
  });
  runAssemblyJob.mockImplementation(
    async (
      _deps: unknown,
      input: { outputPath: string; onOutput?: (outputPath: string) => Promise<void> },
    ) => {
      await writeFile(input.outputPath, "cut");
      await input.onOutput?.(input.outputPath);
    },
  );
  return { root: project.root };
}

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
  const result: {
    statusCode?: number;
    body?: unknown;
    writeHead(status: number): unknown;
    setHeader(): unknown;
    end(body: string): void;
  } = {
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

describe("POST /api/assembly media registration", () => {
  it("records the assembled cut as a new active source", async () => {
    const { root } = await setup();
    const res = response();

    await handler(request({ root, takeId: "take-1", render: true }), res);

    expect(res.statusCode).toBe(202);
    await new Promise((resolve) => setTimeout(resolve, 20));

    const opened = await openProject(nodeFileSystem, root);
    expect(opened.media?.assetPath).toMatch(/^assets\/sources\/[0-9a-f]{64}\.mp4$/);

    const db = ProjectDb.open(root);
    try {
      const active = db.activeSource();
      expect(active?.mode).toBe("copy");
      expect(active?.durationSeconds).toBe(3.2);
      expect(active?.hasVideo).toBe(true);
      expect(db.view().items).toHaveLength(1);
    } finally {
      db.close();
    }

    // The rendered file stays: it is a user file, not a temporary.
    expect(await statFile(path.join(root, "assets", "assembled-job-1.mp4"))).toBeDefined();
  });

  it("answers 410 and writes nothing on an old folder", async () => {
    const parent = await mkdtemp(path.join(process.env.TMPDIR ?? os.tmpdir(), "verbal-assembly-old-"));
    const root = path.join(parent, "old");
    await mkdir(root, { recursive: true });
    await writeFile(path.join(root, "project.json"), "{}");
    try {
      const res = response();

      await handler(request({ root, takeId: "take-1", render: true }), res);

      expect(res.statusCode).toBe(410);
      expect((res.body as { code?: string }).code).toBe("old-project");
      expect(await statFile(path.join(root, "assets")).catch(() => null)).toBeNull();
    } finally {
      await rm(parent, { recursive: true, force: true });
    }
  });
});
