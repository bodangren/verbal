import { existsSync, statSync } from "node:fs";
import path from "node:path";
import { ProjectError, type FileSystem, type JobRegistry } from "@verbal/core";
import { probeMedia, runCommand, type MediaInfo } from "@verbal/media";
import {
  createFileSlideCache,
  renderSceneStill,
  type PreviewGeometry,
  type SlideRenderer,
  type SlideRenderRequest,
} from "@verbal/compose";
import { effectiveVisual, type BeatCue } from "@verbal/storyboard";
import { project } from "@verbal/sequence";
import { cueContextOf, cueWordOf, resolveStoryboard, type AnchorContext } from "./anchor-resolve";
import { failure, messageOf } from "./api-errors";
import type { ApiResponse } from "./jobs-api";
import { cueSecondsInSlice, resolvePropCues } from "./prop-cues";
import {
  parseMediaContext,
  readMediaContext,
  readProjectSequence,
  readSourceTiming,
  readStoryboardSnapshot,
  staleStoryboardVersionIfChanged,
  type ProjectSequence,
  type SequenceAt,
} from "./storyboard-api";
import { computeSceneSlices, wordPositions } from "./talk-ranges";
import { asRecord, requireAbsolutePath, requireString } from "./validation";

export type LookResult = {
  sceneId: string;
  frame: number;
  seconds: number;
  cueWordId: string | null;
  fps: number;
  width: number;
  height: number;
  path: string;
  cached: boolean;
  firstPictureMs: number;
  hash: string;
};

export type LookDeps = {
  fs: FileSystem;
  registry: JobRegistry;
  renderer: SlideRenderer;
  rendererIdentity: string;
  rendererReady?: () => boolean;
  readProject?: (root: string, at?: SequenceAt) => ProjectSequence;
  /** Reads source streams. Defaults to ffprobe; injected in tests. */
  probe?: (file: string) => Promise<MediaInfo>;
  now?: () => number;
};

function sliceSeconds(
  items: readonly {
    kind: string;
    startSeconds?: number;
    endSeconds?: number;
    durationSeconds?: number;
  }[],
): number {
  return items.reduce(
    (sum, item) =>
      sum +
      (item.kind === "video"
        ? (item.endSeconds ?? 0) - (item.startSeconds ?? 0)
        : (item.durationSeconds ?? 0)),
    0,
  );
}

function readGeometry(value: unknown): PreviewGeometry {
  const record = asRecord(value);
  const fps = record.fps === undefined ? 30 : record.fps;
  const width = record.width === undefined ? 1920 : record.width;
  const height = record.height === undefined ? 1080 : record.height;

  if (typeof fps !== "number" || !Number.isFinite(fps) || fps <= 0) {
    throw new ProjectError("invalid-document", "geometry.fps must be a positive number");
  }
  if (typeof width !== "number" || !Number.isInteger(width) || width < 2) {
    throw new ProjectError("invalid-document", "geometry.width must be an integer of at least 2");
  }
  if (typeof height !== "number" || !Number.isInteger(height) || height < 2) {
    throw new ProjectError("invalid-document", "geometry.height must be an integer of at least 2");
  }

  return { fps, width, height };
}

function readSeconds(value: unknown): number | undefined {
  if (value === undefined || value === null || value === "") {
    return undefined;
  }
  const seconds = typeof value === "number" ? value : Number(String(value));
  if (!Number.isFinite(seconds) || seconds < 0) {
    throw new ProjectError("invalid-document", "seconds must be a finite non-negative number");
  }
  return seconds;
}

function readOptionalString(value: unknown, field: string): string | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (typeof value !== "string" || value.trim() === "") {
    throw new ProjectError("invalid-document", `${field} must be a non-empty string`);
  }
  return value.trim();
}

/** Validates the shape of a beat cue. Resolution belongs to the anchor resolver. */
function beatCueShape(body: Record<string, unknown>): { cue?: BeatCue; invalid?: true } {
  const hasCue = ["cueBeatId", "cueTokenIndex", "cueScriptRevision"].some(
    (field) => body[field] !== undefined,
  );
  if (!hasCue) {
    return {};
  }
  if (typeof body.cueBeatId !== "string" || body.cueBeatId.trim() === "") {
    return { invalid: true };
  }
  if (typeof body.cueScriptRevision !== "string" || body.cueScriptRevision.trim() === "") {
    return { invalid: true };
  }
  const index = body.cueTokenIndex;
  if (index !== undefined && (typeof index !== "number" || !Number.isInteger(index) || index < 0)) {
    return { invalid: true };
  }
  return {
    cue: {
      cueBeatId: body.cueBeatId,
      cueScriptRevision: body.cueScriptRevision,
      ...(index === undefined ? {} : { cueTokenIndex: index }),
    },
  };
}

