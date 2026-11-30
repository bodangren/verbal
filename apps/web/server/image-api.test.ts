import { afterEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { projectPaths } from "@verbal/core";
import type { ImageProvider } from "@verbal/ai";
import { createFileAssetStore, type AssetFileSystem } from "@verbal/compose";
import { generateSceneImage } from "./image-api";
import { createFakeFileSystem } from "./test-support";
import { makeTestProject, type TestProject } from "./test-project";

const now = () => new Date("2026-11-20T00:00:00.000Z");
const projects: TestProject[] = [];

afterEach(() => {
  for (const project of projects.splice(0)) project.cleanup();
});

class FakeAssetFs implements AssetFileSystem {
  readonly bytes = new Map<string, Uint8Array>();
  readonly files = new Map<string, string>();
  async mkdir(): Promise<void> {}
  async writeBytes(path: string, data: Uint8Array): Promise<void> {
    this.bytes.set(path, data);
  }
  async readBytes(path: string): Promise<Uint8Array> {
    const data = this.bytes.get(path);
    if (data === undefined) throw new Error(`ENOENT: ${path}`);
    return data;
  }
  async writeText(path: string, data: string): Promise<void> {
    this.files.set(path, data);
  }
  async readText(path: string): Promise<string> {
    const data = this.files.get(path);
    if (data === undefined) throw new Error(`ENOENT: ${path}`);
    return data;
  }
  async exists(path: string): Promise<boolean> {
    return this.bytes.has(path) || this.files.has(path);
  }
}

const STORYBOARD = {
  schemaVersion: 1,
  scenes: [
    {
      id: "g1",
      anchor: { kind: "words", sourceId: "", transcriptVersion: 0, startWordId: "w0", endWordId: "w1" },
      visual: "generated-image",
      layer: "full-frame",
    },
  ],
};

async function setup() {
  const project = makeTestProject();
  projects.push(project);
  const root = project.root;
  const fs = createFakeFileSystem();
  await fs.writeFileDurable(
    projectPaths(root).storyboard,
    JSON.stringify(STORYBOARD),
  );

  const assets = createFileAssetStore(new FakeAssetFs(), `${root}/assets/generated`);
  const provider: ImageProvider = {
    id: "fake",
    estimateCost: () => 0.25,
    generate: vi.fn(async () => ({
      data: Uint8Array.from([9, 9, 9]),
      mediaType: "image/png",
      model: "fake-image",
      prompt: "a diagram",
    })),
  };

  return { fs, root, assets, provider };
}

describe("generateSceneImage", () => {
  it("returns a cost estimate without generating", async () => {
    const { fs, root, assets, provider } = await setup();

    const response = await generateSceneImage(
      { fs, assets, provider, now },
      { root, sceneId: "g1", prompt: "a diagram", dryRun: true },
    );

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ estimate: 0.25, provider: "fake" });
    expect(provider.generate).not.toHaveBeenCalled();
  });

  it("stores a generated asset and records it on the scene", async () => {
    const { fs, root, assets, provider } = await setup();

    const response = await generateSceneImage(
      { fs, assets, provider, now },
      { root, sceneId: "g1", prompt: "a diagram" },
    );

    expect(response.status).toBe(200);
    const body = response.body as { assetId: string; cost: number; document: { scenes: { assetId?: string }[] } };
    expect(body.cost).toBe(0.25);
    expect(body.assetId).toMatch(/^[0-9a-f]{64}$/);
    expect(body.document.scenes[0]?.assetId).toBe(body.assetId);
    expect(await assets.has(body.assetId)).toBe(true);

    const saved = JSON.parse(fs.files.get(projectPaths(root).storyboard) ?? "{}") as {
      scenes: { assetId?: string }[];
    };
    expect(saved.scenes[0]?.assetId).toBe(body.assetId);
  });

  it("keeps a storyboard save that lands while the image generates", async () => {
    const { fs, root, assets, provider } = await setup();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    provider.generate = vi.fn(async () => {
      await gate;
      return {
        data: Uint8Array.from([9, 9, 9]),
        mediaType: "image/png",
        model: "fake-image",
        prompt: "a diagram",
      };
    });

    const pending = generateSceneImage(
      { fs, assets, provider, now },
      { root, sceneId: "g1", prompt: "a diagram" },
    );
    await vi.waitFor(() => expect(provider.generate).toHaveBeenCalled());

    await fs.writeFileDurable(
      projectPaths(root).storyboard,
      JSON.stringify({
        schemaVersion: 1,
        scenes: [
          ...STORYBOARD.scenes,
          {
            id: "s2",
            anchor: { kind: "words", sourceId: "", transcriptVersion: 0, startWordId: "w2", endWordId: "w2" },
            visual: "talk",
            layer: "full-frame",
          },
        ],
      }),
    );
    release();

    const response = await pending;
    expect(response.status).toBe(200);
    const body = response.body as { assetId: string };
    const saved = JSON.parse(fs.files.get(projectPaths(root).storyboard) ?? "{}") as {
      scenes: { id: string; assetId?: string }[];
    };
    expect(saved.scenes.map((scene) => scene.id)).toEqual(["g1", "s2"]);
    expect(saved.scenes[0]?.assetId).toBe(body.assetId);
  });

  it("rejects an unknown scene", async () => {
    const { fs, root, assets, provider } = await setup();

    const response = await generateSceneImage(
      { fs, assets, provider, now },
      { root, sceneId: "zzz", prompt: "x" },
    );

    expect(response.status).toBe(400);
  });

  it("rejects a scene that is not a generated image", async () => {
    const { fs, root, assets, provider } = await setup();
    await fs.writeFileDurable(
      projectPaths(root).storyboard,
      JSON.stringify({
        schemaVersion: 1,
        scenes: [
          {
            id: "s1",
            anchor: { kind: "words", sourceId: "", transcriptVersion: 0, startWordId: "w0", endWordId: "w1" },
            visual: "slide",
            layer: "full-frame",
            template: "title",
          },
        ],
      }),
    );

    const response = await generateSceneImage(
      { fs, assets, provider, now },
      { root, sceneId: "s1", prompt: "x" },
    );

    expect(response.status).toBe(400);
  });

  it("rejects an empty prompt", async () => {
    const { fs, root, assets, provider } = await setup();

    const response = await generateSceneImage(
      { fs, assets, provider, now },
      { root, sceneId: "g1", prompt: "  " },
    );

    expect(response.status).toBe(400);
  });

  it("answers 410 on an old folder and writes nothing", async () => {
    const parent = mkdtempSync(path.join(tmpdir(), "verbal-image-old-"));
    try {
      const root = path.join(parent, "old");
      mkdirSync(root, { recursive: true });
      writeFileSync(
        path.join(root, "project.json"),
        JSON.stringify({
          schemaVersion: 1,
          id: "old-1",
          name: "Old",
          createdAt: "2026-01-01T00:00:00.000Z",
        }),
      );
      const provider: ImageProvider = {
        id: "fake",
        estimateCost: () => 0.25,
        generate: vi.fn(async () => ({
          data: Uint8Array.from([9, 9, 9]),
          mediaType: "image/png",
          model: "fake-image",
          prompt: "a diagram",
        })),
      };

      const response = await generateSceneImage(
        { fs: createFakeFileSystem(), assets: createFileAssetStore(new FakeAssetFs(), path.join(parent, "gen")), provider, now },
        { root, sceneId: "g1", prompt: "a diagram" },
      );

      expect(response.status).toBe(410);
      expect(response.body).toMatchObject({ code: "old-project" });
      expect(existsSync(path.join(root, "storyboard.json"))).toBe(false);
    } finally {
      rmSync(parent, { recursive: true, force: true });
    }
  });
});
