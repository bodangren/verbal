/** Everything needed to render one storyboard scene to frames. */
export type SlideRenderRequest = {
  sceneId: string;
  template: string;
  props: Record<string, unknown>;
  durationSeconds: number;
  fps: number;
  width: number;
  height: number;
};

/** One scene content request plus the zero-based frame to render. */
export type SlideStillRequest = SlideRenderRequest & {
  frame: number;
};

/** What a renderer produced. Frames live in the output directory. */
export type SlideManifest = {
  frames: number;
  fps: number;
  width: number;
  height: number;
  hasAlpha: boolean;
  /** printf-style frame pattern, e.g. `frame-%04d.png`. */
  pattern: string;
};

export type SlideRenderOptions = {
  outputDirectory: string;
  signal?: AbortSignal;
};

export type SlideStillRenderOptions = SlideRenderOptions;

/** What a single-frame renderer produced. `file` is inside the output directory. */
export type SlideStillManifest = {
  frame: number;
  fps: number;
  width: number;
  height: number;
  hasAlpha: boolean;
  file: string;
};

/** A renderer turns a scene contract into an alpha-preserving PNG sequence or one still. */
export interface SlideRenderer {
  render(request: SlideRenderRequest, options: SlideRenderOptions): Promise<SlideManifest>;
  renderStill?(
    request: SlideStillRequest,
    options: SlideStillRenderOptions,
  ): Promise<SlideStillManifest>;
}

/**
 * The resolved picture of one generated piece (spec D12, the same union as
 * `CompiledCover` in `@verbal/sequence` and `TimelineCover` in
 * `@verbal/media`, repeated locally so this package gains no new dependency).
 */
export type GeneratedStepCover =
  | { kind: "source-video"; sourceSeconds: number; mute: true; freezeLastFrame: true }
  | { kind: "slide"; template: string; props: Record<string, unknown> }
  | { kind: "asset"; assetId: string; assetKind: "image" | "video" }
  | { kind: "text-card"; text: string };

/** Everything one generated step needs besides its resolved cover. */
export type GeneratedStepMedia = {
  cover: GeneratedStepCover;
  /** The resolved matched-audio file the step plays. */
  matchedAudioPath: string;
  /** The asset-local play start of this piece. */
  inSeconds: number;
  /** The piece start in the whole item's cover. */
  visualOffsetSeconds?: number;
  /** Duration of the complete generated item cover, before fragmenting. */
  coverDurationSeconds?: number;
  /** The resolved source video; required for a source-video cover. */
  sourcePath?: string;
  /** The source video length, for clamping a past-end cover start. */
  sourceDurationSeconds?: number;
  /** The source video's own frame rate, for the last-frame rule. */
  sourceFps?: number;
  /** The resolved scene-asset file; required for an asset cover. */
  coverAssetPath?: string;
};

export type SlideErrorCode =
  "cancelled" | "timeout" | "render-failed" | "invalid-manifest" | "invalid-frame";

/** Error raised by a slide renderer. */
export class SlideError extends Error {
  readonly code: SlideErrorCode;

  constructor(code: SlideErrorCode, message: string) {
    super(message);
    this.name = "SlideError";
    this.code = code;
  }
}
