import { EventEmitter } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { ProjectDb } from "@verbal/core/project-db";
import handler from "../pages/api/takes/cards";
import { makeTestProject, type TestProject } from "./test-project";

const projects: TestProject[] = [];

afterEach(() => {
  while (projects.length > 0) projects.pop()!.cleanup();
});

function request(
  body: unknown,
  method = "POST",
  url = "/api/takes/cards",
): IncomingMessage {
  const result = new EventEmitter() as IncomingMessage;
  result.method = method;
  result.url = url;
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

/** A project with one take that has no draft transcript yet. */
function projectWithTake(): { project: TestProject; takeId: string } {
  const project = makeTestProject({ media: { fileName: "clip.mp4", durationSeconds: 10 } });
  projects.push(project);
  const takeId = "take-1";
  const db = project.open();
  try {
    db.recordTakeUpload({
      take: {
        id: takeId,
        uploadPath: "takes/take-1.webm",
        scriptJson: '[{"beatId":"b0","text":"Hello there."}]',
        language: "en",
        recordedSeconds: 10,
      },
      markers: [{ seq: 0, kind: "start", beatId: "b0", attempt: 1, recordedSeconds: 0 }],
    });
    db.completeStep(takeId, { step: "normalized", normalizedPath: "takes/take-1.mp4" });
    db.completeStep(takeId, { step: "registered", sourceId: project.sourceId! });
  } finally {
    db.close();
  }
  return { project, takeId };
}

describe("GET and POST /api/takes/cards", () => {
  it("answers 200 with the cards of a take", async () => {
    const { project, takeId } = projectWithTake();
    const res = response();

    await handler(
      request(undefined, "GET", `/api/takes/cards?root=${encodeURIComponent(project.root)}&takeId=${takeId}`),
      res,
    );

    expect(res.statusCode).toBe(200);
    expect(res.body).toEqual({
      takeId,
      sourceId: project.sourceId,
      sequenceId: project.sequenceId,
      revision: 0,
      language: null,
      transcriptVersion: null,
      cards: [],
    });
    const db = ProjectDb.open(project.root);
    expect(db.take(takeId)).not.toBeNull();
    db.close();
  });

  it("refuses a malformed or relative request", async () => {
    const { project, takeId } = projectWithTake();

    const relative = response();
    await handler(request(undefined, "GET", "/api/takes/cards?root=relative&takeId=take-1"), relative);
    expect(relative.statusCode).toBe(400);

    const badTake = response();
    await handler(
      request(undefined, "GET", `/api/takes/cards?root=${encodeURIComponent(project.root)}&takeId=Bad Id!`),
      badTake,
    );
    expect(badTake.statusCode).toBe(400);

    const badCard = response();
    await handler(request({ root: project.root, takeId, scriptRevision: "rev", beatId: "" }), badCard);
    expect(badCard.statusCode).toBe(400);
  });

  it("answers 409 for a Keep with a stale revision", async () => {
    const { project, takeId } = projectWithTake();
    const res = response();

    await handler(
      request({
        root: project.root,
        takeId,
        scriptRevision: "rev-1",
        beatId: "b0",
        sequenceId: project.sequenceId,
        expectedRevision: 5,
      }),
      res,
    );

    expect(res.statusCode).toBe(409);
    expect(res.body).toEqual({ code: "stale-revision", revision: 0 });
  });

  it("answers 405 for a method it does not serve", async () => {
    const { project, takeId } = projectWithTake();
    const res = response();

    await handler(request({ root: project.root, takeId }, "DELETE"), res);

    expect(res.statusCode).toBe(405);
  });
});
