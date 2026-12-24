import { describe, expect, it } from "vitest";
import {
  ENGLISH_DURATION_SECONDS,
  ENGLISH_OVERLAP_WORDS,
  ENGLISH_WORDS,
} from "./fixtures/english";
import {
  THAI_DURATION_SECONDS,
  THAI_OVERLAP_WORDS,
  THAI_WORDS,
} from "./fixtures/thai";
import { apply } from "./apply";
import { project } from "./project";
import { isNormalized } from "./words";
import {
  boundaryAfter,
  boundaryBefore,
  gapPointAfterWord,
  recordedCutInput,
  resolveCut,
  resolveMove,
  resolveRestoreKeys,
} from "./select";
import type {
  Clip,
  Point,
  ProjectedWord,
  Refusal,
  Removed,
  SequenceItem,
  SequenceState,
  SourceWord,
  Target,
} from "./types";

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

function expectRefusal(result: unknown): void {
  expect(result).toMatchObject({ ok: false, code: "invalid-operation" });
}

function asTargets(result: Target[] | Refusal): Target[] {
  if (Array.isArray(result)) return result;
  throw new Error(`expected targets, got ${result.code}: ${result.message}`);
}

const NEIGHBOURS: SourceWord[] = [
  { id: "a", text: "one", start: 0, end: 1 },
  { id: "b", text: "two", start: 1.3, end: 2 },
  { id: "c", text: "three", start: 3, end: 4 },
];

describe("boundaryAfter uses the gap midpoint under the handle cap", () => {
  it("takes the midpoint when the gap fits the handle", () => {
    const words: SourceWord[] = [
      { id: "a", text: "one", start: 0, end: 1 },
      { id: "b", text: "two", start: 1.04, end: 2 },
    ];
    expect(boundaryAfter(words, 0, 10)).toBe(1.02);
  });

  it("caps the boundary at the earlier handle position when the gap is wide", () => {
    const wide: SourceWord[] = [
      { id: "a", text: "one", start: 0, end: 1 },
      { id: "b", text: "two", start: 1.3, end: 2 },
    ];
    expect(boundaryAfter(wide, 0, 10)).toBe(1.05);
    expect(boundaryAfter(NEIGHBOURS, 0, 10)).toBe(1.05);
    expect(boundaryAfter(NEIGHBOURS, 1, 10)).toBe(2.05);
  });

  it("wins the equal distance case with the earlier position", () => {
    const words: SourceWord[] = [
      { id: "a", text: "one", start: 0, end: 1 },
      { id: "b", text: "two", start: 1.1, end: 2 },
    ];
    expect(boundaryAfter(words, 0, 10)).toBe(1.05);
  });

  it("never lands after the next word start", () => {
    const overlapping: SourceWord[] = [
      { id: "a", text: "one", start: 0, end: 1 },
      { id: "b", text: "two", start: 0.9, end: 2 },
    ];
    expect(boundaryAfter(overlapping, 0, 10)).toBe(0.9);
    const touching: SourceWord[] = [
      { id: "a", text: "one", start: 0, end: 1 },
      { id: "b", text: "two", start: 1, end: 2 },
    ];
    expect(boundaryAfter(touching, 0, 10)).toBe(1);
  });

  it("rounds the boundary to microseconds", () => {
    const words: SourceWord[] = [
      { id: "a", text: "one", start: 0, end: 1 },
      { id: "b", text: "two", start: 1.0400001, end: 2 },
    ];
    expect(boundaryAfter(words, 0, 10)).toBe(1.02);
  });

  it("uses the source duration for the last word", () => {
    expect(boundaryAfter(NEIGHBOURS, 2, 10)).toBe(4.05);
    expect(boundaryAfter(NEIGHBOURS, 2, 3)).toBe(3);
    expect(boundaryAfter(NEIGHBOURS, 99, 10)).toBe(4.05);
    expect(boundaryAfter([], 0, 10)).toBe(0);
  });
});

describe("boundaryBefore walks back to the previous word", () => {
  it("starts a zero word at the source start", () => {
    expect(boundaryBefore(NEIGHBOURS, 0, 10)).toBe(0);
    const late: SourceWord[] = [{ id: "a", text: "one", start: 0.02, end: 1 }];
    expect(boundaryBefore(late, 0, 10)).toBe(0);
  });

  it("keeps the handle distance before the first word", () => {
    const late: SourceWord[] = [{ id: "a", text: "one", start: 0.5, end: 1 }];
    expect(boundaryBefore(late, 0, 10)).toBe(0.45);
  });

  it("is the boundary after the previous word", () => {
    expect(boundaryBefore(NEIGHBOURS, 1, 10)).toBe(1.05);
    expect(boundaryBefore(NEIGHBOURS, 2, 10)).toBe(2.05);
  });
});

/** Cuts one key and returns the targets, the new state and the view after the cut. */
function cutOne(state: SequenceState, words: readonly SourceWord[], key: string) {
  const view = project(state, words);
  const targets = asTargets(resolveCut(state, view, words, [key]));
  const cut = apply(state, { kind: "cut", targets }, "cut");
  if (!cut.ok) throw new Error(cut.message);
  const after = project(cut.state, words);
  return {
    targets,
    state: cut.state,
    after,
    removed: after.filter((entry) => entry.state === "removed").map((entry) => entry.wordId),
    kept: after.filter((entry) => entry.state === "kept").map((entry) => entry.wordId),
  };
}

