import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import path from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { ProjectDb } from "@verbal/core/project-db";
import { formatLink, parseLink, type Scene } from "@verbal/storyboard";
import type { SourceWord } from "@verbal/sequence";
import handler from "../pages/api/resolve";
import { createResolveApi, type ResolveSceneResponse } from "./resolve-api";
import { makeTestProject, type TestProject } from "./test-project";

const api = createResolveApi();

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

const BRAND = {
  title: { text: "Title" },
  outro: { text: "End" },
  contact: { name: "" },
  lowerThird: { name: "" },
  loudnessLufs: -16,
};

const projects: TestProject[] = [];

afterEach(() => {
  while (projects.length > 0) {
    projects.pop()?.cleanup();
  }
});

function writeStoryboard(project: TestProject, scenes: readonly Scene[]): void {
  writeFileSync(
    path.join(project.root, "storyboard.json"),
    `${JSON.stringify({ schemaVersion: 1, scenes }, null, 2)}\n`,
  );
}

function makeProjectWith(
  words: SourceWord[],
  scenes: readonly Scene[],
  durationSeconds = 4,
): TestProject {
  const project = makeTestProject({
    name: "Resolve demo",
    media: { durationSeconds },
    words,
  });
  projects.push(project);
  writeStoryboard(project, scenes);
  return project;
}

function makeProject(scenes: readonly Scene[] = SCENES): TestProject {
  return makeProjectWith(WORDS, scenes);
}

function insertGap(project: TestProject, atSeconds: number, seconds = 1): void {
  const db = ProjectDb.open(project.root);
  try {
    const view = db.view();
    if (view.sequenceId === null) {
      throw new Error("test project has no sequence");
    }
    const clip = view.items.find(
      (item) => item.kind === "clip" && item.inSeconds <= atSeconds && item.outSeconds > atSeconds,
    );
    if (clip === undefined) {
      throw new Error(`no clip covers ${atSeconds}`);
    }
    const outcome = db.applyOperation(
      {
        opId: randomUUID(),
        sequenceId: view.sequenceId,
        expectedRevision: view.revision,
        op: { kind: "insertGap", at: { itemId: clip.id, atSeconds }, seconds },
      },
      null,
    );
    if (outcome.status !== 200) {
      throw new Error(`gap insert refused: ${outcome.status}`);
    }
  } finally {
    db.close();
  }
}

const ONE_TALK_SCENE: Scene[] = [
  {
    id: "all",
    anchor: { kind: "words", sourceId: "", transcriptVersion: 0, startWordId: "w0", endWordId: "w3" },
    visual: "talk",
    layer: "full-frame",
  },
];

