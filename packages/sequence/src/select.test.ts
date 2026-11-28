import { describe, expect, it } from "vitest";
import { ENGLISH_DURATION_SECONDS, ENGLISH_WORDS } from "./fixtures/english";
import { THAI_DURATION_SECONDS, THAI_WORDS } from "./fixtures/thai";
import { project } from "./project";
import {
  boundaryAfter,
  boundaryBefore,
  gapPointAfterWord,
  resolveCut,
  resolveMove,
  resolveRestore,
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

function asRange(result: Range | Refusal): Range {
  if (!("ok" in result)) return result;
  throw new Error(`expected a range, got ${result.code}: ${result.message}`);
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

  it("resolves a move to the same targets as a cut", () => {
    const keys = ["w7@a", "w9@a"];
    expect(resolveMove(whole, wholeView, ENGLISH_WORDS, keys)).toEqual(
      resolveCut(whole, wholeView, ENGLISH_WORDS, keys),
    );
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