/** Restores every removed key of `view` and returns the state after the restore. */
function restoreAll(
  state: SequenceState,
  words: readonly SourceWord[],
  view: readonly ProjectedWord[],
): SequenceState {
  const keys = view.filter((entry) => entry.state === "removed").map((entry) => entry.key);
  const restore = resolveRestoreKeys(state, view, words, keys);
  if (!("targets" in restore)) throw new Error(restore.message);
  const restored = apply(state, { kind: "restore", targets: restore.targets }, "rs");
  if (!restored.ok) throw new Error(restored.message);
  return restored.state;
}

describe("word boundaries for overlapping words (S2-03)", () => {
  it("clamps the boundary into (midpoint, next midpoint] in whole microseconds", () => {
    const words: SourceWord[] = [
      { id: "a", text: "one", start: 1, end: 1.000001 },
      { id: "b", text: "two", start: 1.000001, end: 1.000002 },
    ];
    expect(boundaryAfter(words, 0, 10)).toBe(1.000001);
  });

  it("cuts and restores nearly aligned overlapping midpoints apart", () => {
    const words: SourceWord[] = [
      { id: "a", text: "one", start: 0, end: 2.000001 },
      { id: "b", text: "two", start: 0.1, end: 1.900003 },
    ];
    const state = makeState([clip("a", 0, 10)]);
    const outcome = cutOne(state, words, "b@a");
    expect(outcome.targets).toEqual([{ itemId: "a", inSeconds: 1.000001, outSeconds: 1.950003 }]);
    expect(outcome.removed).toEqual(["b"]);
    expect(outcome.kept).toEqual(["a"]);
    expect(restoreAll(outcome.state, words, outcome.after)).toEqual(state);
  });

  it("cuts and restores the earlier English overlap word", () => {
    const state = makeState([clip("a", 0, ENGLISH_DURATION_SECONDS)]);
    const outcome = cutOne(state, ENGLISH_OVERLAP_WORDS, "o0@a");
    expect(outcome.targets).toEqual([{ itemId: "a", inSeconds: 0.95, outSeconds: 1.500001 }]);
    expect(outcome.removed).toEqual(["o0"]);
    expect(outcome.kept).toEqual(["o1", "o2"]);
    expect(restoreAll(outcome.state, ENGLISH_OVERLAP_WORDS, outcome.after)).toEqual(state);
  });

  it("cuts and restores the later English overlap word", () => {
    const state = makeState([clip("a", 0, ENGLISH_DURATION_SECONDS)]);
    const outcome = cutOne(state, ENGLISH_OVERLAP_WORDS, "o1@a");
    expect(outcome.targets).toEqual([{ itemId: "a", inSeconds: 1.500001, outSeconds: 2.35 }]);
    expect(outcome.removed).toEqual(["o1"]);
    expect(outcome.kept).toEqual(["o0", "o2"]);
    expect(restoreAll(outcome.state, ENGLISH_OVERLAP_WORDS, outcome.after)).toEqual(state);
  });

  it("cuts and restores the earlier Thai overlap word", () => {
    const state = makeState([clip("a", 0, THAI_DURATION_SECONDS)]);
    const outcome = cutOne(state, THAI_OVERLAP_WORDS, "o0@a");
    expect(outcome.targets).toEqual([{ itemId: "a", inSeconds: 0.95, outSeconds: 1.500001 }]);
    expect(outcome.removed).toEqual(["o0"]);
    expect(outcome.kept).toEqual(["o1", "o2"]);
    expect(restoreAll(outcome.state, THAI_OVERLAP_WORDS, outcome.after)).toEqual(state);
  });

  it("cuts and restores the later Thai overlap word", () => {
    const state = makeState([clip("a", 0, THAI_DURATION_SECONDS)]);
    const outcome = cutOne(state, THAI_OVERLAP_WORDS, "o1@a");
    expect(outcome.targets).toEqual([{ itemId: "a", inSeconds: 1.500001, outSeconds: 2.35 }]);
    expect(outcome.removed).toEqual(["o1"]);
    expect(outcome.kept).toEqual(["o0", "o2"]);
    expect(restoreAll(outcome.state, THAI_OVERLAP_WORDS, outcome.after)).toEqual(state);
  });

  it("cuts and restores an overlapping word across a clip boundary", () => {
    for (const text of [["outer", "inner"], ["ข้างนอก", "ข้างใน"]]) {
      const words: SourceWord[] = [
        { id: "outer", text: text[0]!, start: 0, end: 4 },
        { id: "inner", text: text[1]!, start: 2.5, end: 3.5 },
      ];
      const state = makeState([clip("a", 0, 2.5), gapItem("g", 1), clip("b", 2.5, 10)]);
      const view = project(state, words);
      expect(view.find((word) => word.wordId === "inner")?.state).toBe("kept");
      const outcome = cutOne(state, words, "inner@b");
      expect(outcome.targets).toEqual([{ itemId: "b", inSeconds: 2.5, outSeconds: 3.55 }]);
      expect(outcome.removed).toEqual(["inner"]);
      expect(outcome.kept).toEqual(["outer"]);
      expect(restoreAll(outcome.state, words, outcome.after)).toEqual(state);
    }
  });

  it("cuts only the selected duplicate occurrences (S2-22)", () => {
    for (const text of [["x", "y"], ["ก", "ข"]]) {
      const words: SourceWord[] = [
        { id: "x", text: text[0]!, start: 0.5, end: 1 },
        { id: "y", text: text[1]!, start: 2, end: 2.5 },
      ];
      const state = makeState([clip("a", 0, 4), clip("b", 0, 4)]);
      const view = project(state, words);
      const targets = asTargets(resolveCut(state, view, words, ["x@a", "y@b"]));
      expect(targets).toEqual([
        { itemId: "a", inSeconds: 0.45, outSeconds: 1.05 },
        { itemId: "b", inSeconds: 1.05, outSeconds: 2.55 },
      ]);
      const cut = apply(state, { kind: "cut", targets }, "cut");
      if (!cut.ok) throw new Error(cut.message);
      const after = project(cut.state, words);
      expect(after.filter((word) => word.state === "removed").map((word) => word.wordId)).toEqual(["x", "y"]);
      expect(after.filter((word) => word.state === "kept").map((word) => word.wordId)).toEqual(["y", "x"]);
      expect(restoreAll(cut.state, words, after)).toEqual(state);
    }
  });

  it("places the English boundary after the first midpoint", () => {
    const boundary = boundaryAfter(ENGLISH_OVERLAP_WORDS, 0, ENGLISH_DURATION_SECONDS);
    expect(boundary).toBeGreaterThan(1.5);
    expect(boundary).toBeLessThanOrEqual(1.75);
    expect(boundary).toBe(1.500001);
  });

  it("cuts the earlier English word away and keeps the neighbour", () => {
    const state = makeState([clip("a", 0, 12.5)]);
    const view = project(state, ENGLISH_OVERLAP_WORDS);
    const target = asTargets(resolveCut(state, view, ENGLISH_OVERLAP_WORDS, ["o0@a"]))[0];
    expect(target).toEqual({ itemId: "a", inSeconds: 0.95, outSeconds: 1.500001 });
    const after = makeState([clip("a", 0, 0.95), removed("r", 0.95, 1.500001), clip("b", 1.500001, 12.5)]);
    const afterView = project(after, ENGLISH_OVERLAP_WORDS);
    expect(afterView.find((word) => word.wordId === "o0")?.state).toBe("removed");
    expect(afterView.find((word) => word.wordId === "o1")?.state).toBe("kept");
    expect(afterView.find((word) => word.wordId === "o2")?.state).toBe("kept");
  });

  it("cuts the later English word and keeps the earlier one", () => {
    const state = makeState([clip("a", 0, 12.5)]);
    const view = project(state, ENGLISH_OVERLAP_WORDS);
    const target = asTargets(resolveCut(state, view, ENGLISH_OVERLAP_WORDS, ["o1@a"]))[0];
    expect(target).toEqual({ itemId: "a", inSeconds: 1.500001, outSeconds: 2.35 });
    const after = makeState([clip("a", 0, 1.500001), removed("r", 1.500001, 2.35), clip("b", 2.35, 12.5)]);
    const afterView = project(after, ENGLISH_OVERLAP_WORDS);
    expect(afterView.find((word) => word.wordId === "o0")?.state).toBe("kept");
    expect(afterView.find((word) => word.wordId === "o1")?.state).toBe("removed");
    expect(afterView.find((word) => word.wordId === "o2")?.state).toBe("kept");
  });

  it("places the Thai boundary after the first midpoint", () => {
    const boundary = boundaryAfter(THAI_OVERLAP_WORDS, 0, THAI_DURATION_SECONDS);
    expect(boundary).toBeGreaterThan(1.5);
    expect(boundary).toBeLessThanOrEqual(1.75);
    expect(boundary).toBe(1.500001);
  });

  it("cuts the earlier Thai word away and keeps the neighbour", () => {
    const state = makeState([clip("a", 0, 12)]);
    const view = project(state, THAI_OVERLAP_WORDS);
    const target = asTargets(resolveCut(state, view, THAI_OVERLAP_WORDS, ["o0@a"]))[0];
    expect(target).toEqual({ itemId: "a", inSeconds: 0.95, outSeconds: 1.500001 });
    const after = makeState([clip("a", 0, 0.95), removed("r", 0.95, 1.500001), clip("b", 1.500001, 12)]);
    const afterView = project(after, THAI_OVERLAP_WORDS);
    expect(afterView.find((word) => word.wordId === "o0")?.state).toBe("removed");
    expect(afterView.find((word) => word.wordId === "o1")?.state).toBe("kept");
    expect(afterView.find((word) => word.wordId === "o2")?.state).toBe("kept");
  });

  it("cuts the later Thai word and keeps the earlier one", () => {
    const state = makeState([clip("a", 0, 12)]);
    const view = project(state, THAI_OVERLAP_WORDS);
    const target = asTargets(resolveCut(state, view, THAI_OVERLAP_WORDS, ["o1@a"]))[0];
    expect(target).toEqual({ itemId: "a", inSeconds: 1.500001, outSeconds: 2.35 });
    const after = makeState([clip("a", 0, 1.500001), removed("r", 1.500001, 2.35), clip("b", 2.35, 12)]);
    const afterView = project(after, THAI_OVERLAP_WORDS);
    expect(afterView.find((word) => word.wordId === "o0")?.state).toBe("kept");
    expect(afterView.find((word) => word.wordId === "o1")?.state).toBe("removed");
    expect(afterView.find((word) => word.wordId === "o2")?.state).toBe("kept");
  });
});