describe("resolve time", () => {
  it("resolves the title card before the first scene", async () => {
    const project = makeProject();

    const result = await api.get({ root: project.root, t: "1" });

    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({ brand: "title", t: 1, start: 0, end: 3 });
  });

  it("resolves the outro card after the last scene", async () => {
    const project = makeProject();

    const result = await api.get({
      root: project.root,
      t: "8",
      brand: JSON.stringify(BRAND),
    });

    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({ brand: "outro", t: 8, start: 7, end: 10 });
  });

  it("resolves a time inside the first scene after the title", async () => {
    const project = makeProject();

    const result = await api.get({ root: project.root, t: "3.5" });

    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({
      t: 3.5,
      sceneId: "s0",
      sceneIndex: 0,
      sceneStart: 3,
      sceneEnd: 4,
      wordIds: ["w0"],
      sequenceItemId: expect.any(String),
      cueWordIds: [],
    });
  });

  it("starts the timeline at the first scene when brand cards are off", async () => {
    const project = makeProject();

    const result = await api.get({ root: project.root, t: "0.5", includeBrand: "false" });

    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({ sceneId: "s0", sceneStart: 0, sceneEnd: 1 });
  });

  it("puts an exact scene boundary in the next scene", async () => {
    const project = makeProject();

    const titleEnd = await api.get({ root: project.root, t: "3" });
    const atBoundary = await api.get({ root: project.root, t: "4" });
    const before = await api.get({ root: project.root, t: "3.999" });

    expect(titleEnd.body).toMatchObject({ sceneId: "s0", sceneStart: 3 });
    expect(atBoundary.body).toMatchObject({ sceneId: "s1", sceneStart: 4, sceneEnd: 5 });
    expect(before.body).toMatchObject({ sceneId: "s0" });
  });

  it("keeps a gap with the scene before it", async () => {
    const project = makeProject([
      SCENES[0]!,
      {
        id: "gap-scene",
        anchor: { kind: "words", sourceId: "", transcriptVersion: 0, startWordId: "w2", endWordId: "w3" },
        visual: "talk",
        layer: "full-frame",
      },
    ]);
    insertGap(project, 2);

    const inGap = await api.get({ root: project.root, t: "5.5" });
    const afterGap = await api.get({ root: project.root, t: "6" });

    expect(inGap.body).toMatchObject({
      sceneId: "s0",
      sceneStart: 3,
      sceneEnd: 6,
      sequenceItemId: null,
    });
    expect(afterGap.body).toMatchObject({ sceneId: "gap-scene", sceneStart: 6 });
  });

  it("maps a wordless clip and a clip switch before the next word", async () => {
    const words: SourceWord[] = [
      { id: "w0", text: "one", start: 0, end: 0.2 },
      { id: "w1", text: "two", start: 3.2, end: 3.8 },
    ];
    const scenes: Scene[] = [
      {
        id: "sA",
        anchor: { kind: "words", sourceId: "", transcriptVersion: 0, startWordId: "w0", endWordId: "w0" },
        visual: "talk",
        layer: "full-frame",
      },
      {
        id: "sB",
        anchor: { kind: "words", sourceId: "", transcriptVersion: 0, startWordId: "w1", endWordId: "w1" },
        visual: "talk",
        layer: "full-frame",
      },
    ];
    const project = makeProjectWith(words, scenes, 4);
    insertGap(project, 1);
    insertGap(project, 3);

    const db = ProjectDb.open(project.root);
    let middleClipId = "";
    let lastClipId = "";
    try {
      const view = db.view();
      middleClipId =
        view.items.find(
          (item) => item.kind === "clip" && item.inSeconds <= 2 && item.outSeconds > 2,
        )?.id ?? "";
      lastClipId =
        view.items.find(
          (item) => item.kind === "clip" && item.inSeconds <= 3.1 && item.outSeconds > 3.1,
        )?.id ?? "";
    } finally {
      db.close();
    }

    const inWordlessClip = await api.get({ root: project.root, t: "6" });
    const beforeNextWord = await api.get({ root: project.root, t: "8.1" });

    expect(inWordlessClip.body).toMatchObject({
      sceneId: "sA",
      sequenceItemId: middleClipId,
    });
    expect(beforeNextWord.body).toMatchObject({
      sceneId: "sA",
      sequenceItemId: lastClipId,
    });
  });
});

