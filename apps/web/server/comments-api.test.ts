import { writeFileSync } from "node:fs";
import path from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import {
  COMMENTS_SCHEMA_VERSION,
  formatLink,
  parseLink,
  type Comment,
  type CommentsDocument,
  type Scene,
} from "@verbal/storyboard";
import type { SourceWord } from "@verbal/sequence";
import handler from "../pages/api/comments";
import { createCommentsApi } from "./comments-api";
import { makeTestProject, type TestProject } from "./test-project";

const api = createCommentsApi();

const WORDS: SourceWord[] = [
  { id: "w0", text: "one", start: 0, end: 0.9 },
  { id: "w1", text: "two", start: 1, end: 1.9 },
  { id: "w2", text: "three", start: 2, end: 2.9 },
  { id: "w3", text: "four", start: 3, end: 3.9 },
];

const SCENES: Scene[] = [
  {
    id: "s0",
    anchor: { kind: "words", sourceId: "", transcriptVersion: 0, startWordId: "w0", endWordId: "w0" },
    visual: "talk",
    layer: "full-frame",
  },
  {
    id: "s1",
    anchor: { kind: "words", sourceId: "", transcriptVersion: 0, startWordId: "w1", endWordId: "w1" },
    visual: "talk",
    layer: "full-frame",
  },
  {
    id: "s2",
    anchor: { kind: "words", sourceId: "", transcriptVersion: 0, startWordId: "w2", endWordId: "w3" },
    visual: "slide",
    layer: "speaker-inset",
    template: "title",
  },
];

const STAMP = "2026-11-30T00:00:00.000Z";
const projects: TestProject[] = [];

afterEach(() => {
  while (projects.length > 0) {
    projects.pop()?.cleanup();
  }
});

function makeProject(): TestProject {
  const project = makeTestProject({
    name: "Comments demo",
    media: { durationSeconds: 4 },
    words: WORDS,
  });
  projects.push(project);
  writeFileSync(
    path.join(project.root, "storyboard.json"),
    `${JSON.stringify({ schemaVersion: 1, scenes: SCENES }, null, 2)}\n`,
  );
  return project;
}

function writeComments(project: TestProject, value: unknown): void {
  writeFileSync(path.join(project.root, "comments.json"), JSON.stringify(value, null, 2));
}

function commentsDocument(comments: Comment[]): CommentsDocument {
  return { schemaVersion: COMMENTS_SCHEMA_VERSION, comments };
}

type CommentResult = {
  id: string;
  status: "resolved" | "unresolved";
  link: string;
  resolution: { sceneId?: string; brand?: string } | null;
  errorCode: string | null;
  error: string | null;
};

type CommentsResult = {
  schemaVersion: number;
  comments: CommentResult[];
};

function resultOf(result: { body: unknown }): CommentsResult {
  return result.body as CommentsResult;
}

function commentOf(result: CommentsResult, id: string): CommentResult {
  const found = result.comments.find((comment) => comment.id === id);
  if (found === undefined) {
    throw new Error(`missing comment ${id}`);
  }
  return found;
}

