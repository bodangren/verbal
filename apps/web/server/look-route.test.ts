import { EventEmitter } from "node:events";
import { mkdirSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { JobRegistry, createMemoryJobStore } from "@verbal/core";
import type { SlideRenderer } from "@verbal/compose";
import { makeTestProject, type TestProject } from "./test-project";

const state = vi.hoisted(() => ({
  registry: undefined as unknown,
  renderer: undefined as unknown,
}));

vi.mock("./registry", () => ({
  getJobRegistry: async () => state.registry,
}));

vi.mock("./remotion-renderer", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./remotion-renderer")>();
  return {
    ...actual,
    createStoryboardRenderer: () => state.renderer,
    rendererDependenciesInstalled: () => true,
    resolveRendererPath: () => "/fake/tools/remotion/render.mjs",
  };
});

import handler from "../pages/api/look";

const projects: TestProject[] = [];

afterEach(() => {
  while (projects.length > 0) {
    projects.pop()?.cleanup();
  }
  vi.restoreAllMocks();
});

function project(): TestProject {
  const value = makeTestProject({
    name: "Look route",
    media: { durationSeconds: 2 },
    words: [{ id: "w0", text: "one", start: 0, end: 0.9 }],
  });
  projects.push(value);
  writeFileSync(
    path.join(value.root, "storyboard.json"),
    `${JSON.stringify({
      schemaVersion: 1,
      scenes: [
        {
          id: "s0",
          anchor: { kind: "words", sourceId: "", transcriptVersion: 0, startWordId: "w0", endWordId: "w0" },
          visual: "slide",
          layer: "speaker-inset",
          template: "title",
          props: { title: "Hello" },
        },
      ],
    })}\n`,
  );
  return value;
}

function request(body: unknown): IncomingMessage {
  const value = new EventEmitter() as IncomingMessage;
  value.method = "POST";
  value.headers = { host: "127.0.0.1" };
  (value as { body?: unknown }).body = body;
  return value;
}

function response(): ServerResponse & { statusCode?: number; body?: string } {
  const value = {
    statusCode: 0,
    body: "",
    setHeader() {},
    end(chunk: string | Buffer) {
      value.body = String(chunk ?? "");
    },
  };
  return value as unknown as ServerResponse & { statusCode?: number; body?: string };
}

function renderer(): SlideRenderer {
  return {
    async render() {
      throw new Error("unused");
    },
    async renderStill(renderRequest, options) {
      const file = "still.png";
      mkdirSync(options.outputDirectory, { recursive: true });
      writeFileSync(path.join(options.outputDirectory, file), "PNG");
      return {
        frame: renderRequest.frame,
        fps: renderRequest.fps,
        width: renderRequest.width,
        height: renderRequest.height,
        hasAlpha: false,
        file,
      };
    },
  };
}

describe("POST /api/look", () => {
  it("starts a look job and returns the PNG path", async () => {
    const testProject = project();
    const registry = await JobRegistry.open(createMemoryJobStore());
    state.registry = registry;
    state.renderer = renderer();
    const result = response();

    await handler(
      request({
        root: testProject.root,
        sceneId: "s0",
        geometry: { fps: 10, width: 160, height: 120 },
      }),
      result,
    );

    expect(result.statusCode).toBe(202);
    const job = JSON.parse(result.body ?? "{}") as { id: string; kind: string };
    expect(job).toMatchObject({ kind: "look" });

    const deadline = Date.now() + 3000;
    let done = registry.get(job.id);
    while (
      done !== undefined &&
      !["done", "failed"].includes(done.status) &&
      Date.now() < deadline
    ) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      done = registry.get(job.id);
    }
    expect(done?.status).toBe("done");
    expect(done?.result).toMatchObject({ sceneId: "s0", frame: 0, cached: false });
  });

  it("answers 405 for another method", async () => {
    const result = response();
    const value = new EventEmitter() as IncomingMessage;
    value.method = "GET";
    value.headers = { host: "127.0.0.1" };

    await handler(value, result);

    expect(result.statusCode).toBe(405);
  });
});