describe("selection refuses a transcript that is not normalised", () => {
  const words: SourceWord[] = [
    { id: "a", text: "one", start: 0, end: 4 },
    { id: "b", text: "two", start: 1, end: 1.5 },
  ];

  it("refuses a cut first, before the empty selection", () => {
    const state = makeState([clip("a", 0, 10)]);
    const result = resolveCut(state, project(state, words), words, []);
    expectRefusal(result);
    expect(result).toMatchObject({ message: "The transcript words are not normalised." });
  });

  it("refuses a move", () => {
    const state = makeState([clip("a", 0, 10)]);
    const result = resolveMove(state, project(state, words), words, ["a@a"]);
    expectRefusal(result);
    expect(result).toMatchObject({ message: "The transcript words are not normalised." });
  });

  it("refuses a restore", () => {
    const state = makeState([removed("r", 0, 10)]);
    const result = resolveRestoreKeys(state, project(state, words), words, ["a@r"]);
    expectRefusal(result);
    expect(result).toMatchObject({ message: "The transcript words are not normalised." });
  });
});

describe("resolveCut turns kept keys into clip targets", () => {
  const whole = makeState([clip("a", 0, 12.5)]);
  const wholeView = project(whole, ENGLISH_WORDS);

  it("refuses an empty selection", () => {
    expectRefusal(resolveCut(whole, wholeView, ENGLISH_WORDS, []));
  });

  it("refuses an unknown key", () => {
    expectRefusal(resolveCut(whole, wholeView, ENGLISH_WORDS, ["w99@a"]));
  });

  it("refuses a removed key", () => {
    const marked = makeState([clip("a", 0, 3), removed("r", 3, 12.5)]);
    const markedView = project(marked, ENGLISH_WORDS);
    const removedKey = markedView.find((word) => word.state === "removed")!.key;
    expectRefusal(resolveCut(marked, markedView, ENGLISH_WORDS, [removedKey]));
  });

  it("cuts one word between its source neighbours", () => {
    expect(asTargets(resolveCut(whole, wholeView, ENGLISH_WORDS, ["w7@a"]))).toEqual([
      { itemId: "a", inSeconds: 2.67, outSeconds: 3.03 },
    ]);
  });

  it("cuts a run of consecutive words as one range", () => {
    expect(
      asTargets(resolveCut(whole, wholeView, ENGLISH_WORDS, ["w7@a", "w8@a", "w9@a"])),
    ).toEqual([{ itemId: "a", inSeconds: 2.67, outSeconds: 3.61 }]);
  });

  it("keeps the selection order independent and drops duplicate keys", () => {
    expect(
      asTargets(resolveCut(whole, wholeView, ENGLISH_WORDS, ["w8@a", "w7@a", "w7@a"])),
    ).toEqual([{ itemId: "a", inSeconds: 2.67, outSeconds: 3.29 }]);
  });

  it("splits non-consecutive words into separate ranges", () => {
    expect(
      asTargets(resolveCut(whole, wholeView, ENGLISH_WORDS, ["w7@a", "w9@a"])),
    ).toEqual([
      { itemId: "a", inSeconds: 2.67, outSeconds: 3.03 },
      { itemId: "a", inSeconds: 3.29, outSeconds: 3.61 },
    ]);
  });

  it("gives each occurrence of one range its own target in sequence order", () => {
    const twice = makeState([clip("a", 0, 12.5), clip("b", 0, 12.5)]);
    const twiceView = project(twice, ENGLISH_WORDS);
    expect(
      asTargets(resolveCut(twice, twiceView, ENGLISH_WORDS, ["w7@b", "w7@a"])),
    ).toEqual([
      { itemId: "a", inSeconds: 2.67, outSeconds: 3.03 },
      { itemId: "b", inSeconds: 2.67, outSeconds: 3.03 },
    ]);
  });

  it("returns one target per clip range in sequence order", () => {
    const split = makeState([clip("b", 6, 12.5), clip("a", 0, 3)]);
    const splitView = project(split, ENGLISH_WORDS);
    expect(
      asTargets(resolveCut(split, splitView, ENGLISH_WORDS, ["w7@a", "w16@b"])),
    ).toEqual([
      { itemId: "b", inSeconds: 6, outSeconds: 6.6 },
      { itemId: "a", inSeconds: 2.67, outSeconds: 3 },
    ]);
  });

  it("clamps the range to the clip bounds", () => {
    const inner = makeState([clip("c", 0.5, 12.5)]);
    const innerView = project(inner, ENGLISH_WORDS);
    expect(asTargets(resolveCut(inner, innerView, ENGLISH_WORDS, ["w1@c"]))).toEqual([
      { itemId: "c", inSeconds: 0.5, outSeconds: 1.03 },
    ]);
  });
});

