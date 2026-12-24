import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createStoryboardRenderer, resolveRendererPath } from "./remotion-renderer";

const enabled = process.env.VERBAL_REMOTION_TEST === "1";

const REQUEST = {
  sceneId: "s1",
  template: "title",
  props: { title: "Small steps", subtitle: "ก้าวเล็ก ๆ" },
  durationSeconds: 2,
  fps: 10,
  width: 640,
  height: 360,
};

async function isPng(file: string): Promise<boolean> {
  return (await readFile(file)).subarray(1, 4).toString("ascii") === "PNG";
}

describe.skipIf(!enabled || !existsSync(resolveRendererPath()))(
  "slide renderer with the restricted environment",
  () => {
    let directory = "";

    beforeAll(async () => {
      directory = await mkdtemp(path.join(tmpdir(), "verbal-renderer-real-"));
      vi.stubEnv("OPENAI_API_KEY", "sentinel-openai");
      vi.stubEnv("MINIMAX_API_KEY", "sentinel-minimax");
    });

    afterAll(async () => {
      vi.unstubAllEnvs();
      await rm(directory, { recursive: true, force: true });
    });

    it("renders a slide", async () => {
      const outputDirectory = path.join(directory, "frames");

      const manifest = await createStoryboardRenderer().render(REQUEST, { outputDirectory });

      expect(manifest).toMatchObject({ frames: 20, width: 640, height: 360, hasAlpha: true });
      const last = manifest.pattern.replace(/%0(\d+)d/, (_, width: string) =>
        "19".padStart(Number(width), "0"),
      );
      expect(await isPng(path.join(outputDirectory, last))).toBe(true);
    }, 300_000);

    it("renders a still", async () => {
      const outputDirectory = path.join(directory, "still");

      const manifest = await createStoryboardRenderer().renderStill!(
        { ...REQUEST, frame: 15 },
        { outputDirectory },
      );

      const file = path.join(outputDirectory, manifest.file);
      expect(await isPng(file)).toBe(true);
      expect((await stat(file)).size).toBeGreaterThan(1_000);
    }, 300_000);
  },
);
