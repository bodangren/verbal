import { describe, expect, it } from "vitest";
import { ENGLISH_DURATION_SECONDS, ENGLISH_WORDS } from "./fixtures/english";
import { THAI_WORDS } from "./fixtures/thai";
import { project } from "./project";
import type { ProjectedWord, SequenceItem, SequenceState, SourceWord } from "./types";

const DURATION = ENGLISH_DURATION_SECONDS;

function clip(id: string, inSeconds: number, outSeconds: number): SequenceItem {
  return { kind: "clip", id, inSeconds, outSeconds };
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
    const state = makeState([clip("a", 0, 6.0)]);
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

describe("project places removed words at their source position", () => {
  const partial = makeState([clip("a", 0, 3), clip("b", 6, 12.5)]);

  it("shows a word that no clip keeps as removed", () => {
    const removed = view(partial).filter((word) => word.state === "removed");
    expect(removed.map((word) => word.wordId)).toEqual([
      "w8", "w9", "w10", "w11", "w12", "w13", "w14", "w15",
    ]);
    expect(removed.every((word) => word.itemId === null)).toBe(true);
    expect(removed.every((word) => word.key === `${word.wordId}@removed`)).toBe(true);
  });

  it("places removed words directly after the kept word that precedes them", () => {
    const result = view(partial);
    expect(result.map((word) => word.key)).toEqual([
      "w0@a", "w1@a", "w2@a", "w3@a", "w4@a", "w5@a", "w6@a", "w7@a",
      "w8@removed", "w9@removed", "w10@removed", "w11@removed",
      "w12@removed", "w13@removed", "w14@removed", "w15@removed",
      "w16@b", "w17@b", "w18@b", "w19@b", "w20@b", "w21@b", "w22@b",
      "w23@b", "w24@b", "w25@b", "w26@b", "w27@b", "w28@b", "w29@b",
    ]);
    expect(result[7]?.key).toBe("w7@a");
    expect(result[8]?.key).toBe("w8@removed");
  });

  it("places removed words at the start when no kept word precedes them", () => {
    const state = makeState([clip("b", 6, 12.5)]);
    const result = view(state);
    expect(result.slice(0, 16).every((word) => word.state === "removed")).toBe(true);
    expect(result.slice(0, 16).map((word) => word.wordId)).toEqual(
      ENGLISH_WORDS.slice(0, 16).map((word) => word.id),
    );
    expect(result[16]?.key).toBe("w16@b");
    expect(result[0]?.paragraphStart).toBe(true);
  });

  it("places removed words after the last occurrence of their predecessor", () => {
    const state = makeState([clip("a", 0, 3), clip("c", 0, 3), clip("d", 6, 12.5)]);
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
      ENGLISH_WORDS.slice(8, 16).map((word) => `${word.id}@removed`),
    );
    expect(result.slice(24).map((word) => word.key)).toEqual(
      ENGLISH_WORDS.slice(16).map((word) => `${word.id}@d`),
    );
  });

  it("gives a removed word no paragraph start unless it is first in the view", () => {
    const state = makeState([clip("a", 0, 3), clip("b", 6, 12.5)], [3.0]);
    const result = view(state);
    const marked = result.filter((word) => word.paragraphStart).map((word) => word.key);
    expect(marked).toEqual(["w0@a", "w16@b"]);
  });
});

describe("project marks paragraph starts", () => {
  it("marks the first kept word at or after each break", () => {
    const state = makeState([clip("a", 0, 12.5)], [6.1, 8.5]);
    const marked = view(state)
      .filter((word) => word.paragraphStart)
      .map((word) => word.key);
    expect(marked).toEqual(["w0@a", "w16@a", "w22@a"]);
  });

  it("marks at most one word for each break", () => {
    const state = makeState([clip("a", 0, 12.5)], [6.1, 6.2]);
    const marked = view(state)
      .filter((word) => word.paragraphStart)
      .map((word) => word.key);
    expect(marked).toEqual(["w0@a", "w16@a"]);
  });

  it("marks a word whose start equals the break", () => {
    const state = makeState([clip("a", 0, 12.5)], [6.4]);
    const marked = view(state)
      .filter((word) => word.paragraphStart)
      .map((word) => word.key);
    expect(marked).toEqual(["w0@a", "w16@a"]);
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

  it("places Thai removed words after their predecessor", () => {
    const state = makeState([clip("a", 0, 4), clip("b", 5, 12)]);
    const result = view(state, THAI_WORDS);
    expect(result.map((word) => word.wordId)).toEqual([
      "w0", "w1", "w2", "w3", "w4", "w5", "w6", "w7",
      "w8", "w9", "w10", "w11", "w12", "w13",
      "w14", "w15", "w16",
      "w17", "w18", "w19", "w20", "w21", "w22", "w23",
      "w24", "w25", "w26", "w27", "w28", "w29",
    ]);
    expect(result[13]?.key).toBe("w13@a");
    expect(result.slice(14, 17).every((word) => word.state === "removed")).toBe(true);
    expect(result[17]?.key).toBe("w17@b");
  });
});