describe("resolveMove builds one contiguous span", () => {
  const whole = makeState([clip("a", 0, 12.5)]);

  it("moves one clip like a cut", () => {
    const view = project(whole, ENGLISH_WORDS);
    const keys = ["w7@a", "w8@a"];
    expect(resolveMove(whole, view, ENGLISH_WORDS, keys)).toEqual(
      resolveCut(whole, view, ENGLISH_WORDS, keys),
    );
  });

  it("refuses an empty selection", () => {
    expectRefusal(resolveMove(whole, project(whole, ENGLISH_WORDS), ENGLISH_WORDS, []));
  });

  it("refuses a hole of unselected kept words", () => {
    const view = project(whole, ENGLISH_WORDS);
    const result = resolveMove(whole, view, ENGLISH_WORDS, ["w7@a", "w9@a"]);
    expectRefusal(result);
    expect(result).toMatchObject({ message: expect.stringContaining("continuous") });
  });

  it("refuses a hole across two clips", () => {
    const state = makeState([clip("a", 0, 3), clip("b", 6, 12.5)]);
    const view = project(state, ENGLISH_WORDS);
    expectRefusal(resolveMove(state, view, ENGLISH_WORDS, ["w7@a", "w17@b"]));
  });

  it("moves across removed words with no kept hole", () => {
    const state = makeState([clip("a", 0, 3), removed("r", 3, 6), clip("b", 6, 12.5)]);
    const view = project(state, ENGLISH_WORDS);
    expect(asTargets(resolveMove(state, view, ENGLISH_WORDS, ["w7@a", "w16@b"]))).toEqual([
      { itemId: "a", inSeconds: 2.67, outSeconds: 3 },
      { itemId: "r" },
      { itemId: "b", inSeconds: 6, outSeconds: 6.6 },
    ]);
  });

  it("includes the gap and both clips between the selected words", () => {
    const state = makeState([
      clip("a", 0, 1),
      gapItem("g", 1),
      clip("b", 1, 2),
      clip("c", 2, 3),
    ]);
    const words: SourceWord[] = [
      { id: "a", text: "one", start: 0.05, end: 0.95 },
      { id: "b", text: "two", start: 1.05, end: 1.95 },
      { id: "c", text: "three", start: 2.05, end: 2.95 },
    ];
    const view = project(state, words);
    expect(asTargets(resolveMove(state, view, words, ["a@a", "b@b"]))).toEqual([
      { itemId: "a", inSeconds: 0, outSeconds: 1 },
      { itemId: "g" },
      { itemId: "b", inSeconds: 1, outSeconds: 2 },
    ]);
  });

  it("moves a silent clip between the selected words as a whole", () => {
    const state = makeState([clip("a", 0, 1), clip("quiet", 1, 2), clip("b", 2, 3)]);
    const words: SourceWord[] = [
      { id: "x", text: "one", start: 0.05, end: 0.95 },
      { id: "y", text: "two", start: 2.05, end: 2.95 },
    ];
    const view = project(state, words);
    expect(asTargets(resolveMove(state, view, words, ["x@a", "y@b"]))).toEqual([
      { itemId: "a", inSeconds: 0, outSeconds: 1 },
      { itemId: "quiet", inSeconds: 1, outSeconds: 2 },
      { itemId: "b", inSeconds: 2, outSeconds: 3 },
    ]);
  });

  it("moves a whole removed range between the selected words", () => {
    const state = makeState([clip("a", 0, 1), removed("r", 1, 2), clip("b", 2, 3)]);
    const words: SourceWord[] = [
      { id: "x", text: "one", start: 0.05, end: 0.95 },
      { id: "z", text: "gone", start: 1.05, end: 1.95 },
      { id: "y", text: "two", start: 2.05, end: 2.95 },
    ];
    const view = project(state, words);
    expect(view.find((word) => word.wordId === "z")?.state).toBe("removed");
    expect(asTargets(resolveMove(state, view, words, ["x@a", "y@b"]))).toEqual([
      { itemId: "a", inSeconds: 0, outSeconds: 1 },
      { itemId: "r" },
      { itemId: "b", inSeconds: 2, outSeconds: 3 },
    ]);
  });

  it("extends the first clip of a move to its end", () => {
    const state = makeState([clip("a", 0, 5), clip("b", 5, 10)]);
    const words: SourceWord[] = [
      { id: "x", text: "one", start: 0.1, end: 0.5 },
      { id: "y", text: "two", start: 6, end: 6.5 },
    ];
    const view = project(state, words);
    expect(asTargets(resolveMove(state, view, words, ["x@a", "y@b"]))).toEqual([
      { itemId: "a", inSeconds: 0.05, outSeconds: 5 },
      { itemId: "b", inSeconds: 5, outSeconds: 6.55 },
    ]);
  });
});

