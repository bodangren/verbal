import path from "node:path";
import type { AssemblyStep } from "./assemble";
import type { SlideCache } from "./cache";
import type { CompositeAudio, CompositeCodecs, CompositeRequest } from "./composite";
import { buildCompositeArgs } from "./composite";
import { buildSilenceArgs, buildVideoRangeArgs } from "./video-range";
import type { PreviewGeometry } from "./preview";
import { renderSceneSlide } from "./slides";
import { buildSliceMediaArgs, type SliceMediaItem } from "./slice-media";
import type { SlideRenderer } from "./types";

/** Template and props for one scene, or an already-rendered asset. */
export type StepScene = {
  template?: string;
  props?: Record<string, unknown>;
  /** Absolute path to a generated or user asset used as the slide. */
  assetPath?: string;
  /** Image assets loop for the scene duration; video assets are trimmed. */
  assetKind?: "image" | "video";
  /** Layout of this scene's composite. Falls back to the deps layout. */
  layout?: "speaker-inset" | "side-by-side" | "full-frame";
  /** Cut this source range full-frame with its own audio (talk scenes). */
  videoRange?: { input: string; startSeconds: number; durationSeconds: number };
  /** Render a black frame with silent audio (inserted air). */
  silence?: boolean;
  /**
   * Media of this scene's compiled slice (spec S6-14).
   *
   * A slide or asset scene shows its visual over this media, so the slice's
   * speech plays once and never twice, and the speaker-inset layout still
   * receives a speaker video.
   */
  sliceMedia?: {
    input: string;
    items: readonly SliceMediaItem[];
    hasAudio?: boolean;
    hasVideo?: boolean;
  };
};

/** Runs one ffmpeg subprocess; the signal aborts the child when cancelled. */
export type FfmpegRun = (
  file: string,
  args: readonly string[],
  options: { signal?: AbortSignal },
) => Promise<unknown>;

export type RenderStepDeps = {
  renderer: SlideRenderer;
  cache: SlideCache;
  /** Runs ffmpeg; injected so the adapter stays testable. */
  run: FfmpegRun;
  workDirectory: string;
  geometry: PreviewGeometry;
  speaker: { input: string; hasAudio?: boolean };
  audio: CompositeAudio;
  scenes: ReadonlyMap<string, StepScene>;
  /** Layout for storyboard scenes; brand steps are always full-frame. */
  sceneLayout?: "speaker-inset" | "side-by-side" | "full-frame";
  codecs?: CompositeCodecs;
  /** Cancellation signal threaded into every ffmpeg run and slide render. */
  signal?: AbortSignal;
};

export type StepAdapterErrorCode = "missing-scene" | "slide-failed";

/** Error raised when one assembly step cannot be produced. */
export class StepAdapterError extends Error {
  readonly code: StepAdapterErrorCode;

  constructor(code: StepAdapterErrorCode, message: string) {
    super(message);
    this.name = "StepAdapterError";
    this.code = code;
  }
}

function slideFor(
  step: AssemblyStep,
  scenes: ReadonlyMap<string, StepScene>,
): { sceneId: string; template: string; props: Record<string, unknown> } {
  if (step.kind === "brand") {
    return {
      sceneId: `brand-${step.role}`,
      template: "title",
      props: {
        title: step.text,
        ...(step.subtitle === undefined ? {} : { subtitle: step.subtitle }),
      },
    };
  }

  if (step.kind === "preview-card") {
    return { sceneId: "preview-card", template: "title", props: { title: step.text } };
  }

  const scene = scenes.get(step.sceneId);
  if (scene === undefined) {
    throw new StepAdapterError("missing-scene", `unknown scene: ${step.sceneId}`);
  }
  if (scene.template === undefined) {
    throw new StepAdapterError(
      "missing-scene",
      `scene ${step.sceneId} has neither a template nor an asset`,
    );
  }

  return { sceneId: step.sceneId, template: scene.template, props: scene.props ?? {} };
}

/** Seeks the speaker to the scene start; brand steps need no seek. */
function speakerFor(
  step: AssemblyStep,
  speaker: { input: string; hasAudio?: boolean },
): { input: string; seekSeconds?: number; hasAudio: boolean } {
  const start = step.kind === "scene" ? (step.startSeconds ?? 0) : 0;
  const hasAudio = speaker.hasAudio !== false;
  return start > 0
    ? { input: speaker.input, seekSeconds: start, hasAudio }
    : { input: speaker.input, hasAudio };
}

/**
 * Builds the concrete step renderer used by assembly.
 *
 * Brand steps render a Remotion title full-frame; storyboard scenes render
 * their template and composite the keyed speaker over it. Slides go through
 * the content-addressed cache, so repeat exports reuse frames.
 */
