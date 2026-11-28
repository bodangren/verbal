import { describe, expect, it } from "vitest";
import { ENGLISH_DURATION_SECONDS, ENGLISH_WORDS } from "./fixtures/english";
import { THAI_WORDS } from "./fixtures/thai";
import { project } from "./project";
import type { Clip, ProjectedWord, Removed, SequenceItem, SequenceState, SourceWord } from "./types";
const DURATION = ENGLISH_DURATION_SECONDS;

function clip(id: string, inSeconds: number, outSeconds: number): Clip {
  return { kind: "clip", id, inSeconds, outSeconds };
}

function removed(id: string, inSeconds: number, outSeconds: number): Removed {
  return { kind: "removed", id, inSeconds, outSeconds };
}

function gapItem(id: string, seconds: number): SequenceItem {
  return { kind: "gap", id, seconds };
}

function makeState(items: SequenceItem[], paragraphBreaks: number[] = []): SequenceState {
  return {
    sequenceId: "seq-1",
    sourceId: "src-1",
    sourceDurationSeconds: DURATION,
    items,
    paragraphBreaks,
  };
}

function view(state: SequenceState, words: readonly SourceWord[] = ENGLISH_WORDS): ProjectedWord[] {
  return project(state, words);
}

function keysOf(state: SequenceState, words: readonly SourceWord[] = ENGLISH_WORDS): string[] {
  return view(state, words).map((word) => word.key);
}

describe("project keeps clip words in sequence order", () => {
  it("keeps every word of one clip in source order", () => {
    const result = view(makeState([clip("a", 0, 12.5)]));
    expect(result).toHaveLength(ENGLISH_WORDS.length);
    expect(keysOf(makeState([clip("a", 0, 12.5)]))).toEqual(
      ENGLISH_WORDS.map((word) => `${word.id}@a`),
    );
    expect(result.every((word) => word.state === "kept" && word.itemId === "a")).toBe(true);
    expect(result.every((word) => word.text.length > 0)).toBe(true);
  });

  it("marks only the first word of the view as a paragraph start without breaks", () => {
    const result = view(makeState([clip("a", 0, 12.5)]));
    expect(result.map((word) => word.paragraphStart)).toEqual(
      ENGLISH_WORDS.map((_, index) => index === 0),
    );
  });

  it("keeps a word in two clips as two occurrences with two keys", () => {
    const state = makeState([clip("a", 0, 12.5), clip("b", 0, 12.5)]);
    const result = view(state);
    expect(result).toHaveLength(60);
    expect(keysOf(state).slice(0, 30)).toEqual(ENGLISH_WORDS.map((word) => `${word.id}@a`));
    expect(keysOf(state).slice(30)).toEqual(ENGLISH_WORDS.map((word) => `${word.id}@b`));
    expect(result.filter((word) => word.wordId === "w5")).toEqual([
      expect.objectContaining({ key: "w5@a", itemId: "a", state: "kept" }),
      expect.objectContaining({ key: "w5@b", itemId: "b", state: "kept" }),
    ]);
  });

  it("keeps a half-open clip range by word midpoint", () => {
    const state = makeState([clip("a", 0, 6.0), removed("r", 6.0, 12.5)]);
    const kept = view(state).filter((word) => word.state === "kept");
    expect(kept).toHaveLength(16);
    expect(kept.at(-1)?.key).toBe("w15@a");
    expect(view(state)).toHaveLength(30);
  });

  it("sorts a copy of the words and leaves the input alone", () => {
    const input = [...ENGLISH_WORDS].reverse();
    const orderBefore = input.map((word) => word.id);
    const state = makeState([clip("a", 0, 12.5)]);
    expect(keysOf(state, input)).toEqual(keysOf(state, ENGLISH_WORDS));
    expect(input.map((word) => word.id)).toEqual(orderBefore);
  });

  it("projects an empty transcript to an empty view", () => {
    expect(view(makeState([clip("a", 0, 12.5)]), [])).toEqual([]);
  });
});

