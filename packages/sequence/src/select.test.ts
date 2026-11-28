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
import { project } from "./project";
import {
  boundaryAfter,
  boundaryBefore,
  gapPointAfterWord,
  resolveCut,
  resolveMove,
  resolveRestore,
  resolveRestoreKeys,
} from "./select";
import type {
  Point,
  Refusal,
  SequenceItem,
  SequenceState,
  SourceWord,
  Target,
} from "./types";

const DURATION = ENGLISH_DURATION_SECONDS;

function clip(id: string, inSeconds: number, outSeconds: number): SequenceItem {
  return { kind: "clip", id, inSeconds, outSeconds };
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

type Range = { inSeconds: number; outSeconds: number };

/** The one range of a restore that resolved to a single run. */
function asRange(result: { ranges: Range[] } | Refusal): Range {
  if ("ok" in result) throw new Error(`expected a range, got ${result.code}: ${result.message}`);
  expect(result.ranges).toHaveLength(1);
  return result.ranges[0]!;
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

describe("word boundaries for overlapping words", () => {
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
    const after = makeState([clip("a", 0, 0.95), clip("b", 1.500001, 12.5)]);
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
    const after = makeState([clip("a", 0, 1.500001), clip("b", 2.35, 12.5)]);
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
    const after = makeState([clip("a", 0, 0.95), clip("b", 1.500001, 12)]);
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
    const after = makeState([clip("a", 0, 1.500001), clip("b", 2.35, 12)]);
    const afterView = project(after, THAI_OVERLAP_WORDS);
    expect(afterView.find((word) => word.wordId === "o0")?.state).toBe("kept");
    expect(afterView.find((word) => word.wordId === "o1")?.state).toBe("removed");
    expect(afterView.find((word) => word.wordId === "o2")?.state).toBe("kept");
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
    const partial = makeState([clip("a", 0, 3)]);
    const partialView = project(partial, ENGLISH_WORDS);
    expectRefusal(resolveCut(partial, partialView, ENGLISH_WORDS, ["w8@removed"]));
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
    const state = makeState([clip("a", 0, 3), clip("b", 6, 12.5)]);
    const view = project(state, ENGLISH_WORDS);
    expect(asTargets(resolveMove(state, view, ENGLISH_WORDS, ["w7@a", "w16@b"]))).toEqual([
      { itemId: "a", inSeconds: 2.67, outSeconds: 3 },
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

describe("resolveRestore uses the same source range as a cut", () => {
  const whole = makeState([clip("a", 0, 12.5)]);
  const wholeView = project(whole, ENGLISH_WORDS);

  it("gives the same range for English words", () => {
    const target = asTargets(
      resolveCut(whole, wholeView, ENGLISH_WORDS, ["w7@a", "w8@a"]),
    )[0];
    const range = asRange(
      resolveRestore(ENGLISH_WORDS, ["w7", "w8"], ENGLISH_DURATION_SECONDS),
    );
    expect(target).toEqual({ itemId: "a", ...range });
    expect(range).toEqual({ inSeconds: 2.67, outSeconds: 3.29 });
  });

  it("orders the selection in source time", () => {
    const range = asRange(resolveRestore(ENGLISH_WORDS, ["w8", "w7"], ENGLISH_DURATION_SECONDS));
    expect(range).toEqual({ inSeconds: 2.67, outSeconds: 3.29 });
  });

  it("gives the same range for Thai words", () => {
    const thaiState = makeState([clip("a", 0, 12)]);
    const thaiView = project(thaiState, THAI_WORDS);
    const target = asTargets(resolveCut(thaiState, thaiView, THAI_WORDS, ["w5@a", "w6@a"]))[0];
    const range = asRange(resolveRestore(THAI_WORDS, ["w6", "w5"], THAI_DURATION_SECONDS));
    expect(target).toEqual({ itemId: "a", ...range });
    expect(range).toEqual({ inSeconds: 1.48, outSeconds: 1.8 });
  });

  it("caps a wide Thai gap at the word handles", () => {
    expect(asRange(resolveRestore(THAI_WORDS, ["w19"], THAI_DURATION_SECONDS))).toEqual({
      inSeconds: 5.89,
      outSeconds: 6.21,
    });
  });

  it("refuses an empty selection", () => {
    expectRefusal(resolveRestore(ENGLISH_WORDS, [], ENGLISH_DURATION_SECONDS));
  });

  it("refuses an unknown word id", () => {
    expectRefusal(resolveRestore(ENGLISH_WORDS, ["w7", "zz"], ENGLISH_DURATION_SECONDS));
  });

  it("gives one range per run, so an unselected word between two words stays removed", () => {
    const result = resolveRestore(ENGLISH_WORDS, ["w7", "w9"], ENGLISH_DURATION_SECONDS);
    expect(result).toEqual({
      ranges: [
        asRange(resolveRestore(ENGLISH_WORDS, ["w7"], ENGLISH_DURATION_SECONDS)),
        asRange(resolveRestore(ENGLISH_WORDS, ["w9"], ENGLISH_DURATION_SECONDS)),
      ],
    });
  });

  it("gives one range for a run of neighbours in source order", () => {
    const result = resolveRestore(ENGLISH_WORDS, ["w7", "w8", "w9"], ENGLISH_DURATION_SECONDS);
    const first = asRange(resolveRestore(ENGLISH_WORDS, ["w7"], ENGLISH_DURATION_SECONDS));
    const last = asRange(resolveRestore(ENGLISH_WORDS, ["w9"], ENGLISH_DURATION_SECONDS));
    expect(result).toEqual({ ranges: [{ inSeconds: first.inSeconds, outSeconds: last.outSeconds }] });
  });
});

describe("resolveRestoreKeys reads removed keys from the view", () => {
  const partial = makeState([clip("a", 0, 3)]);
  const partialView = project(partial, ENGLISH_WORDS);

  it("gives the same range as resolveRestore for removed keys", () => {
    const range = asRange(
      resolveRestoreKeys(
        partialView,
        ENGLISH_WORDS,
        ["w9@removed", "w8@removed"],
        ENGLISH_DURATION_SECONDS,
      ),
    );
    expect(range).toEqual({ inSeconds: 3.03, outSeconds: 3.61 });
    expect(range).toEqual(asRange(resolveRestore(ENGLISH_WORDS, ["w8", "w9"], ENGLISH_DURATION_SECONDS)));
  });

  it("refuses a stale key by name", () => {
    const result = resolveRestoreKeys([], ENGLISH_WORDS, ["w8@removed"], ENGLISH_DURATION_SECONDS);
    expectRefusal(result);
    expect(result).toMatchObject({ message: expect.stringContaining("w8@removed") });
  });

  it("refuses a kept key by name", () => {
    const result = resolveRestoreKeys(partialView, ENGLISH_WORDS, ["w7@a"], ENGLISH_DURATION_SECONDS);
    expectRefusal(result);
    expect(result).toMatchObject({ message: expect.stringContaining("w7@a") });
  });

  it("refuses an empty selection", () => {
    expectRefusal(resolveRestoreKeys(partialView, ENGLISH_WORDS, [], ENGLISH_DURATION_SECONDS));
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
    const partial = makeState([clip("a", 0, 3)]);
    const view = project(partial, ENGLISH_WORDS);
    expectRefusal(gapPointAfterWord(partial, view, "w8@removed"));
  });
});