describe("resolveRestoreKeys turns removed keys into restore targets", () => {
  /** Cuts words from one clip and returns the state, the removed id and the view. */
  function cutWords(keys: readonly string[]) {
    const state = makeState([clip("a", 0, 12.5)]);
    const targets = asTargets(resolveCut(state, project(state, ENGLISH_WORDS), ENGLISH_WORDS, keys));
    const cut = apply(state, { kind: "cut", targets }, "cut");
    if (!cut.ok) throw new Error(cut.message);
    return cut.state;
  }

  it("gives the same range as the cut for removed keys", () => {
    const state = cutWords(["w7@a", "w8@a"]);
    const view = project(state, ENGLISH_WORDS);
    const removedId = view.find((word) => word.state === "removed")!.itemId!;
    const keys = view.filter((word) => word.state === "removed").map((word) => word.key);
    expect(keys).toEqual([`w7@${removedId}`, `w8@${removedId}`]);
    expect(resolveRestoreKeys(state, view, ENGLISH_WORDS, keys)).toEqual({
      targets: [{ itemId: removedId, inSeconds: 2.67, outSeconds: 3.29 }],
    });
  });

  it("orders the selection in source time", () => {
    const state = cutWords(["w7@a", "w8@a"]);
    const view = project(state, ENGLISH_WORDS);
    const removedId = view.find((word) => word.state === "removed")!.itemId!;
    expect(resolveRestoreKeys(state, view, ENGLISH_WORDS, [`w8@${removedId}`, `w7@${removedId}`])).toEqual({
      targets: [{ itemId: removedId, inSeconds: 2.67, outSeconds: 3.29 }],
    });
  });

  it("gives the same range for Thai words", () => {
    const thai = makeState([clip("a", 0, 12)]);
    const targets = asTargets(resolveCut(thai, project(thai, THAI_WORDS), THAI_WORDS, ["w5@a", "w6@a"]));
    const cut = apply(thai, { kind: "cut", targets }, "cut");
    if (!cut.ok) throw new Error(cut.message);
    const view = project(cut.state, THAI_WORDS);
    const removedId = view.find((word) => word.state === "removed")!.itemId!;
    const keys = view.filter((word) => word.state === "removed").map((word) => word.key);
    expect(resolveRestoreKeys(cut.state, view, THAI_WORDS, keys)).toEqual({
      targets: [{ itemId: removedId, inSeconds: 1.48, outSeconds: 1.8 }],
    });
  });

  it("gives one target per run, so an unselected word between two words stays removed", () => {
    const state = cutWords(["w7@a", "w8@a", "w9@a"]);
    const view = project(state, ENGLISH_WORDS);
    const removedId = view.find((word) => word.state === "removed")!.itemId!;
    expect(resolveRestoreKeys(state, view, ENGLISH_WORDS, [`w7@${removedId}`, `w9@${removedId}`])).toEqual({
      targets: [
        { itemId: removedId, inSeconds: 2.67, outSeconds: 3.03 },
        { itemId: removedId, inSeconds: 3.29, outSeconds: 3.61 },
      ],
    });
  });

  it("clamps the target to the removed range", () => {
    const state = makeState([clip("a", 0, 2.8), removed("r", 2.8, 3.5), clip("b", 3.5, 12.5)]);
    const view = project(state, ENGLISH_WORDS);
    const keys = view.filter((word) => word.wordId === "w7" || word.wordId === "w8").map((word) => word.key);
    expect(keys).toEqual(["w7@r", "w8@r"]);
    expect(resolveRestoreKeys(state, view, ENGLISH_WORDS, keys)).toEqual({
      targets: [{ itemId: "r", inSeconds: 2.8, outSeconds: 3.29 }],
    });
  });

  it("groups the targets by removed range", () => {
    const state = cutWords(["w7@a", "w9@a"]);
    const view = project(state, ENGLISH_WORDS);
    const ids = [...new Set(view.filter((word) => word.state === "removed").map((word) => word.itemId))];
    expect(ids).toHaveLength(2);
    const keys = view.filter((word) => word.state === "removed").map((word) => word.key);
    const result = resolveRestoreKeys(state, view, ENGLISH_WORDS, keys);
    if (!("targets" in result)) throw new Error(result.message);
    expect(result.targets).toHaveLength(2);
    expect(new Set(result.targets.map((target) => target.itemId))).toEqual(new Set(ids));
  });

  it("refuses an empty selection", () => {
    const state = makeState([clip("a", 0, 12.5)]);
    expectRefusal(resolveRestoreKeys(state, project(state, ENGLISH_WORDS), ENGLISH_WORDS, []));
  });

  it("refuses a stale key by name", () => {
    const state = makeState([clip("a", 0, 12.5)]);
    const result = resolveRestoreKeys(state, project(state, ENGLISH_WORDS), ENGLISH_WORDS, ["w8@r"]);
    expectRefusal(result);
    expect(result).toMatchObject({ message: expect.stringContaining("w8@r") });
  });

  it("refuses a kept key by name", () => {
    const state = makeState([clip("a", 0, 12.5)]);
    const result = resolveRestoreKeys(state, project(state, ENGLISH_WORDS), ENGLISH_WORDS, ["w7@a"]);
    expectRefusal(result);
    expect(result).toMatchObject({ message: expect.stringContaining("w7@a") });
  });

  it("refuses a key whose range now plays again", () => {
    const state = cutWords(["w7@a"]);
    const view = project(state, ENGLISH_WORDS);
    const removedId = view.find((word) => word.state === "removed")!.itemId!;
    const restored = apply(state, { kind: "restore", targets: [{ itemId: removedId }] }, "rs");
    if (!restored.ok) throw new Error(restored.message);
    const staleView = project(restored.state, ENGLISH_WORDS);
    expect(staleView.find((word) => word.wordId === "w7")?.state).toBe("kept");
    const result = resolveRestoreKeys(restored.state, view, ENGLISH_WORDS, [`w7@${removedId}`]);
    expectRefusal(result);
  });
});

