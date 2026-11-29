import { describe, expect, it, vi } from "vitest";
import { createMemorySlideCache } from "./cache";
import { renderSceneSlide, renderSceneStill, slideRequestHash, slideStillHash } from "./slides";
import {
  SlideError,
  type SlideManifest,
  type SlideRenderRequest,
  type SlideRenderer,
  type SlideStillManifest,
} from "./types";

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

const STILL_MANIFEST: SlideStillManifest = {
  frame: 10,
  fps: 30,
  width: 1920,
  height: 1080,
  hasAlpha: true,
  file: "still.png",
};

function renderer(render: SlideRenderer["render"] = async () => MANIFEST): SlideRenderer {
  return { render: vi.fn(render) };
}

function stillRenderer(
  renderStill: NonNullable<SlideRenderer["renderStill"]> = async () => STILL_MANIFEST,
): SlideRenderer {
  return { render: vi.fn(async () => MANIFEST), renderStill: vi.fn(renderStill) };
}

describe("slideRequestHash", () => {
  it("ignores the scene id", () => {
    expect(slideRequestHash(REQUEST)).toBe(slideRequestHash({ ...REQUEST, sceneId: "other" }));
  });

  it("changes when the duration changes", () => {
    expect(slideRequestHash(REQUEST)).not.toBe(
      slideRequestHash({ ...REQUEST, durationSeconds: 4 }),
    );
  });

  it("changes when the output geometry changes", () => {
    expect(slideRequestHash(REQUEST)).not.toBe(slideRequestHash({ ...REQUEST, width: 1280 }));
  });

  it("returns a stable hexadecimal digest", () => {
    expect(slideRequestHash(REQUEST)).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("slideStillHash", () => {
  it("ignores the scene id and changes with the frame, content and renderer", () => {
    const base = slideStillHash(REQUEST, 10, "renderer-a");

    expect(base).toMatch(/^[0-9a-f]{64}$/);
    expect(slideStillHash({ ...REQUEST, sceneId: "other" }, 10, "renderer-a")).toBe(base);
    expect(slideStillHash(REQUEST, 11, "renderer-a")).not.toBe(base);
    expect(slideStillHash({ ...REQUEST, props: { title: "Other" } }, 10, "renderer-a")).not.toBe(
      base,
    );
    expect(slideStillHash({ ...REQUEST, width: 1280 }, 10, "renderer-a")).not.toBe(base);
    expect(slideStillHash(REQUEST, 10, "renderer-b")).not.toBe(base);
  });
});

describe("renderSceneStill", () => {
  it("renders one frame on a miss and records the still", async () => {
    const cache = createMemorySlideCache("/cache");
    const slideRenderer = stillRenderer();

    const outcome = await renderSceneStill(
      { renderer: slideRenderer, cache },
      REQUEST,
      10,
      "renderer-a",
    );

    expect(outcome).toMatchObject({ status: "rendered", cached: false });
    expect(slideRenderer.renderStill).toHaveBeenCalledWith(
      { ...REQUEST, frame: 10 },
      { outputDirectory: `/cache/${slideStillHash(REQUEST, 10, "renderer-a")}` },
    );
    expect(await cache.readStill(slideStillHash(REQUEST, 10, "renderer-a"))).toEqual(
      STILL_MANIFEST,
    );
  });

  it("uses the cache on a hit", async () => {
    const cache = createMemorySlideCache("/cache");
    const hash = slideStillHash(REQUEST, 10, "renderer-a");
    await cache.writeStill(hash, STILL_MANIFEST);
    const slideRenderer = stillRenderer();

    const outcome = await renderSceneStill(
      { renderer: slideRenderer, cache },
      REQUEST,
      10,
      "renderer-a",
    );

    expect(outcome).toMatchObject({ status: "rendered", cached: true });
    expect(slideRenderer.renderStill).not.toHaveBeenCalled();
  });

  it("rejects a frame outside the scene", async () => {
    const cache = createMemorySlideCache("/cache");
    const slideRenderer = stillRenderer();

    await expect(
      renderSceneStill({ renderer: slideRenderer, cache }, REQUEST, -1, "renderer-a"),
    ).rejects.toMatchObject({ code: "invalid-frame" });
    await expect(
      renderSceneStill({ renderer: slideRenderer, cache }, REQUEST, 90, "renderer-a"),
    ).rejects.toMatchObject({ code: "invalid-frame" });
  });

  it("returns a placeholder when the renderer has no still support", async () => {
    const outcome = await renderSceneStill(
      { renderer: renderer(), cache: createMemorySlideCache("/cache") },
      REQUEST,
      0,
      "renderer-a",
    );

    expect(outcome).toMatchObject({ status: "placeholder" });
  });

  it("rejects a still file that escapes the cache directory", async () => {
    const outcome = await renderSceneStill(
      {
        renderer: stillRenderer(async () => ({ ...STILL_MANIFEST, file: "../still.png" })),
        cache: createMemorySlideCache("/cache"),
      },
      REQUEST,
      10,
      "renderer-a",
    );

    expect(outcome).toMatchObject({ status: "placeholder" });
  });

  it("re-renders when a cached still manifest is invalid", async () => {
    const cache = createMemorySlideCache("/cache");
    const hash = slideStillHash(REQUEST, 10, "renderer-a");
    await cache.writeStill(hash, { ...STILL_MANIFEST, file: "../still.png" });
    const slideRenderer = stillRenderer();

    const outcome = await renderSceneStill(
      { renderer: slideRenderer, cache },
      REQUEST,
      10,
      "renderer-a",
    );

    expect(outcome).toMatchObject({ status: "rendered", cached: false });
    expect(slideRenderer.renderStill).toHaveBeenCalledTimes(1);
  });

  it("does not reuse a still across renderer identities", async () => {
    const cache = createMemorySlideCache("/cache");
    const slideRenderer = stillRenderer();

    await renderSceneStill({ renderer: slideRenderer, cache }, REQUEST, 10, "renderer-a");
    const second = await renderSceneStill(
      { renderer: slideRenderer, cache },
      REQUEST,
      10,
      "renderer-b",
    );

    expect(second).toMatchObject({ status: "rendered", cached: false });
    expect(slideRenderer.renderStill).toHaveBeenCalledTimes(2);
  });
});

describe("renderSceneSlide", () => {
  it("renders on a cache miss and records the manifest", async () => {
    const cache = createMemorySlideCache("/cache");
    const slideRenderer = renderer();

    const outcome = await renderSceneSlide({ renderer: slideRenderer, cache }, REQUEST);

    expect(outcome).toMatchObject({ status: "rendered", cached: false });
    expect(slideRenderer.render).toHaveBeenCalledTimes(1);
    expect(await cache.readManifest(slideRequestHash(REQUEST))).toEqual(MANIFEST);
  });

  it("uses the cache on a hit without invoking the renderer", async () => {
    const cache = createMemorySlideCache("/cache");
    await cache.writeManifest(slideRequestHash(REQUEST), MANIFEST);
    const slideRenderer = renderer();

    const outcome = await renderSceneSlide({ renderer: slideRenderer, cache }, REQUEST);

    expect(outcome).toMatchObject({ status: "rendered", cached: true });
    expect(slideRenderer.render).not.toHaveBeenCalled();
  });

  it("returns a placeholder when the renderer fails", async () => {
    const cache = createMemorySlideCache("/cache");
    const slideRenderer = renderer(async () => {
      throw new Error("chromium crashed");
    });

    const outcome = await renderSceneSlide({ renderer: slideRenderer, cache }, REQUEST);

    expect(outcome).toMatchObject({ status: "placeholder", error: "chromium crashed" });
  });

  it("propagates cancellation instead of returning a placeholder", async () => {
    const cache = createMemorySlideCache("/cache");
    const slideRenderer = renderer(async () => {
      throw new SlideError("cancelled", "cancelled");
    });

    await expect(
      renderSceneSlide({ renderer: slideRenderer, cache }, REQUEST),
    ).rejects.toMatchObject({ code: "cancelled" });
  });

  it("passes the cache directory and signal to the renderer", async () => {
    const cache = createMemorySlideCache("/cache");
    const signal = new AbortController().signal;
    const render = vi.fn(async (_request, options) => {
      expect(options.outputDirectory).toBe(`/cache/${slideRequestHash(REQUEST)}`);
      expect(options.signal).toBe(signal);
      return MANIFEST;
    });

    await renderSceneSlide({ renderer: { render }, cache }, REQUEST, { signal });
  });
});
