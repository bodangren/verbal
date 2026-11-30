import { existsSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { JobRegistry, createMemoryJobStore, nodeFileSystem } from "@verbal/core";
import { createProcessRenderer, nodeProcessRunner } from "@verbal/compose";
import { startLook, type LookResult } from "./look-api";
import { rendererIdentity } from "./remotion-renderer";
import { makeTestProject } from "./test-project";

const rendererPath = path.resolve("tools/remotion/render.mjs");
const enabled = process.env.VERBAL_REMOTION_TEST === "1";

describe.skipIf(!enabled || !existsSync(rendererPath))("look scene real render", () => {
  it("renders one still and serves the second call from the cache", async () => {
    const project = makeTestProject({
      name: "Look smoke",
      media: { durationSeconds: 2 },
      words: [
        { id: "w0", text: "one", start: 0, end: 0.4 },
        { id: "w1", text: "two", start: 1, end: 1.4 },
      ],
    });
    let keptPath = "";
    try {
      writeFileSync(
        path.join(project.root, "storyboard.json"),
        `${JSON.stringify({
          schemaVersion: 1,
          scenes: [
            {
              id: "s0",
              anchor: { kind: "words", sourceId: "", transcriptVersion: 0, startWordId: "w0", endWordId: "w0" },
              visual: "slide",
              layer: "speaker-inset",
              template: "title",
              props: { title: "Look smoke" },
            },
          ],
        })}\n`,
      );

      const registry = await JobRegistry.open(createMemoryJobStore());
      const deps = {
        fs: nodeFileSystem,
        registry,
        renderer: createProcessRenderer({
          command: process.execPath,
          args: [rendererPath],
          run: nodeProcessRunner,
          timeoutMs: 180_000,
        }),
        rendererIdentity: rendererIdentity(rendererPath),
      };
      const body = {
        root: project.root,
        sceneId: "s0",
        cueWordId: "w1",
        geometry: { fps: 30, width: 1280, height: 720 },
      };

      const first = await startLook(deps, body);
      expect(first.status).toBe(202);
      const firstJob = await waitFor(registry, (first.body as { id: string }).id);
      expect(firstJob.status).toBe("done");
      const firstResult = firstJob.result as LookResult;
      expect(existsSync(firstResult.path)).toBe(true);
      expect(statSync(firstResult.path).size).toBeGreaterThan(0);
      expect(firstResult).toMatchObject({ sceneId: "s0", frame: 30, cached: false });

      const second = await startLook(deps, body);
      const secondJob = await waitFor(registry, (second.body as { id: string }).id);
      const secondResult = secondJob.result as LookResult;
      expect(secondJob.status).toBe("done");
      expect(secondResult).toMatchObject({ cached: true, path: firstResult.path });

      keptPath = firstResult.path;
      console.log(
        `look smoke: ${firstResult.path} first picture ${firstResult.firstPictureMs} ms; cached ${secondResult.firstPictureMs} ms`,
      );
    } finally {
      if (process.env.VERBAL_LOOK_SMOKE_KEEP === "1") {
        console.log(`look smoke kept: ${keptPath}`);
      } else {
        project.cleanup();
      }
    }
  }, 180_000);
});

async function waitFor(registry: JobRegistry, id: string) {
  const deadline = Date.now() + 180_000;
  for (;;) {
    const job = registry.get(id);
    if (job !== undefined && ["done", "failed", "cancelled"].includes(job.status)) {
      return job;
    }
    if (Date.now() > deadline) {
      throw new Error(`look job ${id} did not finish`);
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}
