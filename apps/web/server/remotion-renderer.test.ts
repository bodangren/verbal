import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { rendererDependenciesInstalled, rendererIdentity } from "./remotion-renderer";

const rendererPath = "/work/tools/remotion/render.mjs";
const bundlerPath = path.join(path.dirname(rendererPath), "node_modules", "@remotion", "bundler");

describe("rendererIdentity", () => {
  it("hashes current renderer and source contents, not a stale bundle stamp", () => {
    const directory = mkdtempSync(path.join(tmpdir(), "verbal-renderer-id-"));
    try {
      const rendererPath = path.join(directory, "render.mjs");
      const source = path.join(directory, "src", "Root.tsx");
      writeFileSync(rendererPath, "renderer-v1");
      mkdirSync(path.dirname(source), { recursive: true });
      writeFileSync(source, "template-v1");
      mkdirSync(path.join(directory, ".bundle"), { recursive: true });
      writeFileSync(path.join(directory, ".bundle", "source-hash.txt"), "stale-stamp");

      const first = rendererIdentity(rendererPath);
      writeFileSync(source, "template-v2");
      const second = rendererIdentity(rendererPath);

      expect(second).not.toBe(first);
      expect(first).not.toContain("stale-stamp");
      expect(second).not.toContain("stale-stamp");
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("is stable while the renderer and source are unchanged", () => {
    const directory = mkdtempSync(path.join(tmpdir(), "verbal-renderer-id-"));
    try {
      const rendererPath = path.join(directory, "render.mjs");
      writeFileSync(rendererPath, "renderer-v1");
      mkdirSync(path.join(directory, "src"), { recursive: true });
      writeFileSync(path.join(directory, "src", "Root.tsx"), "template-v1");

      expect(rendererIdentity(rendererPath)).toBe(rendererIdentity(rendererPath));
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});

describe("rendererDependenciesInstalled", () => {
  it("is true when the bundler folder exists beside the renderer", () => {
    const exists = vi.fn((candidate: string) => candidate === bundlerPath);

    expect(rendererDependenciesInstalled(rendererPath, exists)).toBe(true);
    expect(exists).toHaveBeenCalledWith(bundlerPath);
  });

  it("is false when the bundler folder is missing", () => {
    const exists = vi.fn(() => false);

    expect(rendererDependenciesInstalled(rendererPath, exists)).toBe(false);
  });
});
