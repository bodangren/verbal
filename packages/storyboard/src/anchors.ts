import type { TranscriptDocument } from "@verbal/core";
import { StoryboardError, type Scene, type WordAnchor } from "./types";

/** The immutable word timeline a storyboard anchors against. */
export type AnchorWord = {
  id: string;
  start: number;
  end: number;
};

export type AnchorIndex = {
  words: AnchorWord[];
};

export type ResolvedScene = {
  startSeconds: number;
  endSeconds: number;
};

/** Builds an anchor index from a transcript document. */
export function anchorIndexFromTranscript(transcript: TranscriptDocument): AnchorIndex {
  return {
    words: transcript.words.map((word) => ({
      id: word.id,
      start: word.start,
      end: word.end,
    })),
  };
}

/** Returns a scene's word span, or refuses a beat anchor until V2-3 resolves it. */
export function wordAnchorOf(scene: Scene): WordAnchor {
  if (scene.anchor.kind === "beats") {
    throw new StoryboardError(
      "unresolved-anchor",
      `scene ${scene.id}: a beat anchor is unresolved until the beat resolver runs`,
    );
  }
  return scene.anchor;
}

/**
 * Resolves a scene's word span to a time range.
 *
 * Unknown ids and reversed spans are errors: silently clamping would move a
 * scene without anyone asking for it.
 */
export function resolveScene(scene: Scene, index: AnchorIndex): ResolvedScene {
  const anchor = wordAnchorOf(scene);
  const positions = new Map(index.words.map((word, position) => [word.id, position]));

  const startPosition = positions.get(anchor.startWordId);
  const endPosition = positions.get(anchor.endWordId);

  if (startPosition === undefined || endPosition === undefined) {
    throw new StoryboardError(
      "unknown-anchor",
      `unknown anchor: ${anchor.startWordId}..${anchor.endWordId}`,
    );
  }

  if (endPosition < startPosition) {
    throw new StoryboardError(
      "invalid-anchor",
      `reversed anchor: ${anchor.startWordId}..${anchor.endWordId}`,
    );
  }

  const start = index.words[startPosition];
  const end = index.words[endPosition];

  if (start === undefined || end === undefined) {
    throw new StoryboardError(
      "unknown-anchor",
      `unknown anchor: ${anchor.startWordId}..${anchor.endWordId}`,
    );
  }

  return { startSeconds: start.start, endSeconds: end.end };
}