function unresolvedResponse(sceneId: string, reason: string): ApiResponse {
  return {
    status: 422,
    body: {
      code: "unresolved-anchor",
      error: `scene ${sceneId}: ${reason}`,
      sceneIds: [sceneId],
      reasons: { [sceneId]: reason },
    },
  };
}

async function failJob(registry: JobRegistry, jobId: string, error: string): Promise<void> {
  try {
    await registry.fail(jobId, error);
  } catch {
    // A cancelled job is already terminal; keep the render failure out of the way.
  }
}

type LookRun = {
  deps: LookDeps;
  jobId: string;
  cacheRoot: string;
  request: SlideRenderRequest;
  frame: number;
  seconds: number;
  cueWordId?: string;
  signal: AbortSignal | undefined;
};

async function runLook(input: LookRun): Promise<void> {
  const { deps, jobId, cacheRoot, request, frame } = input;
  const now = deps.now ?? Date.now;
  const started = now();
  const registry = deps.registry;

  try {
    await registry.start(jobId);
    const cache = createFileSlideCache(deps.fs, cacheRoot);
    const outcome = await renderSceneStill(
      { renderer: deps.renderer, cache },
      request,
      frame,
      deps.rendererIdentity,
      input.signal === undefined ? {} : { signal: input.signal },
    );

    if (outcome.status !== "rendered") {
      await failJob(registry, jobId, outcome.error);
      return;
    }

    const pngPath = path.join(outcome.directory, outcome.manifest.file);
    const relative = path.relative(cacheRoot, pngPath);
    if (relative === "" || relative.startsWith("..") || path.isAbsolute(relative)) {
      throw new Error("still path is outside the slide cache");
    }
    if (!existsSync(pngPath) || statSync(pngPath).size === 0) {
      throw new Error("still file is missing or empty");
    }

    const result: LookResult = {
      sceneId: request.sceneId,
      frame,
      seconds: input.seconds,
      cueWordId: input.cueWordId ?? null,
      fps: request.fps,
      width: request.width,
      height: request.height,
      path: pngPath,
      cached: outcome.cached,
      firstPictureMs: Math.max(0, now() - started),
      hash: outcome.hash,
    };
    await registry.complete(jobId, result);
  } catch (error) {
    await failJob(registry, jobId, messageOf(error));
  }
}

/**
 * Starts one asynchronous single-frame look at a slide scene.
 *
 * The frame time is the real export cue time for a cue word, or seconds from
 * the start of the scene. Only slide scenes with a Remotion template are
 * supported. The still goes through the content-addressed slide cache.
 */
