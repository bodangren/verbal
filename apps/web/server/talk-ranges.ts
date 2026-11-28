import type { TranscriptDocument } from "@verbal/core";
import { buildCutList, type TimelineItem } from "@verbal/media";
import {
  compileSequence,
  project,
  toTranscriptDocument,
  type SequenceState,
  type SourceWord,
} from "@verbal/sequence";
import { StoryboardError } from "@verbal/storyboard";
import { frameRoundItems } from "./export-job";

/** Kept fragments shorter than this are dropped from the result. */
const MIN_TALK_SECONDS = 0.05;

/** An item of a talk scene's export timeline, in sequence order. */
export type TalkItem = TimelineItem;

export type TalkItemsInput = {
  /** The sequence state of the exported revision. */
  state: SequenceState;
  /** Every word of the source's newest transcript version, in source order. */
  words: readonly SourceWord[];
  startWordId: string;
  endWordId: string;
  /** Output frame rate. When given, item durations round to whole frames (spec D10). */
  fps?: number;
};

/**
 * Builds the export timeline of one talk scene.
 *
 * The items come from `compileSequence`, so the scene plays the edit, not an
 * inference from word times. A scene covers whole sequence items: from the item
 * that holds its start word through the item that holds its end word, and gap
 * items that follow that item. A scene boundary never cuts inside an item.
 * With `fps`, `frameRoundItems` gives the durations of a plain export of the
 * same revision (spec D10).
 */
export function computeTalkItems(input: TalkItemsInput): TalkItem[] {
  const projection = project(input.state, input.words);
  const ids = toTranscriptDocument(input.state, projection).document.words.map(
    (word) => word.id,
  );
  const from = ids.indexOf(input.startWordId);
  const to = ids.indexOf(input.endWordId);
  const anchors = `${input.startWordId}..${input.endWordId}`;

  if (from === -1 || to === -1) {
    throw new StoryboardError("unknown-anchor", `unknown anchor: ${anchors}`);
  }
  if (to < from) {
    throw new StoryboardError("invalid-anchor", `reversed anchor: ${anchors}`);
  }

  const playable = new Set<string>();
  for (let index = from; index <= to; index += 1) {
    const entry = projection[index];
    if (entry?.state === "kept" && entry.itemId !== null) {
      playable.add(entry.itemId);
    }
  }
  if (playable.size === 0) {
    return [];
  }

  const positions = input.state.items.flatMap((item, index) =>
    playable.has(item.id) ? [index] : [],
  );
  const first = positions[0];
  let last = positions[positions.length - 1];
  if (first === undefined || last === undefined) {
    return [];
  }
  while (last + 1 < input.state.items.length && input.state.items[last + 1]?.kind === "gap") {
    last += 1;
  }

  const sceneState: SequenceState = {
    ...input.state,
    items: input.state.items.slice(first, last + 1),
  };
  const items = compileSequence(sceneState);
  return input.fps === undefined ? items : frameRoundItems(items, input.fps);
}

export type TalkRange = {
  startSeconds: number;
  endSeconds: number;
};

export type TalkRangeInput = {
  startSeconds: number;
  endSeconds: number;
  transcript: TranscriptDocument;
};

/**
 * Computes the kept source ranges of one talk scene.
 *
 * Removals come from the transcript. Each kept range is clipped to the scene
 * and fragments too short to use are dropped.
 */
export function computeTalkRanges(input: TalkRangeInput): TalkRange[] {
  const lastWordEnd = input.transcript.words.reduce(
    (latest, word) => Math.max(latest, word.end),
    0,
  );
  const cutList = buildCutList({
    transcript: input.transcript,
    durationSeconds: Math.max(input.endSeconds, lastWordEnd),
  });

  const ranges: TalkRange[] = [];
  for (const kept of cutList.kept) {
    const startSeconds = Math.max(kept.start, input.startSeconds);
    const endSeconds = Math.min(kept.end, input.endSeconds);
    if (endSeconds - startSeconds >= MIN_TALK_SECONDS) {
      ranges.push({ startSeconds, endSeconds });
    }
  }
  return ranges;
}