describe("resolve selectors", () => {
  it("resolves a scene and returns its export time", async () => {
    const project = makeProject();

    const result = await api.get({ root: project.root, scene: "s1" });

    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({
      t: 4,
      sceneId: "s1",
      sceneIndex: 1,
      sceneStart: 4,
      sceneEnd: 5,
      wordIds: ["w1"],
    });
  });

  it("resolves a word to its scene and word start", async () => {
    const project = makeProject();

    const result = await api.get({ root: project.root, word: "w2" });

    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({
      t: 5,
      sceneId: "s2",
      sceneIndex: 2,
      sceneStart: 5,
      sceneEnd: 7,
      wordIds: ["w2", "w3"],
    });
  });

  it("resolves a word before the first anchor across a leading gap and round-trips its time link", async () => {
    const scenes: Scene[] = [
      {
        id: "s1",
        anchor: { kind: "words", sourceId: "", transcriptVersion: 0, startWordId: "w1", endWordId: "w1" },
        visual: "talk",
        layer: "full-frame",
      },
      {
        id: "s2",
        anchor: { kind: "words", sourceId: "", transcriptVersion: 0, startWordId: "w2", endWordId: "w2" },
        visual: "talk",
        layer: "full-frame",
      },
    ];
    const project = makeProject(scenes);
    insertGap(project, 1);

    const wordResult = await api.get({ root: project.root, word: "w0" });
    const wordBody = wordResult.body as ResolveSceneResponse;

    expect(wordResult.status).toBe(200);
    expect(wordBody).toMatchObject({ sceneId: "s1", sceneIndex: 0 });
    expect(wordBody.wordIds).toContain("w0");
    expect(wordBody.t).toBeGreaterThanOrEqual(3);
    expect(wordBody.t).toBeLessThan(4);

    const timeResult = await api.get({ root: project.root, t: String(wordBody.t) });
    const timeBody = timeResult.body as ResolveSceneResponse;

    expect(timeResult.status).toBe(200);
    expect(timeBody).toMatchObject({ sceneId: "s1", sceneIndex: 0 });
    expect(parseLink(timeBody.link).target).toEqual({ kind: "time", seconds: wordBody.t });
  });

  it("keeps a word inside its own scene at a fractional frame boundary", async () => {
    const words: SourceWord[] = [
      { id: "w0", text: "one", start: 0, end: 0.2 },
      { id: "w1", text: "two", start: 0.5, end: 0.505 },
      { id: "w2", text: "three", start: 0.51, end: 0.8 },
    ];
    const scenes: Scene[] = [
      {
        id: "s0",
        anchor: { kind: "words", sourceId: "", transcriptVersion: 0, startWordId: "w0", endWordId: "w0" },
        visual: "talk",
        layer: "full-frame",
      },
      {
        id: "s1",
        anchor: { kind: "words", sourceId: "", transcriptVersion: 0, startWordId: "w2", endWordId: "w2" },
        visual: "talk",
        layer: "full-frame",
      },
    ];
    const project = makeProjectWith(words, scenes, 1);

    const wordResult = await api.get({ root: project.root, word: "w1" });
    const wordBody = wordResult.body as ResolveSceneResponse;

    expect(wordResult.status).toBe(200);
    expect(wordBody).toMatchObject({ sceneId: "s0", sceneStart: 3, sceneEnd: 3.5 });
    expect(wordBody.t).toBeGreaterThanOrEqual(3);
    expect(wordBody.t).toBeLessThan(3.5);

    const timeResult = await api.get({ root: project.root, t: String(wordBody.t) });
    const sceneResult = await api.get({ root: project.root, scene: "s0" });

    expect(timeResult.body).toMatchObject({ sceneId: "s0", sceneIndex: 0 });
    expect(sceneResult.body).toMatchObject({ t: 3, sceneId: "s0", sceneIndex: 0 });
  });

  it("returns the cue word ids of the scene props", async () => {
    const project = makeProject(
      SCENES.map((scene) =>
        scene.id === "s2" ? { ...scene, props: { items: [{ cueWordId: "w3" }] } } : scene,
      ),
    );

    const result = await api.get({ root: project.root, scene: "s2" });

    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({ cueWordIds: ["w3"] });
  });

  it("keeps a disabled scene readable without its cue visual", async () => {
    const project = makeProject([
      { ...SCENES[2]!, id: "off", disabled: true, props: { items: [{ cueWordId: "w3" }] } },
    ]);

    const result = await api.get({ root: project.root, scene: "off" });

    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({ sceneId: "off", cueWordIds: [] });
    expect((result.body as ResolveSceneResponse).wordIds).toContain("w3");
  });

  it("accepts a disabled generated scene without an asset", async () => {
    const project = makeProject([
      {
        id: "off",
        anchor: { kind: "words", sourceId: "", transcriptVersion: 0, startWordId: "w0", endWordId: "w3" },
        visual: "generated-image",
        layer: "full-frame",
        disabled: true,
      },
    ]);

    const result = await api.get({ root: project.root, scene: "off" });

    expect(result.status).toBe(200);
  });

  it("round-trips a scene link", async () => {
    const project = makeProject();
    const result = await api.get({ root: project.root, scene: "s1" });
    const body = result.body as ResolveSceneResponse;

    expect(parseLink(body.link).target).toEqual({ kind: "scene", sceneId: "s1" });
  });

  it("round-trips a word link", async () => {
    const project = makeProject();
    const result = await api.get({ root: project.root, word: "w2" });
    const body = result.body as ResolveSceneResponse;

    expect(parseLink(body.link).target).toEqual({ kind: "word", wordId: "w2" });
  });

  it("passes validated xywh into the canonical link", async () => {
    const project = makeProject();

    const result = await api.get({ root: project.root, t: "3.5", xywh: "10,20,640,360" });
    const body = result.body as ResolveSceneResponse;

    expect(result.status).toBe(200);
    expect(parseLink(body.link).geometry).toEqual({ x: 10, y: 20, width: 640, height: 360 });
    expect(body.link).toBe(
      formatLink({
        root: project.root,
        target: { kind: "time", seconds: 3.5 },
        geometry: { x: 10, y: 20, width: 640, height: 360 },
      }),
    );
  });

  it("rejects invalid xywh", async () => {
    const project = makeProject();

    const result = await api.get({ root: project.root, t: "3.5", xywh: "0,0,0,10" });

    expect(result.status).toBe(400);
  });
});