describe("gapPointAfterWord finds the point after a kept word", () => {
  const whole = makeState([clip("a", 0, 12.5)]);

  it("points at the end of the word inside the clip", () => {
    const view = project(whole, ENGLISH_WORDS);
    expect(gapPointAfterWord(whole, view, "w10@a")).toEqual({
      ok: true,
      point: { itemId: "a", atSeconds: 3.78 },
    });
  });

  it("points before the next item when the word ends at the clip end", () => {
    const state = makeState([clip("a", 0, 11.4), clip("b", 0, 11.4)]);
    const view = project(state, ENGLISH_WORDS);
    const result = gapPointAfterWord(state, view, "w29@a");
    const point: Point | undefined = result.ok ? result.point : undefined;
    expect(point).toEqual({ itemId: "b" });
  });

  it("points before a gap that follows the clip, which the view does not show", () => {
    const gap: SequenceItem = { kind: "gap", id: "g", seconds: 1 };
    const state = makeState([clip("a", 0, 11.4), gap, clip("b", 0, 11.4)]);
    const view = project(state, ENGLISH_WORDS);
    expect(gapPointAfterWord(state, view, "w29@a")).toEqual({ ok: true, point: { itemId: "g" } });
  });

  it("points at the end when no item follows", () => {
    const state = makeState([clip("a", 0, 11.4)]);
    const view = project(state, ENGLISH_WORDS);
    expect(gapPointAfterWord(state, view, "w29@a")).toEqual({ ok: true, point: null });
  });

  it("refuses an unknown key", () => {
    const view = project(whole, ENGLISH_WORDS);
    expectRefusal(gapPointAfterWord(whole, view, "w99@a"));
  });

  it("refuses a removed key", () => {
    const marked = makeState([clip("a", 0, 3), removed("r", 3, 12.5)]);
    const view = project(marked, ENGLISH_WORDS);
    const removedKey = view.find((word) => word.state === "removed")!.key;
    expectRefusal(gapPointAfterWord(marked, view, removedKey));
  });
});

