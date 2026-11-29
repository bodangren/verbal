import { createHash } from "node:crypto";
import { canonicalJson } from "@verbal/storyboard/hash";
import type { SlideCache } from "./cache";
import {
  SlideError,
  type SlideManifest,
  type SlideRenderRequest,
  type SlideRenderer,
  type SlideStillManifest,
} from "./types";

const PRECISION = 1_000_000;

function round(value: number): number {
  return Math.round(value * PRECISION) / PRECISION;
}

/**
 * Content hash for a slide render.
 *
 * Covers template, props, duration, and output geometry. The scene id is
 * excluded so renaming or reordering a scene keeps its cached frames.
 */
export function slideRequestHash(request: SlideRenderRequest): string {
  const payload = {
    template: request.template,
    props: request.props,
    durationSeconds: round(request.durationSeconds),
    fps: request.fps,
    width: request.width,
    height: request.height,
  };

  return createHash("sha256").update(canonicalJson(payload)).digest("hex");
}

/** Content hash for one still frame. Renderer identity is part of the key. */
export function slideStillHash(
  request: SlideRenderRequest,
  frame: number,
  rendererIdentity: string,
): string {
  const payload = {
    version: 1,
    slide: slideRequestHash(request),
    frame,
    renderer: rendererIdentity,
  };

  return createHash("sha256").update(canonicalJson(payload)).digest("hex");
}

export type SlideRenderDeps = {
  renderer: SlideRenderer;
  cache: SlideCache;
};

export type RenderOutcome =
  | {
      status: "rendered";
      hash: string;
      directory: string;
      manifest: SlideManifest;
      cached: boolean;
    }
  | { status: "placeholder"; hash: string; error: string };

export type StillRenderOutcome =
  | {
      status: "rendered";
      hash: string;
      directory: string;
      manifest: SlideStillManifest;
      cached: boolean;
    }
  | { status: "placeholder"; hash: string; error: string };

/**
 * Renders one scene, reusing cached frames when possible.
 *
 * A renderer failure becomes a placeholder so the rest of the storyboard can
 * still preview. Cancellation and timeouts are propagated instead: they are
 * the caller's decision, not a missing asset.
 */
export async function renderSceneSlide(
  deps: SlideRenderDeps,
  request: SlideRenderRequest,
  options: { signal?: AbortSignal } = {},
): Promise<RenderOutcome> {
  const hash = slideRequestHash(request);
  const directory = deps.cache.directory(hash);

  const cachedManifest = await deps.cache.readManifest(hash);
  if (cachedManifest !== null) {
    return { status: "rendered", hash, directory, manifest: cachedManifest, cached: true };
  }

  try {
    const manifest = await deps.renderer.render(request, {
      outputDirectory: directory,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });

    await deps.cache.writeManifest(hash, manifest);

    return { status: "rendered", hash, directory, manifest, cached: false };
  } catch (error) {
    if (error instanceof SlideError && (error.code === "cancelled" || error.code === "timeout")) {
      throw error;
    }

    return {
      status: "placeholder",
      hash,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

function stillMatches(
  manifest: SlideStillManifest,
  request: SlideRenderRequest,
  frame: number,
): boolean {
  return (
    manifest.frame === frame &&
    manifest.fps === request.fps &&
    manifest.width === request.width &&
    manifest.height === request.height
  );
}

function validateStillManifest(
  manifest: SlideStillManifest,
  request: SlideRenderRequest,
  frame: number,
): void {
  if (!stillMatches(manifest, request, frame)) {
    throw new SlideError("invalid-manifest", "still manifest does not match the request");
  }
  if (
    typeof manifest.file !== "string" ||
    manifest.file === "" ||
    manifest.file === "." ||
    manifest.file === ".." ||
    manifest.file.includes("/") ||
    manifest.file.includes("\\")
  ) {
    throw new SlideError("invalid-manifest", "still manifest has an invalid file name");
  }
}

/**
 * Renders one frame of one slide, reusing the content-addressed still cache.
 *
 * The key covers the slide content, duration, geometry, the frame index and the
 * renderer identity. A renderer that cannot render one still returns a
 * placeholder; cancellation and timeouts are propagated.
 */
export async function renderSceneStill(
  deps: SlideRenderDeps,
  request: SlideRenderRequest,
  frame: number,
  rendererIdentity: string,
  options: { signal?: AbortSignal } = {},
): Promise<StillRenderOutcome> {
  const frameCount = Math.max(1, Math.round(request.durationSeconds * request.fps));
  if (!Number.isInteger(frame) || frame < 0 || frame >= frameCount) {
    throw new SlideError(
      "invalid-frame",
      `frame ${frame} is outside the scene range 0..${frameCount - 1}`,
    );
  }

  const hash = slideStillHash(request, frame, rendererIdentity);
  const directory = deps.cache.directory(hash);

  const cachedManifest = await deps.cache.readStill(hash);
  if (cachedManifest !== null) {
    try {
      validateStillManifest(cachedManifest, request, frame);
      return { status: "rendered", hash, directory, manifest: cachedManifest, cached: true };
    } catch (error) {
      if (!(error instanceof SlideError)) {
        throw error;
      }
      // Invalid cached data is a miss; the render below replaces it.
    }
  }

  if (deps.renderer.renderStill === undefined) {
    return {
      status: "placeholder",
      hash,
      error: "renderer does not support single-frame renders",
    };
  }

  try {
    const manifest = await deps.renderer.renderStill(
      { ...request, frame },
      {
        outputDirectory: directory,
        ...(options.signal === undefined ? {} : { signal: options.signal }),
      },
    );

    validateStillManifest(manifest, request, frame);
    await deps.cache.writeStill(hash, manifest);

    return { status: "rendered", hash, directory, manifest, cached: false };
  } catch (error) {
    if (error instanceof SlideError && (error.code === "cancelled" || error.code === "timeout")) {
      throw error;
    }

    return {
      status: "placeholder",
      hash,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}
