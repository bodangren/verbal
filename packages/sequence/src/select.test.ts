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
import {
  boundaryAfter,
  boundaryBefore,
  gapPointAfterWord,
  resolveCut,
  resolveMove,
  resolveRestoreKeys,
} from "./select";
import type {
  Clip,
  Point,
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

describe("word boundaries for overlapping words (S2-03)", () => {
  it("clamps the boundary into (midpoint, next midpoint] in whole microseconds", () => {
    const words: SourceWord[] = [
      { id: "a", text: "one", start: 1, end: 1.000001 },
      { id: "b", text: "two", start: 1.000001, end: 1.000002 },
    ];
    expect(boundaryAfter(words, 0, 10)).toBe(1.000001);
  });

  it("keeps nearly aligned overlapping midpoints in separate groups", () => {
    const words: SourceWord[] = [
      { id: "a", text: "one", start: 0, end: 2.000001 },
      { id: "b", text: "two", start: 0.1, end: 1.900003 },
    ];
    const state = makeState([clip("a", 0, 10)]);
    const view = project(state, words);
    const target = asTargets(resolveCut(state, view, words, ["b@a"]))[0];
    if (!target || !("inSeconds" in target)) throw new Error("expected a ranged target");
    expect(target.inSeconds).toBeGreaterThan(1.0000005);
    const cut = apply(state, { kind: "cut", targets: [target!] }, "cut");
    if (!cut.ok) throw new Error(cut.message);
    const after = project(cut.state, words);
    expect(after.find((word) => word.wordId === "a")?.state).toBe("kept");
    expect(after.find((word) => word.wordId === "b")?.state).toBe("removed");
  });

  it("cuts and restores nested words together when the first is selected", () => {
    for (const text of [["one", "two"], ["สวัสดี", "ครับ"]]) {
      const words: SourceWord[] = [
        { id: "a", text: text[0]!, start: 0, end: 4 },
        { id: "b", text: text[1]!, start: 1, end: 1.5 },
      ];
      const state = makeState([clip("a", 0, 10)]);
      const cut = apply(state, { kind: "cut", targets: asTargets(resolveCut(state, project(state, words), words, ["a@a"])) }, "cut");
      if (!cut.ok) throw new Error(cut.message);
      const after = project(cut.state, words);
      expect(after.filter((word) => word.state === "removed").map((word) => word.wordId)).toEqual(["a", "b"]);
      const removedId = after[0]!.itemId!;
      const restore = resolveRestoreKeys(cut.state, after, words, [`a@${removedId}`, `b@${removedId}`]);
      expect("targets" in restore).toBe(true);
      if (!("targets" in restore)) continue;
      const restored = apply(cut.state, { kind: "restore", targets: restore.targets }, "rs");
      if (!restored.ok) throw new Error(restored.message);
      expect(project(restored.state, words).every((word) => word.state === "kept")).toBe(true);
    }
  });

  it("cuts nested words together when the second is selected", () => {
    for (const text of [["one", "two"], ["สวัสดี", "ครับ"]]) {
      const words: SourceWord[] = [
        { id: "a", text: text[0]!, start: 0, end: 4 },
        { id: "b", text: text[1]!, start: 1, end: 1.5 },
      ];
      const state = makeState([clip("a", 0, 10)]);
      const cut = apply(state, { kind: "cut", targets: asTargets(resolveCut(state, project(state, words), words, ["b@a"])) }, "cut");
      if (!cut.ok) throw new Error(cut.message);
      expect(project(cut.state, words).filter((word) => word.state === "removed").map((word) => word.wordId)).toEqual(["a", "b"]);
    }
  });

  it("cuts equal-midpoint words together when the second is selected", () => {
    for (const text of [["one", "two"], ["สวัสดี", "ครับ"]]) {
      const words: SourceWord[] = [
        { id: "a", text: text[0]!, start: 1, end: 2 },
        { id: "b", text: text[1]!, start: 1, end: 2 },
      ];
      const state = makeState([clip("a", 0, 10)]);
      const cut = apply(state, { kind: "cut", targets: asTargets(resolveCut(state, project(state, words), words, ["b@a"])) }, "cut");
      if (!cut.ok) throw new Error(cut.message);
      expect(project(cut.state, words).filter((word) => word.state === "removed").map((word) => word.wordId)).toEqual(["a", "b"]);
    }
  });

  it("cuts and restores crossed words together", () => {
    const words: SourceWord[] = [
      { id: "a", text: "one", start: 1, end: 2 },
      { id: "b", text: "two", start: 1.2, end: 1.7 },
    ];
    const state = makeState([clip("a", 0.95, 12.5)]);
    const view = project(state, words);
    const target = asTargets(resolveCut(state, view, words, ["a@a"]))[0];
    expect(target).toEqual({ itemId: "a", inSeconds: 0.95, outSeconds: 2.05 });
    const cut = apply(state, { kind: "cut", targets: [target!] }, "cut");
    if (!cut.ok) throw new Error(cut.message);
    const removedId = cut.state.items.find((item) => item.kind === "removed")!.id;
    const after = project(cut.state, words);
    expect(after.filter((word) => word.state === "removed").map((word) => word.wordId)).toEqual(["a", "b"]);
    const restore = resolveRestoreKeys(cut.state, after, words, [`a@${removedId}`, `b@${removedId}`]);
    expect("targets" in restore).toBe(true);
    if (!("targets" in restore)) return;
    const restored = apply(cut.state, { kind: "restore", targets: restore.targets }, "rs");
    if (!restored.ok) throw new Error(restored.message);
    expect(project(restored.state, words).every((word) => word.state === "kept")).toBe(true);
  });

  it("cuts an inseparable group across a clip boundary (S2-21)", () => {
    for (const text of [["outer", "inner"], ["ข้างนอก", "ข้างใน"]]) {
      const words: SourceWord[] = [
        { id: "outer", text: text[0]!, start: 0, end: 4 },
        { id: "inner", text: text[1]!, start: 1, end: 1.5 },
      ];
      const state = makeState([clip("a", 0, 1.5), gapItem("g", 1), clip("b", 1.5, 10)]);
      const view = project(state, words);
      expect(view.find((word) => word.wordId === "inner")?.state).toBe("kept");
      const targets = asTargets(resolveCut(state, view, words, ["inner@a"]));
      expect(targets).toEqual([
        { itemId: "a", inSeconds: 0, outSeconds: 1.5 },
        { itemId: "b", inSeconds: 1.5, outSeconds: 4.05 },
      ]);
      const cut = apply(state, { kind: "cut", targets }, "cut");
      if (!cut.ok) throw new Error(cut.message);
      expect(project(cut.state, words).filter((word) => word.state === "removed").map((word) => word.wordId)).toEqual(["inner", "outer"]);
    }
  });

  it("restores an inseparable group across distinct removed markers (S2-21)", () => {
    for (const text of [["outer", "inner"], ["ข้างนอก", "ข้างใน"]]) {
      const words: SourceWord[] = [
        { id: "outer", text: text[0]!, start: 0, end: 4 },
        { id: "inner", text: text[1]!, start: 1, end: 1.5 },
      ];
      const state = makeState([removed("a", 0, 1.5), removed("b", 1.5, 4.05), clip("c", 4.05, 10)]);
      const view = project(state, words);
      const restore = resolveRestoreKeys(state, view, words, ["inner@a"]);
      expect("targets" in restore).toBe(true);
      if (!("targets" in restore)) continue;
      expect(restore.targets).toEqual([
        { itemId: "a", inSeconds: 0, outSeconds: 1.5 },
        { itemId: "b", inSeconds: 1.5, outSeconds: 4.05 },
      ]);
      const restored = apply(state, { kind: "restore", targets: restore.targets }, "rs");
      if (!restored.ok) throw new Error(restored.message);
      expect(project(restored.state, words).every((word) => word.state === "kept")).toBe(true);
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