describe("boundaryAfter breaks a half-microsecond tie toward the earlier position", () => {
  it("rounds a half-microsecond gap midpoint down (S2-27)", () => {
    const words: SourceWord[] = [
      { id: "a", text: "first", start: 0.5, end: 1 },
      { id: "b", text: "second", start: 1.000001, end: 1.5 },
    ];
    expect(boundaryAfter(words, 0, 2)).toBe(1);
  });
});

describe("recordedCutInput", () => {
  /** Source words, including a removed second "um". The generated clip reuses their times. */
  const SOURCE: SourceWord[] = [
    { id: "s0", text: "so", start: 0, end: 0.4 },
    { id: "s1", text: "um", start: 0.5, end: 0.9 },
    { id: "s2", text: "the", start: 1, end: 1.4 },
    { id: "s3", text: "um", start: 1.5, end: 1.9 },
    { id: "s4", text: "end", start: 9.5, end: 9.98 },
  ];

  /** Asset-local words that overlap the source times above and one long word. */
  const GENERATED_WORDS: SourceWord[] = [
    { id: "g1:w1", text: "um", start: 0.5, end: 0.9 },
    { id: "g1:w2", text: "long", start: 1, end: 25 },
  ];

  const items: SequenceItem[] = [
    clip("c0", 0, 1.5),
    {
      kind: "generated",
      id: "g1",
      assetId: "asset-1",
      assetDurationSeconds: 40,
      inSeconds: 0,
      outSeconds: 30,
      punchInId: "p1",
      words: GENERATED_WORDS,
      text: "um long",
      cover: "auto",
      coverSourceSeconds: 0.5,
    },
    removed("r0", 1.5, 2),
    gapItem("gap1", 30),
    clip("c1", 2, 10),
  ];

  const state = makeState(items);
  const projection = project(state, SOURCE);

  it("keeps recorded occurrences in display order with their full display indices", () => {
    expect(projection.map((entry) => entry.key)).toEqual([
      "s0@c0",
      "s1@c0",
      "s2@c0",
      "g1:w1@g1",
      "g1:w2@g1",
      "s3@r0",
      "s4@c1",
    ]);

    const input = recordedCutInput(items, projection);

    expect(input.recorded.map((entry) => entry.key)).toEqual([
      "s0@c0",
      "s1@c0",
      "s2@c0",
      "s3@r0",
      "s4@c1",
    ]);
    expect(input.displayIndices).toEqual([0, 1, 2, 5, 6]);
    expect(input.recorded.every((entry) => entry.origin !== "generated")).toBe(true);
  });

  it("lists each source word once, removed words included, and no generated word", () => {
    const input = recordedCutInput(items, projection);

    expect(input.words.map((word) => word.id)).toEqual(["s0", "s1", "s2", "s3", "s4"]);
    expect(input.words[3]).toEqual({ id: "s3", text: "um", start: 1.5, end: 1.9 });
    expect(isNormalized(input.words)).toBe(true);
    // The mixed word list of the whole view would overlap, which resolveCut refuses.
    const mixed = [...SOURCE, ...GENERATED_WORDS];
    expect(isNormalized(mixed)).toBe(false);
  });

  it("takes the source duration from clips and removed ranges, not from generated or gap time", () => {
    expect(recordedCutInput(items, projection).sourceDurationSeconds).toBe(10);
    expect(
      recordedCutInput([clip("c0", 0, 3), removed("r0", 3, 4.5), gapItem("gap", 60)], []).sourceDurationSeconds,
    ).toBe(4.5);
  });

  it("returns a zero duration and no words for an empty view", () => {
    expect(recordedCutInput([], [])).toEqual({
      recorded: [],
      displayIndices: [],
      words: [],
      sourceDurationSeconds: 0,
    });
  });

  it("keeps the first occurrence of a word that shows twice", () => {
    const doubled: SequenceItem[] = [clip("c0", 0, 0.45), clip("c2", 0, 0.45)];
    const view = project(makeState(doubled), SOURCE.slice(0, 1));
    expect(view.map((entry) => entry.key)).toEqual(["s0@c0", "s0@c2"]);

    const input = recordedCutInput(doubled, view);

    expect(input.words).toEqual([{ id: "s0", text: "so", start: 0, end: 0.4 }]);
    expect(input.displayIndices).toEqual([0, 1]);
  });

  it("sorts words by source start then end when the view order differs", () => {
    const moved: SequenceItem[] = [clip("c1", 1, 1.5), clip("c0", 0, 0.45)];
    const view = project(makeState(moved), [SOURCE[0]!, SOURCE[2]!]);
    expect(view.map((entry) => entry.wordId)).toEqual(["s2", "s0"]);

    const input = recordedCutInput(moved, view);

    expect(input.words.map((word) => word.id)).toEqual(["s0", "s2"]);
    expect(input.recorded.map((entry) => entry.wordId)).toEqual(["s2", "s0"]);
  });

  it("gives the same cut targets as the explicit source ranges and ignores generated words", () => {
    const input = recordedCutInput(items, projection);
    const cutState = { ...state, sourceDurationSeconds: input.sourceDurationSeconds };

    const targets = resolveCut(cutState, input.recorded, input.words, ["s1@c0"]);

    expect(targets).toEqual([{ itemId: "c0", inSeconds: 0.45, outSeconds: 0.95 }]);
  });

  it("cuts across clips in sequence order from mapped keys only", () => {
    const input = recordedCutInput(items, projection);
    const cutState = { ...state, sourceDurationSeconds: input.sourceDurationSeconds };

    const targets = asTargets(resolveCut(cutState, input.recorded, input.words, ["s4@c1", "s0@c0"]));

    expect(targets.map((target) => target.itemId)).toEqual(["c0", "c1"]);
    expect(targets).toEqual([
      { itemId: "c0", inSeconds: 0, outSeconds: 0.45 },
      { itemId: "c1", inSeconds: 2, outSeconds: 10 },
    ]);
  });

  it("refuses a removed or unmapped key instead of cutting it", () => {
    const input = recordedCutInput(items, projection);
    const cutState = { ...state, sourceDurationSeconds: input.sourceDurationSeconds };

    expectRefusal(resolveCut(cutState, input.recorded, input.words, ["s3@r0"]));
    expectRefusal(resolveCut(cutState, input.recorded, input.words, ["g1:w1@g1"]));
  });

  it("refuses overlapping source words rather than merging distinct ids", () => {
    const overlapping: SourceWord[] = [
      { id: "x1", text: "one", start: 0, end: 1 },
      { id: "x2", text: "two", start: 0.2, end: 0.8 },
    ];
    const list: SequenceItem[] = [clip("c0", 0, 2)];
    const view = project(makeState(list), overlapping);
    const input = recordedCutInput(list, view);

    expect(input.words.map((word) => word.id)).toEqual(["x1", "x2"]);
    expectRefusal(
      resolveCut(
        { ...makeState(list), sourceDurationSeconds: input.sourceDurationSeconds },
        input.recorded,
        input.words,
        ["x1@c0"],
      ),
    );
  });
});

