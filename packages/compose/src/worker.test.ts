import { describe, expect, it } from "vitest";
import type {
  SlideManifest,
  SlideRenderRequest,
  SlideStillManifest,
  SlideStillRequest,
} from "./types";
import { createProcessRenderer, type ProcessRunner } from "./worker";

const REQUEST: SlideRenderRequest = {
  sceneId: "s1",
  template: "title",
  props: { title: "Hello" },
  durationSeconds: 3,
  fps: 30,
  width: 1920,
  height: 1080,
};

const MANIFEST: SlideManifest = {
  frames: 90,
  fps: 30,
  width: 1920,
  height: 1080,
  hasAlpha: true,
  pattern: "frame-%04d.png",
};

const STILL: SlideStillManifest = {
  frame: 10,
  fps: 30,
  width: 1920,
  height: 1080,
  hasAlpha: true,
  file: "still.png",
};

const STILL_REQUEST: SlideStillRequest = { ...REQUEST, frame: 10 };

describe("createProcessRenderer", () => {
  it("passes the request as JSON and parses the manifest", async () => {
    const calls: { file: string; args: readonly string[]; input: string }[] = [];

    const run: ProcessRunner = async (file, args, options) => {
      calls.push({ file, args, input: options.input });
      return { stdout: JSON.stringify(MANIFEST), stderr: "" };
    };

    const renderer = createProcessRenderer({
      command: "node",
      args: ["tools/render.mjs"],
      run,
    });

    const manifest = await renderer.render(REQUEST, { outputDirectory: "/cache/x" });

    expect(manifest).toEqual(MANIFEST);
    expect(calls[0]?.file).toBe("node");
    expect(calls[0]?.args).toEqual(["tools/render.mjs"]);

    const input = JSON.parse(calls[0]?.input ?? "{}") as Record<string, unknown>;
    expect(input).toMatchObject({
      template: "title",
      outputDirectory: "/cache/x",
      durationSeconds: 3,
    });
  });

  it("passes a still request as JSON and parses the still manifest", async () => {
    const calls: { input: string }[] = [];
    const run: ProcessRunner = async (_file, _args, options) => {
      calls.push({ input: options.input });
      return { stdout: JSON.stringify(STILL), stderr: "" };
    };
    const renderer = createProcessRenderer({ command: "node", run });

    const manifest = await renderer.renderStill?.(STILL_REQUEST, {
      outputDirectory: "/cache/x",
    });

    expect(manifest).toEqual(STILL);
    const input = JSON.parse(calls[0]?.input ?? "{}") as Record<string, unknown>;
    expect(input).toMatchObject({
      mode: "still",
      frame: 10,
      template: "title",
      outputDirectory: "/cache/x",
    });
  });

  it("rejects a still file that escapes the cache directory", async () => {
    const run: ProcessRunner = async () => ({
      stdout: JSON.stringify({ ...STILL, file: "../still.png" }),
      stderr: "",
    });
    const renderer = createProcessRenderer({ command: "node", run });

    await expect(
      renderer.renderStill?.(STILL_REQUEST, { outputDirectory: "/cache/x" }),
    ).rejects.toMatchObject({ code: "invalid-manifest" });
  });

  it("rejects an unreadable manifest", async () => {
    const run: ProcessRunner = async () => ({ stdout: "not json", stderr: "" });
    const renderer = createProcessRenderer({ command: "node", run });

    await expect(renderer.render(REQUEST, { outputDirectory: "/c" })).rejects.toMatchObject({
      code: "invalid-manifest",
    });
  });

  it("rejects a manifest with impossible geometry", async () => {
    const run: ProcessRunner = async () => ({
      stdout: JSON.stringify({ ...MANIFEST, frames: 0 }),
      stderr: "",
    });
    const renderer = createProcessRenderer({ command: "node", run });

    await expect(renderer.render(REQUEST, { outputDirectory: "/c" })).rejects.toMatchObject({
      code: "invalid-manifest",
    });
  });

  it("times out a render that never finishes", async () => {
    const run: ProcessRunner = (_file, _args, options) =>
      new Promise((_resolve, reject) => {
        options.signal?.addEventListener("abort", () => reject(new Error("aborted")));
      });

    const renderer = createProcessRenderer({ command: "node", run, timeoutMs: 5 });

    await expect(renderer.render(REQUEST, { outputDirectory: "/c" })).rejects.toMatchObject({
      code: "timeout",
    });
  });

  it("reports cancellation", async () => {
    const controller = new AbortController();
    const run: ProcessRunner = (_file, _args, options) =>
      new Promise((_resolve, reject) => {
        options.signal?.addEventListener("abort", () => reject(new Error("aborted")));
      });

    const renderer = createProcessRenderer({ command: "node", run, timeoutMs: 10_000 });
    const promise = renderer.render(REQUEST, {
      outputDirectory: "/c",
      signal: controller.signal,
    });

    controller.abort();

    await expect(promise).rejects.toMatchObject({ code: "cancelled" });
  });
});
