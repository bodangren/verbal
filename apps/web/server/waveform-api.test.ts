import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import handler from "../pages/api/media/waveform";
import { createWaveformApi } from "./waveform-api";
import { makeTestProject, type TestProject } from "./test-project";

const ROOT = "/tmp/verbal-waveform";
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
const projects: TestProject[] = [];

function newProject(media = true): TestProject {
  const project = makeTestProject(
    media ? { media: { fileName: "take.mp4", bytes: "audio bytes" } } : {},
  );
  projects.push(project);
  return project;
}

afterEach(() => {
  for (const project of projects.splice(0)) project.cleanup();
});

describe("waveform service", () => {
  it("renders once and reuses the cached image afterwards", async () => {
    const project = newProject();
    const render = vi.fn(async () => undefined);
    let cached = false;

    const api = createWaveformApi({
      stat: async () => ({ size: 10, mtimeMs: 1 }),
      exists: async () => cached,
      render,
      read: async () => PNG,
      mkdir: async () => undefined,
    });

    const first = await api.image({ root: project.root });
    expect(render).toHaveBeenCalledTimes(1);
    expect(first.cachePath).toContain("/cache/waveform-");
    expect(first.bytes).toEqual(PNG);

    cached = true;
    await api.image({ root: project.root });
    expect(render).toHaveBeenCalledTimes(1);
  });

  it("falls back to a flat line when the source has no audio", async () => {
    const project = newProject();
    const render = vi.fn(async () => {
      throw new Error("Output file does not contain any stream");
    });
    const renderFlat = vi.fn(async () => undefined);

    const api = createWaveformApi({
      stat: async () => ({ size: 10, mtimeMs: 1 }),
      exists: async () => false,
      render,
      renderFlat,
      read: async () => PNG,
      mkdir: async () => undefined,
    });

    const image = await api.image({ root: project.root });

    expect(render).toHaveBeenCalledTimes(1);
    expect(renderFlat).toHaveBeenCalledTimes(1);
    expect(image.bytes).toEqual(PNG);
  });

  it("keys the cache on the source revision, so a re-import re-renders", async () => {
    const project = newProject();
    const render = vi.fn(async () => undefined);
    let mtimeMs = 1;

    const api = createWaveformApi({
      stat: async () => ({ size: 10, mtimeMs }),
      exists: async () => true,
      render,
      read: async () => PNG,
      mkdir: async () => undefined,
    });

    const before = await api.image({ root: project.root });
    mtimeMs = 2;
    const after = await api.image({ root: project.root });

    expect(after.cachePath).not.toBe(before.cachePath);
  });

  it("reports a project without media as not found", async () => {
    const project = newProject(false);
    const api = createWaveformApi();

    await expect(api.image({ root: project.root })).rejects.toThrow(/no media/i);
  });
});

describe("GET /api/media/waveform", () => {
  let server: ReturnType<typeof createServer>;
  let base = "";

  beforeAll(async () => {
    server = createServer((request, response) => {
      void handler(request, response);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it("rejects a relative root before rendering anything", async () => {
    const response = await fetch(`${base}/api/media/waveform?root=relative%2Fpath`);
    expect(response.status).toBe(400);
  });

  it("rejects another method", async () => {
    const response = await fetch(`${base}/api/media/waveform?root=${encodeURIComponent(ROOT)}`, {
      method: "POST",
    });
    expect(response.status).toBe(405);
  });
});
