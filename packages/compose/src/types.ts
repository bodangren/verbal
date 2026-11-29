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