export async function startLook(deps: LookDeps, input: unknown): Promise<ApiResponse> {
  try {
    const body = asRecord(input);
    const root = requireAbsolutePath(body.root, "root");
    const sceneId = requireString(body.sceneId, "sceneId");
    const cueWordId = readOptionalString(body.cueWordId, "cueWordId");
    const beatCue = beatCueShape(body);
    if (beatCue.invalid === true) {
      return {
        status: 400,
        body: { error: "a beat cue needs cueBeatId and cueScriptRevision with an optional cueTokenIndex" },
      };
    }
    const seconds = readSeconds(body.seconds);
    const selectorCount = [cueWordId, beatCue.cue, seconds].filter((value) => value !== undefined).length;
    if (selectorCount > 1) {
      return { status: 400, body: { error: "use one of cueWordId, a beat cue, or seconds" } };
    }
    const geometry = readGeometry(body.geometry);

    if (deps.rendererReady !== undefined && !deps.rendererReady()) {
      return {
        status: 503,
        body: { error: "the Remotion renderer is not installed" },
      };
    }
    if (deps.renderer.renderStill === undefined) {
      return {
        status: 501,
        body: { error: "renderer does not support single-frame renders" },
      };
    }

    const media = readMediaContext(
      root,
      parseMediaContext(body.context),
      deps.readProject ?? readProjectSequence,
    );
    if (media.refused !== undefined) {
      return media.refused;
    }
    if (!media.loaded.snapshot.ok) {
      return media.loaded.snapshot.response;
    }
    const snapshot = await readStoryboardSnapshot(deps.fs, root);
    const stale = staleStoryboardVersionIfChanged(media.context, snapshot);
    if (stale !== undefined) {
      return stale;
    }
    const { state, words } = media.loaded.snapshot.snapshot;
    const source = media.loaded.source;
    const probe = deps.probe ?? ((file: string) => probeMedia(runCommand, file));
    const timing = source === null
      ? { hasAudio: true }
      : await readSourceTiming(probe, root, source);
    const storyboard = snapshot.document;
    const scene = storyboard.scenes.find((candidate) => candidate.id === sceneId);

    if (scene === undefined) {
      return {
        status: 404,
        body: { code: "unknown-scene", error: `unknown scene: ${sceneId}` },
      };
    }
    const visual = effectiveVisual(scene);
    if (visual !== "slide" || scene.template === undefined) {
      return {
        status: 422,
        body: {
          code: "unsupported-scene",
          error: `look scene supports slide scenes only; ${sceneId} is ${visual}`,
        },
      };
    }

    const context: AnchorContext | null = media.anchor;
    const resolved = resolveStoryboard(storyboard, context);
    const reason = resolved.reasons.get(sceneId);
    if (reason !== undefined) {
      return unresolvedResponse(sceneId, reason);
    }
    const slices = computeSceneSlices({
      state,
      words,
      scenes: resolved.anchors,
      fps: geometry.fps,
      ...(timing.videoDurationSeconds === undefined
        ? {}
        : { sourceVideoDurationSeconds: timing.videoDurationSeconds }),
      ...(timing.fps === undefined ? {} : { sourceFps: timing.fps }),
    });
    const slice = slices.find((candidate) => candidate.id === sceneId);
    if (slice === undefined || slice.items.length === 0) {
      return {
        status: 422,
        body: { code: "no-scene-slice", error: `scene has no playable slice: ${sceneId}` },
      };
    }

    const duration = sliceSeconds(slice.items);
    if (!Number.isFinite(duration) || duration <= 0) {
      return {
        status: 422,
        body: { code: "no-scene-slice", error: `scene has no playable slice: ${sceneId}` },
      };
    }

    let cueWord: string | undefined = cueWordId;
    if (beatCue.cue !== undefined) {
      const cueContext = cueContextOf(context);
      const resolution =
        cueContext === undefined
          ? { ok: false as const, reason: "stale-cue" }
          : cueWordOf(
              beatCue.cue,
              cueContext.scriptRevision,
              cueContext.tokenMaps,
              cueContext.beatIssues,
            );
      if (!resolution.ok) {
        return {
          status: 422,
          body: {
            code: "unresolved-anchor",
            error: `scene ${sceneId}: ${resolution.reason}`,
            sceneIds: [sceneId],
            reasons: { [sceneId]: resolution.reason },
          },
        };
      }
      cueWord = resolution.wordId;
    }

    let resolvedSeconds: number;
    if (cueWord !== undefined) {
      const word = words.find((candidate) => candidate.id === cueWord);
      if (word === undefined) {
        return {
          status: 422,
          body: { code: "unknown-cue-word", error: `unknown cue word: ${cueWord}` },
        };
      }
      const cue = cueSecondsInSlice(slice.items, word.start);
      if (cue === null) {
        return {
          status: 422,
          body: {
            code: "cue-not-in-scene",
            error: `cue word does not play in scene ${sceneId}: ${cueWord}`,
          },
        };
      }
      resolvedSeconds = cue;
    } else if (seconds !== undefined) {
      if (seconds > duration + 1e-9) {
        return {
          status: 422,
          body: {
            code: "out-of-range",
            error: `seconds ${seconds} is outside scene ${sceneId} (0..${duration})`,
          },
        };
      }
      resolvedSeconds = seconds;
    } else {
      resolvedSeconds = 0;
    }

    const frameCount = Math.max(1, Math.round(duration * geometry.fps));
    const frame = Math.min(frameCount - 1, Math.max(0, Math.round(resolvedSeconds * geometry.fps)));
    const request: SlideRenderRequest = {
      sceneId,
      template: scene.template,
      props: resolvePropCues(
        scene.props ?? {},
        wordPositions(state, project(state, words)),
        slice.items,
        cueContextOf(context),
      ),
      durationSeconds: duration,
      fps: geometry.fps,
      width: geometry.width,
      height: geometry.height,
    };

    const job = await deps.registry.create("look");
    const signal = deps.registry.signalOf(job.id);
    void runLook({
      deps,
      jobId: job.id,
      cacheRoot: path.join(root, "cache", "slides"),
      request,
      frame,
      seconds: resolvedSeconds,
      ...(cueWord === undefined ? {} : { cueWordId: cueWord }),
      signal,
    });

    return { status: 202, body: job };
  } catch (error) {
    return failure(error);
  }
}
