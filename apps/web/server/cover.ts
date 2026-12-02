import type { CompiledCover } from "@verbal/sequence";
import type { VisualKind } from "@verbal/storyboard";

/** The scene visual the export renders, after folding a disabled scene to talk. */
export type CoverSceneVisual = VisualKind;

/** The scene at the generated item's start, or null when no storyboard names it. */
export type CoverScene = {
  visual: CoverSceneVisual;
  /** A disabled scene plays as talk, so its saved slide never comes back. */
  disabled?: boolean;
  template?: string;
  props?: Record<string, unknown>;
  assetId?: string;
};

export type ChooseCoverInput = {
  /** The generated item's cover mode. */
  cover: "auto" | "keep-picture";
  /** The persisted cover source start, for keep-picture. */
  coverSourceSeconds: number;
  /** The asset-local start of this piece; split pieces add their slice offset. */
  visualOffsetSeconds: number;
  /** The source video length, for clamping; zero or negative when unknown. */
  sourceDurationSeconds: number;
  /** The scene at the generated item's start; null with no storyboard or a deleted scene. */
  scene: CoverScene | null;
  /** True when the scene asset file exists. */
  hasSceneAsset: boolean;
  /** The punched text, for the text-card fallback. */
  punchedText: string;
};

export type ChooseCoverResult = {
  cover: CompiledCover;
  /** A sentence for the export provenance when the cover falls back. */
  warning: string | null;
};

/** The cover step's own timeline starts at zero, so every later cue shows at once. */
function clampCues(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(clampCues);
  }
  if (typeof value === "object" && value !== null) {
    const record = value as Record<string, unknown>;
    const copy: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(record)) {
      if (key === "cueSeconds" && typeof child === "number" && child > 0) {
        copy[key] = 0;
        continue;
      }
      copy[key] = clampCues(child);
    }
    return copy;
  }
  return value;
}

function textCard(punchedText: string, warning: string | null): ChooseCoverResult {
  return { cover: { kind: "text-card", text: punchedText }, warning };
}

/**
 * Resolves one generated item's picture (spec D12).
 *
 * Keep-picture plays the muted source video from `coverSourceSeconds` plus
 * the piece offset, clamped to the source, with the last frame frozen. Else
 * the scene at the item's start decides: a slide renders its template with
 * clamped cues, an existing generated asset plays (a video loops), and
 * anything else falls to a text card in the brand style. The result is pure,
 * so plain export, storyboard export and playback resolve the same cover.
 */
export function chooseCover(input: ChooseCoverInput): ChooseCoverResult {
  if (input.cover === "keep-picture") {
    if (!Number.isFinite(input.sourceDurationSeconds) || input.sourceDurationSeconds <= 0) {
      return textCard(
        input.punchedText,
        "The cover keeps the source picture, but the source video is missing. A text card is shown instead.",
      );
    }
    const start = input.coverSourceSeconds + input.visualOffsetSeconds;
    const sourceSeconds = Math.min(
      Math.max(0, start),
      Math.max(0, input.sourceDurationSeconds),
    );
    return {
      cover: { kind: "source-video", sourceSeconds, mute: true, freezeLastFrame: true },
      warning: null,
    };
  }

  const scene = input.scene;
  const visual =
    scene === null || scene.disabled === true ? "talk" : scene.visual;
  if (visual === "slide" && scene !== null && scene.template !== undefined) {
    const props =
      scene.props === undefined
        ? {}
        : (clampCues(scene.props) as Record<string, unknown>);
    return { cover: { kind: "slide", template: scene.template, props }, warning: null };
  }
  if (
    (visual === "generated-image" || visual === "generated-video") &&
    scene !== null &&
    scene.assetId !== undefined
  ) {
    if (!input.hasSceneAsset) {
      return textCard(
        input.punchedText,
        `The scene picture ${scene.assetId} is missing. A text card is shown instead.`,
      );
    }
    return {
      cover: {
        kind: "asset",
        assetId: scene.assetId,
        assetKind: visual === "generated-video" ? "video" : "image",
      },
      warning: null,
    };
  }
  return textCard(input.punchedText, null);
}
