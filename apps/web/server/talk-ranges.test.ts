import { describe, expect, it } from "vitest";
import { StoryboardError } from "@verbal/storyboard";
import {
  compileSequence,
  createSequence,
  type SequenceItem,
  type SequenceState,
  type SourceWord,
} from "@verbal/sequence";
import { frameRoundItems } from "./export-job";
import { computeTalkItems, computeTalkRanges } from "./talk-ranges";

const WORDS: SourceWord[] = [
  { id: "w0", text: "one", start: 0, end: 1 },
  { id: "w1", text: "two", start: 1, end: 2 },
  { id: "w2", text: "three", start: 2, end: 3 },
];

const LAST_WORD = "w2";

/** A state with the given items and a source long enough for them. */
function stateWith(
  items: SequenceItem[],
  sourceDurationSeconds = 3,
): SequenceState {
  return {
    sequenceId: "seq_test",
    sourceId: "src_test",
    sourceDurationSeconds,
    items,
    paragraphBreaks: [],
  };
}

/** The initial one-clip state of a source. */
function initial(durationSeconds = 3): SequenceState {
  return createSequence("seq_test", "src_test", durationSeconds);
}

function itemsFor(
  state: SequenceState,
  startWordId = "w0",
  endWordId = LAST_WORD,
  fps?: number,
) {
  return computeTalkItems({ state, words: WORDS, startWordId, endWordId, fps });
}