describe("GET /api/comments", () => {
  it("returns an empty list when comments.json is missing", async () => {
    const project = makeProject();

    const result = await api.get({ root: project.root });

    expect(result.status).toBe(200);
    expect(result.body).toEqual({
      schemaVersion: COMMENTS_SCHEMA_VERSION,
      comments: [],
    });
  });

  it("keeps an explicit error for a malformed document", async () => {
    const project = makeProject();
    writeFileSync(path.join(project.root, "comments.json"), "{not json");

    const result = await api.get({ root: project.root });

    expect(result.status).toBe(400);
    expect(result.body).toMatchObject({ error: expect.stringMatching(/JSON/i) });
  });

  it("keeps an explicit error for an invalid comments document", async () => {
    const project = makeProject();
    writeComments(project, { schemaVersion: COMMENTS_SCHEMA_VERSION, comments: "no" });

    const result = await api.get({ root: project.root });

    expect(result.status).toBe(400);
    expect(result.body).toMatchObject({
      error: expect.stringMatching(/comments must be an array/i),
    });
  });

  it("resolves time, scene and word anchors and keeps their canonical links", async () => {
    const project = makeProject();
    writeComments(
      project,
      commentsDocument([
        { id: "c1", text: "title", anchor: { kind: "time", seconds: 1 }, createdAt: STAMP },
        { id: "c2", text: "scene", anchor: { kind: "scene", sceneId: "s1" }, createdAt: STAMP },
        { id: "c3", text: "word", anchor: { kind: "word", wordId: "w2" }, createdAt: STAMP },
        {
          id: "c4",
          text: "marked",
          anchor: { kind: "scene", sceneId: "s0" },
          createdAt: STAMP,
          resolved: true,
        },
      ]),
    );

    const result = await api.get({ root: project.root });

    expect(result.status).toBe(200);
    const body = resultOf(result);
    expect(body.comments).toHaveLength(4);

    const title = commentOf(body, "c1");
    expect(title).toMatchObject({
      status: "resolved",
      resolution: { brand: "title" },
      errorCode: null,
      error: null,
    });
    expect(parseLink(title.link).target).toEqual({ kind: "time", seconds: 1 });

    const scene = commentOf(body, "c2");
    expect(scene).toMatchObject({
      status: "resolved",
      resolution: { sceneId: "s1" },
      errorCode: null,
      error: null,
    });
    expect(scene.link).toBe(
      formatLink({ root: project.root, target: { kind: "scene", sceneId: "s1" } }),
    );
    expect(parseLink(scene.link).target).toEqual({ kind: "scene", sceneId: "s1" });

    const word = commentOf(body, "c3");
    expect(word).toMatchObject({
      status: "resolved",
      resolution: { sceneId: "s2" },
      errorCode: null,
      error: null,
    });
    expect(parseLink(word.link).target).toEqual({ kind: "word", wordId: "w2" });

    const marked = body.comments.find((comment) => comment.id === "c4");
    expect(marked).toMatchObject({ id: "c4" });
    expect((marked as unknown as Comment).resolved).toBe(true);
  });

  it("returns each stale anchor with its own result and keeps the others", async () => {
    const project = makeProject();
    writeComments(
      project,
      commentsDocument([
        { id: "good", text: "scene", anchor: { kind: "scene", sceneId: "s1" }, createdAt: STAMP },
        {
          id: "stale-scene",
          text: "gone scene",
          anchor: { kind: "scene", sceneId: "missing" },
          createdAt: STAMP,
        },
        {
          id: "stale-word",
          text: "gone word",
          anchor: { kind: "word", wordId: "missing" },
          createdAt: STAMP,
        },
        { id: "late", text: "late", anchor: { kind: "time", seconds: 99 }, createdAt: STAMP },
      ]),
    );

    const result = await api.get({ root: project.root });

    expect(result.status).toBe(200);
    const body = resultOf(result);
    expect(body.comments).toHaveLength(4);
    expect(commentOf(body, "good")).toMatchObject({
      status: "resolved",
      resolution: { sceneId: "s1" },
    });
    expect(commentOf(body, "stale-scene")).toMatchObject({
      status: "unresolved",
      resolution: null,
      errorCode: "unknown-scene",
    });
    expect(commentOf(body, "stale-word")).toMatchObject({
      status: "unresolved",
      resolution: null,
      errorCode: "unknown-word",
    });
    expect(commentOf(body, "late")).toMatchObject({
      status: "unresolved",
      resolution: null,
      errorCode: "out-of-range",
    });
  });

  it("uses canonical plain-decimal time selectors for tiny and huge anchors", async () => {
    const project = makeProject();
    writeComments(
      project,
      commentsDocument([
        { id: "tiny", text: "tiny", anchor: { kind: "time", seconds: 1e-7 }, createdAt: STAMP },
        { id: "huge", text: "huge", anchor: { kind: "time", seconds: 1e21 }, createdAt: STAMP },
      ]),
    );

    const result = await api.get({ root: project.root });

    expect(result.status).toBe(200);
    const body = resultOf(result);
    expect(commentOf(body, "tiny")).toMatchObject({
      status: "resolved",
      resolution: { brand: "title" },
    });
    expect(commentOf(body, "tiny").link).toContain("#t=0.0000001");
    expect(commentOf(body, "huge")).toMatchObject({
      status: "unresolved",
      resolution: null,
      errorCode: "out-of-range",
    });
    expect(commentOf(body, "huge").link).toContain("#t=1000000000000000000000");
  });

  it("rejects malformed overrides even when there are no comments", async () => {
    const project = makeProject();
    writeComments(project, commentsDocument([]));

    expect((await api.get({ root: project.root, fps: ["30", "60"] })).status).toBe(400);
    expect((await api.get({ root: project.root, brand: "{bad" })).status).toBe(400);
    expect((await api.get({ root: project.root, includeBrand: ["true", "false"] })).status).toBe(
      400,
    );
  });

  it("uses the same planned-export settings as the resolver", async () => {
    const project = makeProject();
    writeComments(
      project,
      commentsDocument([
        { id: "early", text: "early", anchor: { kind: "time", seconds: 0.5 }, createdAt: STAMP },
      ]),
    );

    const withBrand = await api.get({ root: project.root });
    const withoutBrand = await api.get({ root: project.root, includeBrand: "false" });

    expect(resultOf(withBrand).comments[0]).toMatchObject({
      status: "resolved",
      resolution: { brand: "title" },
    });
    expect(resultOf(withoutBrand).comments[0]).toMatchObject({
      status: "resolved",
      resolution: { sceneId: "s0" },
    });
  });
});

function fakeResponse(): ServerResponse & {
  headers: Record<string, string>;
  body: string;
} {
  const response = {
    statusCode: 0,
    headers: {} as Record<string, string>,
    body: "",
    setHeader(name: string, value: string) {
      response.headers[name] = value;
    },
    end(chunk: string | Buffer) {
      response.body = String(chunk ?? "");
    },
  };
  return response as unknown as ServerResponse & { headers: Record<string, string>; body: string };
}

describe("comments route", () => {
  it("serves comments through the route", async () => {
    const project = makeProject();
    writeComments(
      project,
      commentsDocument([
        { id: "c1", text: "scene", anchor: { kind: "scene", sceneId: "s1" }, createdAt: STAMP },
      ]),
    );
    const query = new URLSearchParams({ root: project.root });
    const response = fakeResponse();

    await handler({ method: "GET", url: `/api/comments?${query}`, headers: { host: "127.0.0.1" } } as unknown as IncomingMessage, response);

    expect(response.statusCode).toBe(200);
    expect(JSON.parse(response.body)).toMatchObject({ comments: [{ id: "c1" }] });
  });

  it("answers 405 for another method", async () => {
    const response = fakeResponse();

    await handler({ method: "POST", url: "/api/comments", headers: { host: "127.0.0.1" } } as unknown as IncomingMessage, response);

    expect(response.statusCode).toBe(405);
    expect(response.headers.Allow).toBe("GET");
  });
});
