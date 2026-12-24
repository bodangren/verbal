import { EventEmitter } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createHash } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ProjectDb } from "@verbal/core/project-db";
import { makeTestProject, type TestProject } from "./test-project";

const { retryDraft, getJobRegistry, createDraftJobDeps } = vi.hoisted(() => ({
  retryDraft: vi.fn(),
  getJobRegistry: vi.fn(),
  createDraftJobDeps: vi.fn(),
}));

vi.mock("./draft-job", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./draft-job")>();
  return { ...actual, retryDraft, createDraftJobDeps };
});
vi.mock("./registry", () => ({ getJobRegistry }));
vi.mock("./project-sources", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./project-sources")>();
  return {
    ...actual,
    registerProjectMedia: (
      root: string,
      mediaPath: string,
      options: Parameters<typeof actual.registerProjectMedia>[2],
    ) =>
      actual.registerProjectMedia(root, mediaPath, {
        ...options,
        probe: async () => ({ durationSeconds: 5, hasVideo: true, hasAudio: true }),
      }),
  };
});

import handler from "../pages/api/takes/retry";

const projects: TestProject[] = [];

afterEach(() => {
  for (const project of projects) project.cleanup();
  projects.length = 0;
  vi.clearAllMocks();
});

function request(body: unknown, method = "POST"): IncomingMessage {
  const result = new EventEmitter() as IncomingMessage;
  result.method = method;
  result.headers = { host: "127.0.0.1" };
  (result as unknown as AsyncIterable<Buffer>)[Symbol.asyncIterator] = async function* () {
    yield Buffer.from(JSON.stringify(body));
  };
  return result;
}

function response(): ServerResponse & { statusCode?: number; body?: unknown } {
  const result: {
    statusCode?: number;
    body?: unknown;
    setHeader(): unknown;
    end(body?: string): void;
  } = {
    setHeader() {
      return result;
    },
    end(body?: string) {
      result.body = body === undefined ? undefined : JSON.parse(body);
    },
  };
  return result as unknown as ServerResponse & { statusCode?: number; body?: unknown };
}

function setup(): TestProject {
  const project = makeTestProject({ media: { fileName: "clip.mp4" } });
  projects.push(project);
  const registry = { create: vi.fn(), start: vi.fn() };
  getJobRegistry.mockResolvedValue(registry);
  createDraftJobDeps.mockReturnValue({ registry, draft: "deps" });
  retryDraft.mockResolvedValue({ id: "job-2" });
  return project;
}