describe("computeTalkItems", () => {
  it("returns the compiled items of the whole revision", () => {
    const state = initial(3);

    expect(itemsFor(state)).toEqual([
      { kind: "video", startSeconds: 0, endSeconds: 3 },
    ]);
  });

  it("plays the compiled order, not the source order, after a move", () => {
    const state = stateWith([
      { kind: "clip", id: "c0", inSeconds: 0, outSeconds: 1 },
      { kind: "clip", id: "c2", inSeconds: 2, outSeconds: 3 },
      { kind: "clip", id: "c1", inSeconds: 1, outSeconds: 2 },
    ]);

    expect(itemsFor(state, "w0", "w1")).toEqual([
      { kind: "video", startSeconds: 0, endSeconds: 1 },
      { kind: "video", startSeconds: 2, endSeconds: 3 },
      { kind: "video", startSeconds: 1, endSeconds: 2 },
    ]);
  });

  it("skips a removed range left by a cut", () => {
    const state = stateWith([
      { kind: "clip", id: "c0", inSeconds: 0, outSeconds: 1 },
      { kind: "removed", id: "r1", inSeconds: 1, outSeconds: 2 },
      { kind: "clip", id: "c2", inSeconds: 2, outSeconds: 3 },
    ]);

    expect(itemsFor(state)).toEqual([
      { kind: "video", startSeconds: 0, endSeconds: 1 },
      { kind: "video", startSeconds: 2, endSeconds: 3 },
    ]);
  });

  it("plays an inserted gap as one silence item", () => {
    const state = stateWith([
      { kind: "clip", id: "c0", inSeconds: 0, outSeconds: 1 },
      { kind: "gap", id: "g1", seconds: 1.5 },
      { kind: "clip", id: "c1", inSeconds: 1, outSeconds: 3 },
    ]);

    expect(itemsFor(state)).toEqual([
      { kind: "video", startSeconds: 0, endSeconds: 1 },
      { kind: "silence", durationSeconds: 1.5 },
      { kind: "video", startSeconds: 1, endSeconds: 3 },
    ]);
  });

  it("keeps a scene to the items that hold its anchors", () => {
    const state = stateWith([
      { kind: "clip", id: "c0", inSeconds: 0, outSeconds: 1 },
      { kind: "clip", id: "c1", inSeconds: 1, outSeconds: 2 },
      { kind: "clip", id: "c2", inSeconds: 2.5, outSeconds: 3 },
    ]);

    expect(itemsFor(state, "w1", "w2")).toEqual([
      { kind: "video", startSeconds: 1, endSeconds: 2 },
      { kind: "video", startSeconds: 2.5, endSeconds: 3 },
    ]);
  });

  it("drops a gap before the scene and keeps a gap after it", () => {
    const state = stateWith([
      { kind: "gap", id: "g0", seconds: 0.5 },
      { kind: "clip", id: "c1", inSeconds: 1, outSeconds: 2 },
      { kind: "gap", id: "g1", seconds: 0.5 },
      { kind: "clip", id: "c2", inSeconds: 2, outSeconds: 3 },
    ]);

    expect(itemsFor(state, "w1", "w1")).toEqual([
      { kind: "video", startSeconds: 1, endSeconds: 2 },
      { kind: "silence", durationSeconds: 0.5 },
    ]);
  });

  it("uses the occurrence id of a repeated range", () => {
    const state = stateWith([
      { kind: "clip", id: "c0", inSeconds: 0, outSeconds: 2 },
      { kind: "clip", id: "c1", inSeconds: 0, outSeconds: 2 },
    ]);

    expect(computeTalkItems({ state, words: WORDS, startWordId: "w1#2", endWordId: "w1#2" })).toEqual([
      { kind: "video", startSeconds: 0, endSeconds: 2 },
    ]);
  });

  it("returns nothing when every anchor is removed", () => {
    const state = stateWith([{ kind: "removed", id: "r0", inSeconds: 0, outSeconds: 3 }]);

    expect(itemsFor(state)).toEqual([]);
  });

  it("rounds item durations to whole frames when an fps is given", () => {
    const state = stateWith([
      { kind: "clip", id: "c0", inSeconds: 0, outSeconds: 1 },
      { kind: "gap", id: "g1", seconds: 1.5 },
      { kind: "clip", id: "c1", inSeconds: 1, outSeconds: 2 },
    ]);

    expect(itemsFor(state, "w0", LAST_WORD, 25)).toEqual([
      { kind: "video", startSeconds: 0, endSeconds: 1 },
      { kind: "silence", durationSeconds: 38 / 25 },
      { kind: "video", startSeconds: 1, endSeconds: 2 },
    ]);
  });

  it("equals the plain export items of the same revision", () => {
    const state = stateWith([
      { kind: "clip", id: "c0", inSeconds: 0, outSeconds: 0.7 },
      { kind: "removed", id: "r1", inSeconds: 0.7, outSeconds: 1.4 },
      { kind: "clip", id: "c2", inSeconds: 1.4, outSeconds: 2.1 },
      { kind: "gap", id: "g3", seconds: 0.4 },
      { kind: "clip", id: "c4", inSeconds: 2.1, outSeconds: 3 },
    ], 3);

    expect(itemsFor(state, "w0", LAST_WORD, 30)).toEqual(
      frameRoundItems(compileSequence(state), 30),
    );
  });

  it("refuses an unknown anchor", () => {
    const state = initial(3);

    expect(() => itemsFor(state, "w9", LAST_WORD)).toThrow(StoryboardError);
    expect(() => itemsFor(state, "w9", LAST_WORD)).toThrow(/unknown anchor/);
  });

  it("refuses a reversed anchor pair", () => {
    const state = initial(3);

    expect(() => itemsFor(state, "w2", "w0")).toThrow(/reversed anchor/);
  });
});

describe("computeTalkRanges", () => {
  it("returns the kept source ranges of a cut", () => {
    const transcript = {
      schemaVersion: 1,
      words: WORDS,
      segments: [],
      removedWordIds: ["w1"],
      silences: [],
    };

    const ranges = computeTalkRanges({ startSeconds: 0, endSeconds: 3, transcript });

    expect(ranges.length).toBe(2);
    expect(ranges[0]?.startSeconds).toBe(0);
    expect(ranges[1]?.endSeconds).toBeCloseTo(3, 6);
  });
});