describe("project shows removed words at their removed range", () => {
  const marked = makeState([clip("a", 0, 3), removed("r", 3, 6), clip("b", 6, 12.5)]);

  it("shows a word inside a removed range as removed with the range key", () => {
    const gone = view(marked).filter((word) => word.state === "removed");
    expect(gone.map((word) => word.wordId)).toEqual([
      "w8", "w9", "w10", "w11", "w12", "w13", "w14", "w15",
    ]);
    expect(gone.every((word) => word.itemId === "r")).toBe(true);
    expect(gone.every((word) => word.key === `${word.wordId}@r`)).toBe(true);
  });

  it("places removed words at the removed range position in sequence order", () => {
    const result = view(marked);
    expect(result.map((word) => word.key)).toEqual([
      "w0@a", "w1@a", "w2@a", "w3@a", "w4@a", "w5@a", "w6@a", "w7@a",
      "w8@r", "w9@r", "w10@r", "w11@r",
      "w12@r", "w13@r", "w14@r", "w15@r",
      "w16@b", "w17@b", "w18@b", "w19@b", "w20@b", "w21@b", "w22@b",
      "w23@b", "w24@b", "w25@b", "w26@b", "w27@b", "w28@b", "w29@b",
    ]);
    expect(result[7]?.key).toBe("w7@a");
    expect(result[8]?.key).toBe("w8@r");
  });

  it("places removed words at the start when the sequence starts with them", () => {
    const state = makeState([removed("r", 0, 6), clip("b", 6, 12.5)]);
    const result = view(state);
    expect(result.slice(0, 16).every((word) => word.state === "removed")).toBe(true);
    expect(result.slice(0, 16).map((word) => word.wordId)).toEqual(
      ENGLISH_WORDS.slice(0, 16).map((word) => word.id),
    );
    expect(result[16]?.key).toBe("w16@b");
    expect(result[0]?.paragraphStart).toBe(true);
  });

  it("shows each occurrence separately for a repeated range", () => {
    const state = makeState([clip("a", 0, 3), clip("c", 0, 3), removed("r", 3, 6), clip("d", 6, 12.5)]);
    const result = view(state);
    expect(result).toHaveLength(38);
    expect(result.slice(0, 8).map((word) => word.key)).toEqual(
      ENGLISH_WORDS.slice(0, 8).map((word) => `${word.id}@a`),
    );
    expect(result.slice(8, 16).map((word) => word.key)).toEqual(
      ENGLISH_WORDS.slice(0, 8).map((word) => `${word.id}@c`),
    );
    expect(result[15]?.key).toBe("w7@c");
    expect(result.slice(16, 24).map((word) => word.key)).toEqual(
      ENGLISH_WORDS.slice(8, 16).map((word) => `${word.id}@r`),
    );
    expect(result.slice(24).map((word) => word.key)).toEqual(
      ENGLISH_WORDS.slice(16).map((word) => `${word.id}@d`),
    );
  });

  it("skips gaps and keeps the order of clips and removed ranges", () => {
    const state = makeState([clip("a", 0, 3), gapItem("g", 1), removed("r", 3, 6), clip("b", 6, 12.5)]);
    const result = view(state);
    expect(result[7]?.key).toBe("w7@a");
    expect(result[8]?.key).toBe("w8@r");
    expect(result[16]?.key).toBe("w16@b");
  });

  it("gives a removed word no paragraph start unless it is first in the view", () => {
    const state = makeState([clip("a", 0, 3), removed("r", 3, 6), clip("b", 6, 12.5)], [3.0]);
    const result = view(state);
    const markedKeys = result.filter((word) => word.paragraphStart).map((word) => word.key);
    expect(markedKeys).toEqual(["w0@a", "w16@b"]);
  });
});

describe("project marks paragraph starts", () => {
  it("marks the first kept word at or after each break", () => {
    const state = makeState([clip("a", 0, 12.5)], [6.1, 8.5]);
    const markedKeys = view(state)
      .filter((word) => word.paragraphStart)
      .map((word) => word.key);
    expect(markedKeys).toEqual(["w0@a", "w16@a", "w22@a"]);
  });

  it("marks at most one word for each break", () => {
    const state = makeState([clip("a", 0, 12.5)], [6.1, 6.2]);
    const markedKeys = view(state)
      .filter((word) => word.paragraphStart)
      .map((word) => word.key);
    expect(markedKeys).toEqual(["w0@a", "w16@a"]);
  });

  it("marks a word whose start equals the break", () => {
    const state = makeState([clip("a", 0, 12.5)], [6.4]);
    const markedKeys = view(state)
      .filter((word) => word.paragraphStart)
      .map((word) => word.key);
    expect(markedKeys).toEqual(["w0@a", "w16@a"]);
  });

  it("keeps the break mark on its source word after a move", () => {
    const state = makeState([clip("late", 5, 10), clip("early", 0, 4)], [2]);
    const words: SourceWord[] = [
      { id: "a", text: "one", start: 1, end: 1.5 },
      { id: "b", text: "two", start: 2, end: 2.5 },
      { id: "c", text: "three", start: 6, end: 7 },
    ];
    const result = view(state, words);
    expect(result.map((word) => word.key)).toEqual(["c@late", "a@early", "b@early"]);
    expect(result.filter((word) => word.paragraphStart).map((word) => word.key)).toEqual([
      "c@late",
      "b@early",
    ]);
  });
});

describe("project follows the same rules for Thai words", () => {
  it("keeps every Thai word of one clip in source order", () => {
    const state = makeState([clip("a", 0, 12)]);
    const result = view(state, THAI_WORDS);
    expect(result.map((word) => word.key)).toEqual(THAI_WORDS.map((word) => `${word.id}@a`));
    expect(result[0]?.paragraphStart).toBe(true);
    expect(result.slice(1).every((word) => !word.paragraphStart)).toBe(true);
  });

  it("places Thai removed words at their removed range", () => {
    const state = makeState([clip("a", 0, 4), removed("r", 4, 5), clip("b", 5, 12)]);
    const result = view(state, THAI_WORDS);
    expect(result.map((word) => word.wordId)).toEqual([
      "w0", "w1", "w2", "w3", "w4", "w5", "w6", "w7",
      "w8", "w9", "w10", "w11", "w12", "w13",
      "w14", "w15", "w16",
      "w17", "w18", "w19", "w20", "w21", "w22", "w23",
      "w24", "w25", "w26", "w27", "w28", "w29",
    ]);
    expect(result[13]?.key).toBe("w13@a");
    expect(result.slice(14, 17).every((word) => word.state === "removed" && word.itemId === "r")).toBe(true);
    expect(result[17]?.key).toBe("w17@b");
  });
});

describe("project decides membership in whole microseconds", () => {
  it("keeps a word whose exact midpoint equals the clip start (S2-26)", () => {
    // (1.11208 + 2.081778) / 2 is exactly 1.596929, but the float sum lands
    // just below it, so a float comparison put the word in the removed range.
    const word: SourceWord = { id: "b", text: "two", start: 1.11208, end: 2.081778 };
    const state: SequenceState = {
      sequenceId: "seq",
      sourceId: "src",
      sourceDurationSeconds: 3,
      items: [removed("r", 0, 1.596929), clip("c", 1.596929, 3)],
      paragraphBreaks: [],
    };
    const view = project(state, [word]);
    expect(view.map((entry) => [entry.key, entry.state])).toEqual([["b@c", "kept"]]);
  });
});