describe("moveDestination", () => {
  async function loadMoveDestination() {
    const mod = (await import("./select")) as Record<string, unknown>;
    const fn = mod.moveDestination;
    if (typeof fn !== "function") {
      throw new Error("moveDestination is not exported from ./select");
    }
    return fn as (
      snap: { state: SequenceState; projection: readonly ProjectedWord[] },
      dest: string | null,
      words: readonly SourceWord[],
    ) => { to: Point } | null;
  }

  it("returns the end point for null", async () => {
    const moveDestination = await loadMoveDestination();
    const state = makeState([clip("c0", 0, 10)], []);
    const projection = project(state, ENGLISH_WORDS);
    expect(moveDestination({ state, projection }, null, ENGLISH_WORDS)).toEqual({ to: null });
  });

  it("returns a split point before a kept word inside its clip", async () => {
    const moveDestination = await loadMoveDestination();
    const state = makeState([clip("c0", 0, 10)], []);
    const projection = project(state, ENGLISH_WORDS);
    // w1 "morning" starts after w0; boundary before w1 is the gap midpoint at 0.48 s.
    expect(moveDestination({ state, projection }, "w1@c0", ENGLISH_WORDS)).toEqual({
      to: { itemId: "c0", atSeconds: 0.48 },
    });
  });

  it("returns before-item when the boundary is at the clip start", async () => {
    const moveDestination = await loadMoveDestination();
    // Clip starts at 0.15 s, which equals the boundary before w0.
    const state = makeState([clip("c0", 0.15, 10)], []);
    const projection = project(state, ENGLISH_WORDS);
    expect(moveDestination({ state, projection }, "w0@c0", ENGLISH_WORDS)).toEqual({
      to: { itemId: "c0" },
    });
  });

  it("returns the removed range item for a removed key", async () => {
    const moveDestination = await loadMoveDestination();
    // w1 "morning" (0.52-0.98) falls inside the removed range r0 (0.48-1.04).
    const state = makeState(
      [clip("c0", 0, 0.48), removed("r0", 0.48, 1.04), clip("c1", 1.04, 10)],
      [],
    );
    const projection = project(state, ENGLISH_WORDS);
    const removedEntry = projection.find(
      (entry) => entry.wordId === "w1" && entry.state === "removed",
    );
    expect(removedEntry).toBeDefined();
    expect(moveDestination({ state, projection }, removedEntry!.key, ENGLISH_WORDS)).toEqual({
      to: { itemId: "r0" },
    });
  });

  it("returns null for an unknown key", async () => {
    const moveDestination = await loadMoveDestination();
    const state = makeState([clip("c0", 0, 10)], []);
    const projection = project(state, ENGLISH_WORDS);
    expect(moveDestination({ state, projection }, "missing@c0", ENGLISH_WORDS)).toBeNull();
  });
});