export function createStepRenderer(deps: RenderStepDeps): (step: AssemblyStep, index: number) => Promise<string> {
  return async (step, index) => {
    const outputPath = path.join(
      deps.workDirectory,
      `step-${String(index).padStart(3, "0")}.mp4`,
    );

    const scene = step.kind === "scene" ? deps.scenes.get(step.sceneId) : undefined;

    if (step.kind === "scene" && scene === undefined) {
      throw new StepAdapterError("missing-scene", `unknown scene: ${step.sceneId}`);
    }

    if (scene?.silence === true) {
      await deps.run(
        "ffmpeg",
        buildSilenceArgs({
          durationSeconds: step.durationSeconds,
          outputPath,
          width: deps.geometry.width,
          height: deps.geometry.height,
          fps: deps.geometry.fps,
          ...(deps.codecs?.videoCodec === undefined
            ? {}
            : { videoCodec: deps.codecs.videoCodec }),
          ...(deps.codecs?.audioCodec === undefined
            ? {}
            : { audioCodec: deps.codecs.audioCodec }),
          ...(deps.codecs?.videoArgs === undefined ? {} : { videoArgs: deps.codecs.videoArgs }),
          ...(deps.codecs?.audioArgs === undefined ? {} : { audioArgs: deps.codecs.audioArgs }),
        }),
        { signal: deps.signal },
      );
      return outputPath;
    }

    if (scene?.videoRange !== undefined) {
      await deps.run(
        "ffmpeg",
        buildVideoRangeArgs({
          input: scene.videoRange.input,
          startSeconds: scene.videoRange.startSeconds,
          durationSeconds: step.durationSeconds,
          outputPath,
          width: deps.geometry.width,
          height: deps.geometry.height,
          fps: deps.geometry.fps,
          hasAudio: deps.speaker.hasAudio !== false,
          ...(deps.codecs?.videoCodec === undefined
            ? {}
            : { videoCodec: deps.codecs.videoCodec }),
          ...(deps.codecs?.audioCodec === undefined
            ? {}
            : { audioCodec: deps.codecs.audioCodec }),
          ...(deps.codecs?.videoArgs === undefined ? {} : { videoArgs: deps.codecs.videoArgs }),
          ...(deps.codecs?.audioArgs === undefined ? {} : { audioArgs: deps.codecs.audioArgs }),
        }),
        { signal: deps.signal },
      );
      return outputPath;
    }

    // A slide or asset scene shows its visual over the media of its slice, so
    // the source speech of that slice plays exactly once and the layout still
    // receives a speaker video (spec S6-14).
    let speaker = speakerFor(step, deps.speaker);
    if (scene?.sliceMedia !== undefined) {
      const mediaPath = path.join(
        deps.workDirectory,
        `slice-media-${String(index).padStart(3, "0")}.mp4`,
      );
      await deps.run(
        "ffmpeg",
        buildSliceMediaArgs({
          input: scene.sliceMedia.input,
          items: scene.sliceMedia.items,
          outputPath: mediaPath,
          width: deps.geometry.width,
          height: deps.geometry.height,
          fps: deps.geometry.fps,
          ...(scene.sliceMedia.hasAudio === undefined
            ? {}
            : { hasAudio: scene.sliceMedia.hasAudio }),
          ...(scene.sliceMedia.hasVideo === undefined
            ? {}
            : { hasVideo: scene.sliceMedia.hasVideo }),
          ...(deps.codecs?.videoCodec === undefined
            ? {}
            : { videoCodec: deps.codecs.videoCodec }),
          ...(deps.codecs?.audioCodec === undefined
            ? {}
            : { audioCodec: deps.codecs.audioCodec }),
          ...(deps.codecs?.videoArgs === undefined ? {} : { videoArgs: deps.codecs.videoArgs }),
          ...(deps.codecs?.audioArgs === undefined ? {} : { audioArgs: deps.codecs.audioArgs }),
        }),
        { signal: deps.signal },
      );
      speaker = { input: mediaPath, hasAudio: true };
    }

    // An asset-backed scene skips the renderer entirely: the image already
    // exists, so it only needs the composite.
    if (scene?.assetPath !== undefined) {
      const assetRequest: CompositeRequest = {
        outputPath,
        width: deps.geometry.width,
        height: deps.geometry.height,
        fps: deps.geometry.fps,
        durationSeconds: step.durationSeconds,
        layout: scene.layout ?? deps.sceneLayout ?? "speaker-inset",
        slide:
          scene.assetKind === "video"
            ? { input: scene.assetPath }
            : { input: scene.assetPath, loop: true },
        speaker,
        key: {},
        audio: deps.audio,
        ...(deps.codecs === undefined ? {} : { codecs: deps.codecs }),
      };

      await deps.run("ffmpeg", buildCompositeArgs(assetRequest), { signal: deps.signal });
      return outputPath;
    }

    const slide = slideFor(step, deps.scenes);

    const outcome = await renderSceneSlide(
      { renderer: deps.renderer, cache: deps.cache },
      {
        sceneId: slide.sceneId,
        template: slide.template,
        props: slide.props,
        durationSeconds: step.durationSeconds,
        fps: deps.geometry.fps,
        width: deps.geometry.width,
        height: deps.geometry.height,
      },
      { signal: deps.signal },
    );

    if (outcome.status !== "rendered") {
      throw new StepAdapterError(
        "slide-failed",
        `step ${index} (${step.kind}) failed to render: ${outcome.error}`,
      );
    }

    const request: CompositeRequest = {
      outputPath,
      width: deps.geometry.width,
      height: deps.geometry.height,
      fps: deps.geometry.fps,
      durationSeconds: step.durationSeconds,
      mute: step.kind === "brand" || step.kind === "preview-card",
      layout:
        step.kind === "brand" || step.kind === "preview-card"
          ? "full-frame"
          : (scene?.layout ?? deps.sceneLayout ?? "speaker-inset"),
      slide: {
        input: path.join(outcome.directory, outcome.manifest.pattern),
        frameRate: outcome.manifest.fps,
      },
      speaker,
      key: {},
      audio: deps.audio,
      ...(deps.codecs === undefined ? {} : { codecs: deps.codecs }),
    };

    await deps.run("ffmpeg", buildCompositeArgs(request), { signal: deps.signal });

    return outputPath;
  };
}