describe("POST /api/takes/retry", () => {
  it("answers 202 and starts retryDraft for an existing take", async () => {
    const project = setup();
    const res = response();

    await handler(request({ root: project.root, takeId: "take-1", action: "retry" }), res);

    expect(res.statusCode).toBe(202);
    expect(res.body).toMatchObject({ id: "job-2" });
    expect(createDraftJobDeps).toHaveBeenCalledWith(
      expect.objectContaining({ registry: expect.any(Object) }),
    );
    expect(retryDraft).toHaveBeenCalledWith(
      { registry: expect.any(Object), draft: "deps" },
      project.root,
      "take-1",
    );
  });

  it("refuses a relative root and a malformed take id", async () => {
    const project = setup();

    const badRoot = response();
    await handler(request({ root: "relative", takeId: "take-1", action: "retry" }), badRoot);
    expect(badRoot.statusCode).toBe(400);

    const badTake = response();
    await handler(request({ root: project.root, takeId: "Bad Id!", action: "retry" }), badTake);
    expect(badTake.statusCode).toBe(400);
    expect(retryDraft).not.toHaveBeenCalled();
  });

  it("refuses an unknown action", async () => {
    const project = setup();
    const res = response();

    await handler(request({ root: project.root, takeId: "take-1", action: "delete" }), res);

    expect(res.statusCode).toBe(400);
    expect(retryDraft).not.toHaveBeenCalled();
  });

  it("refuses a method the route does not serve", async () => {
    setup();
    const res = response();

    await handler(request({}, "GET"), res);

    expect(res.statusCode).toBe(405);
  });

  it("activates the take's source for the open action", async () => {
    const project = setup();
    const bytes = Buffer.from("second-source");
    const hash = createHash("sha256").update(bytes).digest("hex");
    const relative = path.posix.join("assets", "sources", `${hash}.mp4`);
    mkdirSync(path.join(project.root, path.dirname(relative)), { recursive: true });
    writeFileSync(path.join(project.root, relative), bytes);
    const db = project.open();
    db.addSource({
      contentHash: hash,
      path: relative,
      mode: "copy",
      sizeBytes: bytes.length,
      mtimeMs: 0,
      durationSeconds: 5,
      hasVideo: true,
      hasAudio: true,
    });
    db.recordTakeUpload({
      take: {
        id: "take-open",
        uploadPath: "takes/take-open.upload",
        scriptJson: '[{"beatId":"b0","text":"Hello"}]',
        language: "auto",
        recordedSeconds: 1,
      },
      markers: [],
    });
    db.completeStep("take-open", {
      step: "normalized",
      normalizedPath: "takes/take-open.mp4",
    });
    db.completeStep("take-open", { step: "registered", sourceId: project.sourceId! });
    expect(db.project().activeSourceId).not.toBe(project.sourceId);
    const activeBefore = db.project().activeSourceId;
    db.close();

    const res = response();
    await handler(request({
      root: project.root,
      takeId: "take-open",
      action: "open",
      expectedActiveSourceId: activeBefore,
    }), res);

    expect(res.statusCode).toBe(200);
    expect(res.body).toMatchObject({ sourceId: project.sourceId });
    const after = ProjectDb.open(project.root);
    expect(after.project().activeSourceId).toBe(project.sourceId);
    expect(after.source(project.sourceId!)).not.toBeNull();
    after.close();
    expect(retryDraft).not.toHaveBeenCalled();
  });

  it("refuses the open action when the active source changed", async () => {
    const project = setup();
    const db = project.open();
    db.recordTakeUpload({
      take: {
        id: "take-open",
        uploadPath: "takes/take-open.upload",
        scriptJson: '[{"beatId":"b0","text":"Hello"}]',
        language: "auto",
        recordedSeconds: 1,
      },
      markers: [],
    });
    db.completeStep("take-open", {
      step: "normalized",
      normalizedPath: "takes/take-open.mp4",
    });
    db.completeStep("take-open", { step: "registered", sourceId: project.sourceId! });
    const hash = "b".repeat(64);
    const second = db.addSource({
      contentHash: hash,
      path: `assets/sources/${hash}.mp4`,
      mode: "copy",
      sizeBytes: 1,
      mtimeMs: 0,
      durationSeconds: 5,
      hasVideo: true,
      hasAudio: true,
    });
    expect(db.project().activeSourceId).toBe(second.source.id);
    db.close();

    const res = response();
    await handler(request({
      root: project.root,
      takeId: "take-open",
      action: "open",
      expectedActiveSourceId: project.sourceId,
    }), res);

    expect(res.statusCode).toBe(409);
    expect(res.body).toMatchObject({ error: expect.stringMatching(/changed/i) });
    const after = ProjectDb.open(project.root);
    try {
      expect(after.project().activeSourceId).toBe(second.source.id);
    } finally {
      after.close();
    }
    expect(retryDraft).not.toHaveBeenCalled();
  });

  it("opens a take whose source file is gone without registering anything", async () => {
    const project = setup();
    const db = project.open();
    db.recordTakeUpload({
      take: {
        id: "take-open",
        uploadPath: "takes/take-open.upload",
        scriptJson: '[{"beatId":"b0","text":"Hello"}]',
        language: "auto",
        recordedSeconds: 1,
      },
      markers: [],
    });
    db.completeStep("take-open", {
      step: "normalized",
      normalizedPath: "takes/take-open.mp4",
    });
    db.completeStep("take-open", { step: "registered", sourceId: project.sourceId! });
    const takesBefore = db.listTakes().length;
    db.close();
    rmSync(path.join(project.root, "assets", "sources"), { recursive: true, force: true });

    const res = response();
    await handler(request({ root: project.root, takeId: "take-open", action: "open" }), res);

    expect(res.statusCode).toBe(200);
    expect(res.body).toMatchObject({ sourceId: project.sourceId });
    const after = ProjectDb.open(project.root);
    try {
      expect(after.project().activeSourceId).toBe(project.sourceId);
      expect(after.source(project.sourceId!)).not.toBeNull();
      expect(after.listTakes()).toHaveLength(takesBefore);
    } finally {
      after.close();
    }
  });
});