describe("resolve input errors", () => {
  it("rejects a request with no selector", async () => {
    const project = makeProject();

    expect((await api.get({ root: project.root })).status).toBe(400);
  });

  it("rejects a request with two selectors", async () => {
    const project = makeProject();

    expect((await api.get({ root: project.root, t: "1", scene: "s0" })).status).toBe(400);
  });

  it("rejects array selector values instead of choosing the first", async () => {
    const project = makeProject();

    expect((await api.get({ root: project.root, t: ["1", "2"] })).status).toBe(400);
    expect((await api.get({ root: project.root, scene: ["s0", "s1"] })).status).toBe(400);
    expect(
      (await api.get({ root: project.root, t: "1", xywh: ["0,0,10,10", "0,0,20,20"] })).status,
    ).toBe(400);
  });

  it("rejects an invalid time", async () => {
    const project = makeProject();

    expect((await api.get({ root: project.root, t: "abc" })).status).toBe(400);
    expect((await api.get({ root: project.root, t: "-1" })).status).toBe(400);
  });

  it("answers 404 for an unknown scene", async () => {
    const project = makeProject();

    const result = await api.get({ root: project.root, scene: "missing" });

    expect(result.status).toBe(404);
    expect(result.body).toMatchObject({ code: "unknown-scene" });
  });

  it("answers 404 for an unknown word", async () => {
    const project = makeProject();

    const result = await api.get({ root: project.root, word: "missing" });

    expect(result.status).toBe(404);
    expect(result.body).toMatchObject({ code: "unknown-word" });
  });

  it("answers 404 for a time after the end", async () => {
    const project = makeProject();

    const result = await api.get({ root: project.root, t: "7" });

    expect(result.status).toBe(404);
    expect(result.body).toMatchObject({ code: "out-of-range" });
  });

  it("answers 404 for a removed word", async () => {
    const project = makeProject(ONE_TALK_SCENE);
    const db = ProjectDb.open(project.root);
    try {
      const view = db.view();
      const clip = view.items.find((item) => item.kind === "clip");
      if (clip === undefined || view.sequenceId === null) {
        throw new Error("test project has no clip");
      }
      const outcome = db.applyOperation(
        {
          opId: randomUUID(),
          sequenceId: view.sequenceId,
          expectedRevision: view.revision,
          op: {
            kind: "cut",
            targets: [{ itemId: clip.id, inSeconds: 1, outSeconds: 2 }],
          },
        },
        null,
      );
      expect(outcome.status).toBe(200);
    } finally {
      db.close();
    }

    const result = await api.get({ root: project.root, word: "w1" });

    expect(result.status).toBe(404);
    expect(result.body).toMatchObject({ code: "unknown-word" });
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

describe("GET /api/resolve", () => {
  it("serves a scene resolution through the route", async () => {
    const project = makeProject();
    const query = new URLSearchParams({ root: project.root, scene: "s1" });
    const response = fakeResponse();

    await handler({ method: "GET", url: `/api/resolve?${query}`, headers: { host: "127.0.0.1" } } as unknown as IncomingMessage, response);

    expect(response.statusCode).toBe(200);
    expect(JSON.parse(response.body)).toMatchObject({ sceneId: "s1", sceneIndex: 1 });
  });

  it("rejects a repeated query selector through the route", async () => {
    const project = makeProject();
    const query = new URLSearchParams([
      ["root", project.root],
      ["t", "1"],
      ["t", "2"],
    ]);
    const response = fakeResponse();

    await handler({ method: "GET", url: `/api/resolve?${query}`, headers: { host: "127.0.0.1" } } as unknown as IncomingMessage, response);

    expect(response.statusCode).toBe(400);
  });

  it("answers 405 for another method", async () => {
    const response = fakeResponse();

    await handler({ method: "POST", url: "/api/resolve", headers: { host: "127.0.0.1" } } as unknown as IncomingMessage, response);

    expect(response.statusCode).toBe(405);
    expect(response.headers.Allow).toBe("GET");
  });
});
