import { existsSync, mkdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { JobRegistry, createMemoryJobStore, nodeFileSystem } from "@verbal/core";
import type { SlideRenderer, SlideStillManifest, SlideStillRequest } from "@verbal/compose";
import type { Scene } from "@verbal/storyboard";
import type { SourceWord } from "@verbal/sequence";
import { startLook, type LookResult } from "./look-api";
import { makeTestProject, type TestProject } from "./test-project";

const WORDS: SourceWord[] = [
  { id: "w0", text: "one", start: 0, end: 0.9 },
  { id: "w1", text: "two", start: 2, end: 2.9 },
];

const SLIDE: Scene = {
  id: "s0",
  anchor: { kind: "words", sourceId: "", transcriptVersion: 0, startWordId: "w0", endWordId: "w1" },
  visual: "slide",
  layer: "speaker-inset",
  template: "title",
  props: { title: "Hello", items: [{ cueWordId: "w1" }] },
};

const TALK: Scene = {
  id: "talk",
  anchor: { kind: "words", sourceId: "", transcriptVersion: 0, startWordId: "w0", endWordId: "w0" },
  visual: "talk",
  layer: "full-frame",
};

const projects: TestProject[] = [];

afterEach(() => {
  while (projects.length > 0) {
    projects.pop()?.cleanup();
  }
});

function makeProject(scenes: readonly Scene[]): TestProject {
  const project = makeTestProject({
    name: "Look demo",
    media: { durationSeconds: 4 },
    words: WORDS,
  });
  projects.push(project);
  writeFileSync(
    path.join(project.root, "storyboard.json"),
    `${JSON.stringify({ schemaVersion: 1, scenes }, null, 2)}\n`,
  );
  return project;
}

type FakeRenderer = {
  renderer: SlideRenderer;
  calls: SlideStillRequest[];
};

function fakeRenderer(): FakeRenderer {
  const calls: SlideStillRequest[] = [];
  const renderer: SlideRenderer = {
    async render() {
      throw new Error("a full scene render must not run");
    },
    async renderStill(request, options): Promise<SlideStillManifest> {
      calls.push(request);
      const file = "still.png";
      mkdirSync(options.outputDirectory, { recursive: true });
      writeFileSync(path.join(options.outputDirectory, file), "PNG");
      return {
        frame: request.frame,
        fps: request.fps,
        width: request.width,
        height: request.height,
        hasAlpha: false,
        file,
      };
    },
  };
  return { renderer, calls };
}

async function depsFor(): Promise<{
  registry: JobRegistry;
  deps: Parameters<typeof startLook>[0];
  calls: SlideStillRequest[];
}> {
  const registry = await JobRegistry.open(createMemoryJobStore());
  const fake = fakeRenderer();
  return {
    registry,
    calls: fake.calls,
    deps: {
      fs: nodeFileSystem,
      registry,
      renderer: fake.renderer,
      rendererIdentity: "test-renderer",
    },
  };
}

async function waitForJob(registry: JobRegistry, id: string) {
  const deadline = Date.now() + 3000;
  for (;;) {
    const job = registry.get(id);
    if (job !== undefined && ["done", "failed", "cancelled"].includes(job.status)) {
      return job;
    }
    if (Date.now() > deadline) {
      throw new Error(`job ${id} did not finish`);
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function runLook(
  project: TestProject,
  body: Record<string, unknown>,
): Promise<{ status: number; result?: LookResult; jobStatus?: string }> {
  const { registry, deps } = await depsFor();
  const response = await startLook(deps, { root: project.root, ...body });
  if (response.status !== 202) {
    return { status: response.status };
  }
  const job = await waitForJob(registry, (response.body as { id: string }).id);
  return {
    status: response.status,
    jobStatus: job.status,
    result: job.result as LookResult | undefined,
  };
}

describe("startLook", () => {
  it("maps a cue word to its real export cue frame", async () => {
    const project = makeProject([SLIDE]);
    const { registry, deps, calls } = await depsFor();

    const response = await startLook(deps, {
      root: project.root,
      sceneId: "s0",
      cueWordId: "w1",
      geometry: { fps: 10, width: 160, height: 120 },
    });

    expect(response.status).toBe(202);
    expect(response.body).toMatchObject({ kind: "look", status: "queued" });
    const job = await waitForJob(registry, (response.body as { id: string }).id);
    expect(job.status).toBe("done");
    const result = job.result as LookResult;
    expect(result).toMatchObject({
      sceneId: "s0",
      frame: 20,
      seconds: 2,
      cueWordId: "w1",
      fps: 10,
      width: 160,
      height: 120,
      cached: false,
    });
    expect(result.firstPictureMs).toBeGreaterThanOrEqual(0);
    expect(existsSync(result.path)).toBe(true);
    expect(statSync(result.path).size).toBeGreaterThan(0);
    expect(calls[0]).toMatchObject({
      frame: 20,
      template: "title",
      fps: 10,
      width: 160,
      height: 120,
    });
    expect((calls[0]?.props.items as { cueSeconds?: number }[])[0]?.cueSeconds).toBe(2);
  });

  it("maps seconds from the scene start to a frame", async () => {
    const project = makeProject([SLIDE]);
    const { result } = await runLook(project, {
      sceneId: "s0",
      seconds: 1.25,
      geometry: { fps: 10, width: 160, height: 120 },
    });

    expect(result).toMatchObject({
      frame: 13,
      seconds: 1.25,
      cueWordId: null,
    });
  });

  it("reuses the still cache and changes the key with the frame", async () => {
    const project = makeProject([SLIDE]);
    const { registry, deps, calls } = await depsFor();
    const body = {
      root: project.root,
      sceneId: "s0",
      cueWordId: "w1",
      geometry: { fps: 10, width: 160, height: 120 },
    };

    const first = await startLook(deps, body);
    const firstJob = await waitForJob(registry, (first.body as { id: string }).id);
    const second = await startLook(deps, body);
    const secondJob = await waitForJob(registry, (second.body as { id: string }).id);
    expect(firstJob.result).toMatchObject({ cached: false });
    expect(secondJob.result).toMatchObject({ cached: true });
    expect(calls).toHaveLength(1);
    expect((secondJob.result as LookResult).path).toBe((firstJob.result as LookResult).path);

    const third = await startLook(deps, {
      ...body,
      cueWordId: undefined,
      seconds: 2.1,
    });
    const thirdJob = await waitForJob(registry, (third.body as { id: string }).id);
    expect((thirdJob.result as LookResult).frame).toBe(21);
    expect(calls).toHaveLength(2);
  });

  it("rejects unsupported visuals, unknown ids and out-of-range seconds", async () => {
    const slideProject = makeProject([SLIDE]);
    const talkProject = makeProject([TALK]);
    const disabledProject = makeProject([{ ...SLIDE, id: "off", disabled: true }]);
    const { deps } = await depsFor();

    expect(
      (
        await startLook(deps, {
          root: talkProject.root,
          sceneId: "talk",
        })
      ).status,
    ).toBe(422);
    expect(
      (
        await startLook(deps, {
          root: disabledProject.root,
          sceneId: "off",
        })
      ).status,
    ).toBe(422);
    expect(
      (
        await startLook(deps, {
          root: slideProject.root,
          sceneId: "missing",
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await startLook(deps, {
          root: slideProject.root,
          sceneId: "s0",
          cueWordId: "missing",
        })
      ).status,
    ).toBe(422);
    expect(
      (
        await startLook(deps, {
          root: slideProject.root,
          sceneId: "s0",
          seconds: 4.1,
        })
      ).status,
    ).toBe(422);
    expect(
      (
        await startLook(deps, {
          root: slideProject.root,
          sceneId: "s0",
          cueWordId: "w1",
          seconds: 1,
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await startLook(deps, {
          root: slideProject.root,
          sceneId: "s0",
          geometry: { fps: 10, width: 0, height: 120 },
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await startLook(
          { ...deps, rendererReady: () => false },
          { root: slideProject.root, sceneId: "s0" },
        )
      ).status,
    ).toBe(503);
    expect(
      (
        await startLook(
          {
            ...deps,
            renderer: {
              async render() {
                throw new Error("unused");
              },
            },
          },
          { root: slideProject.root, sceneId: "s0" },
        )
      ).status,
    ).toBe(501);
  });

  it("rejects a cue word that does not play in the called scene", async () => {
    const second: Scene = {
      id: "s1",
      anchor: { kind: "words", sourceId: "", transcriptVersion: 0, startWordId: "w1", endWordId: "w1" },
      visual: "slide",
      layer: "speaker-inset",
      template: "title",
    };
    const project = makeProject([SLIDE, second]);
    const { deps } = await depsFor();

    const response = await startLook(deps, {
      root: project.root,
      sceneId: "s0",
      cueWordId: "w1",
    });

    expect(response.status).toBe(422);
    expect(response.body).toMatchObject({ code: "cue-not-in-scene" });
  });

  it("fails when a cached still file is missing", async () => {
    const project = makeProject([SLIDE]);
    const { registry, deps } = await depsFor();
    const body = {
      root: project.root,
      sceneId: "s0",
      cueWordId: "w1",
      geometry: { fps: 10, width: 160, height: 120 },
    };

    const first = await startLook(deps, body);
    const firstJob = await waitForJob(registry, (first.body as { id: string }).id);
    const firstPath = (firstJob.result as LookResult).path;
    rmSync(firstPath);

    const second = await startLook(deps, body);
    const secondJob = await waitForJob(registry, (second.body as { id: string }).id);

    expect(secondJob.status).toBe("failed");
    expect(secondJob.error).toMatch(/missing or empty/i);
  });

  it("fails a job when the still file is missing", async () => {
    const project = makeProject([SLIDE]);
    const registry = await JobRegistry.open(createMemoryJobStore());
    const renderer: SlideRenderer = {
      async render() {
        throw new Error("unused");
      },
      async renderStill(request) {
        return {
          frame: request.frame,
          fps: request.fps,
          width: request.width,
          height: request.height,
          hasAlpha: false,
          file: "still.png",
        };
      },
    };
    const response = await startLook(
      {
        fs: nodeFileSystem,
        registry,
        renderer,
        rendererIdentity: "test-renderer",
      },
      { root: project.root, sceneId: "s0" },
    );
    const job = await waitForJob(registry, (response.body as { id: string }).id);

    expect(job.status).toBe("failed");
    expect(job.error).toMatch(/missing or empty/i);
  });
});

describe("beat cue input", () => {
  it("accepts the shape of a beat cue and reports it unresolved", async () => {
    const project = makeProject([SLIDE]);

    const response = await runLook(project, {
      sceneId: "s0",
      cueBeatId: "b0",
      cueTokenIndex: 1,
      cueScriptRevision: "script-1",
    });

    expect(response.status).toBe(422);
  });

  it.each([
    { cueBeatId: "b0" },
    { cueBeatId: "b0", cueScriptRevision: "script-1", cueTokenIndex: -1 },
    { cueBeatId: "b0", cueScriptRevision: "script-1", cueTokenIndex: 1.5 },
  ])("refuses an invalid beat cue: %j", async (cue) => {
    const project = makeProject([SLIDE]);

    const response = await runLook(project, { sceneId: "s0", ...cue });

    expect(response.status).toBe(400);
  });
});
