/** Schema version written by this build. Newer versions are refused, not guessed at. */
export const STORYBOARD_SCHEMA_VERSION = 2;

export const VISUAL_KINDS = [
  "talk",
  "slide",
  "static",
  "generated-image",
  "generated-video",
] as const;

export type VisualKind = (typeof VISUAL_KINDS)[number];

export const LAYER_MODES = ["full-frame", "speaker-inset", "side-by-side"] as const;

export type LayerMode = (typeof LAYER_MODES)[number];

/** A scene spans transcript words. An unbound anchor has an empty source and version 0. */
export type WordAnchor = {
  kind: "words";
  sourceId: string;
  transcriptVersion: number;
  startWordId: string;
  endWordId: string;
};

/** A scene spans script tokens. Absent token indexes stay absent until the resolver runs. */
export type BeatAnchor = {
  kind: "beats";
  scriptRevision: string;
  startBeatId: string;
  endBeatId: string;
  startTokenIndex?: number;
  endTokenIndex?: number;
};

export type SceneAnchor = WordAnchor | BeatAnchor;

/** A prop cue by script token. Resolution belongs to the anchor resolver. */
export type BeatCue = {
  cueBeatId: string;
  cueTokenIndex?: number;
  cueScriptRevision: string;
};

export type Scene = {
  /** Stable identity. Excluded from the content hash so moving a scene is free. */
  id: string;
  anchor: SceneAnchor;
  visual: VisualKind;
  layer: LayerMode;
  assetId?: string;
  template?: string;
  props?: Record<string, unknown>;
  transition?: string;
  /** Persisted human mark. A later rebuild must keep the scene. */
  locked?: boolean;
  /** The scene keeps its speech and slice but renders as ordinary talk. */
  disabled?: boolean;
};

export type StoryboardDocument = {
  schemaVersion: number;
  scenes: Scene[];
};

export type StoryboardErrorCode =
  | "invalid-json"
  | "unsupported-version"
  | "invalid-document"
  | "unknown-anchor"
  | "invalid-anchor"
  | "unresolved-anchor"
  | "unknown-scene"
  | "invalid-link"
  | "invalid-patch"
  | "unknown-version";

/** Error raised when a storyboard document, anchor, or patch is invalid. */
export class StoryboardError extends Error {
  readonly code: StoryboardErrorCode;

  constructor(code: StoryboardErrorCode, message: string) {
    super(message);
    this.name = "StoryboardError";
    this.code = code;
  }
}

export function isVisualKind(value: unknown): value is VisualKind {
  return typeof value === "string" && (VISUAL_KINDS as readonly string[]).includes(value);
}

export function isLayerMode(value: unknown): value is LayerMode {
  return typeof value === "string" && (LAYER_MODES as readonly string[]).includes(value);
}

/** The visual the preview and export render. A disabled scene plays as talk. */
export function effectiveVisual(scene: Scene): VisualKind {
  return scene.disabled === true ? "talk" : scene.visual;
}
