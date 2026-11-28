import { describe, expect, it } from "vitest";
import { apply, createSequence, sequenceDuration } from "./apply";
import type { ApplyResult, Clip, EditOperation, Gap, Point, SequenceItem, SequenceState, Target } from "./types";

const clip = (id: string, inSeconds: number, outSeconds: number): Clip => ({ kind: "clip", id, inSeconds, outSeconds });
const gap = (id: string, seconds: number): Gap => ({ kind: "gap", id, seconds });
const sequence = (items: SequenceItem[], paragraphBreaks: number[] = []): SequenceState => ({
  sequenceId: "s",
  sourceId: "src",
  sourceDurationSeconds: 10,
  items,
  paragraphBreaks,
});
const base = () => createSequence("s", "src", 10);
const cutOf = (targets: Target[]): EditOperation => ({ kind: "cut", targets });
const restoreOf = (inSeconds: number, outSeconds: number): EditOperation => ({ kind: "restore", ranges: [{ inSeconds, outSeconds }] });
const restoreRanges = (ranges: { inSeconds: number; outSeconds: number }[]): EditOperation => ({ kind: "restore", ranges });
const moveOf = (targets: Target[], to: Point): EditOperation => ({ kind: "move", targets, to });
const insertOf = (at: Point, seconds: number): EditOperation => ({ kind: "insertGap", at, seconds });

/** Returns the new state, or fails the test with the refusal message. */
function accepted(result: ApplyResult): SequenceState {
  if (!result.ok) throw new Error(`Refused: ${result.message}`);
  return result.state;
}

/** Freezes a value and everything in it, so any write throws. */
function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    for (const key of Object.keys(value)) deepFreeze((value as Record<string, unknown>)[key]);
    Object.freeze(value);
  }
  return value;
}

describe("createSequence and sequenceDuration", () => {
  it("creates one clip that covers the source", () => {
    expect(createSequence("s", "src", 10)).toEqual({
      sequenceId: "s",
      sourceId: "src",
      sourceDurationSeconds: 10,
      items: [clip("s:c0", 0, 10)],
      paragraphBreaks: [],
    });
  });

  it("adds the clip and gap seconds", () => {
    expect(sequenceDuration(sequence([clip("a", 0, 2.5), gap("g", 1.25)]))).toBe(3.75);
  });
});

describe("cut", () => {
  it("splits a clip and removes its middle", () => {
    const result = accepted(apply(base(), cutOf([{ itemId: "s:c0", inSeconds: 3, outSeconds: 7 }]), "op"));
    expect(result.items).toEqual([clip("s:c0", 0, 3), clip("op:1", 7, 10)]);
  });

  it("keeps the id of the first piece that remains when the start is cut", () => {
    const result = accepted(apply(base(), cutOf([{ itemId: "s:c0", inSeconds: 0, outSeconds: 3 }]), "op"));
    expect(result.items).toEqual([clip("s:c0", 3, 10)]);
  });

  it("removes a clip that loses all of its source", () => {
    const result = accepted(apply(base(), cutOf([{ itemId: "s:c0", inSeconds: 0, outSeconds: 10 }]), "op"));
    expect(result.items).toEqual([]);
  });

  it("removes a gap", () => {
    const state = sequence([clip("a", 0, 2), gap("g", 1)]);
    expect(accepted(apply(state, cutOf([{ itemId: "g" }]), "op")).items).toEqual([clip("a", 0, 2)]);
  });

  it("removes two parts of one clip and numbers the new pieces in order", () => {
    const targets = [
      { itemId: "s:c0", inSeconds: 5, outSeconds: 6 },
      { itemId: "s:c0", inSeconds: 1, outSeconds: 2 },
    ];
    const result = accepted(apply(base(), cutOf(targets), "op"));
    expect(result.items).toEqual([clip("s:c0", 0, 1), clip("op:1", 2, 5), clip("op:2", 6, 10)]);
  });

  it("removes parts of two clips and a gap in one step", () => {
    const state = sequence([clip("a", 0, 4), gap("g", 2), clip("b", 6, 10)]);
    const targets: Target[] = [{ itemId: "a", inSeconds: 1, outSeconds: 2 }, { itemId: "g" }, { itemId: "b", inSeconds: 8, outSeconds: 9 }];
    const result = accepted(apply(state, cutOf(targets), "op"));
    expect(result.items).toEqual([clip("a", 0, 1), clip("op:1", 2, 4), clip("b", 6, 8), clip("op:2", 9, 10)]);
  });

  it.each<[string, SequenceItem[], Target[]]>([
    ["an empty target list", [clip("s:c0", 0, 10)], []],
    ["an unknown item", [clip("s:c0", 0, 10)], [{ itemId: "x", inSeconds: 1, outSeconds: 2 }]],
    [
      "overlapping ranges on one clip",
      [clip("s:c0", 0, 10)],
      [
        { itemId: "s:c0", inSeconds: 1, outSeconds: 4 },
        { itemId: "s:c0", inSeconds: 3, outSeconds: 5 },
      ],
    ],
    ["the same gap twice", [gap("g", 1)], [{ itemId: "g" }, { itemId: "g" }]],
    ["a range outside the clip", [clip("s:c0", 0, 10)], [{ itemId: "s:c0", inSeconds: 5, outSeconds: 11 }]],
    ["an empty range", [clip("s:c0", 0, 10)], [{ itemId: "s:c0", inSeconds: 4, outSeconds: 4 }]],
    ["a time range on a gap", [gap("g", 1)], [{ itemId: "g", inSeconds: 0, outSeconds: 1 }]],
    ["no time range on a clip", [clip("s:c0", 0, 10)], [{ itemId: "s:c0" }]],
  ])("refuses a cut with %s", (_name, items, targets) => {
    expect(apply(sequence(items), cutOf(targets), "op")).toMatchObject({ ok: false, code: "invalid-operation" });
  });
});

describe("restore", () => {
  it("restores a cut range and merges it into both neighbours", () => {
    const cutState = accepted(apply(base(), cutOf([{ itemId: "s:c0", inSeconds: 3, outSeconds: 7 }]), "op"));
    expect(accepted(apply(cutState, restoreOf(3, 7), "rs")).items).toEqual([clip("s:c0", 0, 10)]);
  });

  it("inserts a new clip after the clip that ends before the range", () => {
    const state = sequence([clip("a", 0, 2), clip("b", 5, 10)]);
    expect(accepted(apply(state, restoreOf(3, 4), "rs")).items).toEqual([clip("a", 0, 2), clip("rs:1", 3, 4), clip("b", 5, 10)]);
  });

  it("inserts a new clip at the start when no clip ends before the range", () => {
    const state = sequence([clip("a", 5, 10)]);
    expect(accepted(apply(state, restoreOf(0, 2), "rs")).items).toEqual([clip("rs:1", 0, 2), clip("a", 5, 10)]);
  });

  it.each<[string, number, number, SequenceItem[]]>([
    ["an empty range", 4, 4, [clip("s:c0", 0, 10)]],
    ["a reversed range", 5, 3, [clip("s:c0", 0, 10)]],
    ["a range before the source", -1, 5, [clip("s:c0", 0, 5)]],
    ["a range after the source", 5, 11, [clip("s:c0", 0, 5)]],
    ["a range that the sequence already holds", 2, 4, [clip("s:c0", 0, 10)]],
  ])("refuses a restore of %s", (_name, inSeconds, outSeconds, items) => {
    expect(apply(sequence(items), restoreOf(inSeconds, outSeconds), "rs")).toMatchObject({
      ok: false,
      code: "invalid-operation",
    });
  });
});

describe("restore placement", () => {
  const wide = (items: SequenceItem[]): SequenceState => ({ ...sequence(items), sourceDurationSeconds: 20 });

  it("restores the original order when a gap precedes a cut at the clip start", () => {
    const before = sequence([gap("g", 1), clip("s:c0", 0, 10)]);
    const cutState = accepted(apply(before, cutOf([{ itemId: "s:c0", inSeconds: 0, outSeconds: 3 }]), "cut"));
    expect(accepted(apply(cutState, restoreOf(0, 3), "rs")).items).toEqual([gap("g", 1), clip("s:c0", 0, 10)]);
  });

  it("restores the original order when a gap follows the clip before a cut at the clip start", () => {
    const before = sequence([clip("p", 0, 5), gap("g", 1), clip("c", 5, 10)]);
    const cutState = accepted(apply(before, cutOf([{ itemId: "c", inSeconds: 5, outSeconds: 7 }]), "cut"));
    expect(accepted(apply(cutState, restoreOf(5, 7), "rs")).items).toEqual([clip("p", 0, 5), gap("g", 1), clip("c", 5, 10)]);
  });

  it("documents the limit: a part goes before the next clip when a gap lies between", () => {
    const before = wide([clip("c", 0, 10), gap("g", 1), clip("d", 10, 20)]);
    const cutState = accepted(apply(before, cutOf([{ itemId: "c", inSeconds: 7, outSeconds: 10 }]), "cut"));
    expect(cutState.items).toEqual([clip("c", 0, 7), gap("g", 1), clip("d", 10, 20)]);
    expect(accepted(apply(cutState, restoreOf(7, 10), "rs")).items).toEqual([clip("c", 0, 7), gap("g", 1), clip("d", 7, 20)]);
  });
});

describe("move", () => {
  it("moves a whole clip to the end and keeps its id", () => {
    const state = sequence([clip("a", 0, 2), gap("g", 1), clip("b", 5, 10)]);
    const result = accepted(apply(state, moveOf([{ itemId: "a", inSeconds: 0, outSeconds: 2 }], null), "mv"));
    expect(result.items).toEqual([gap("g", 1), clip("b", 5, 10), clip("a", 0, 2)]);
  });

  it("moves a gap before a clip", () => {
    const state = sequence([clip("a", 0, 2), gap("g", 1), clip("b", 5, 10)]);
    const result = accepted(apply(state, moveOf([{ itemId: "g" }], { itemId: "a" }), "mv"));
    expect(result.items).toEqual([gap("g", 1), clip("a", 0, 2), clip("b", 5, 10)]);
  });

  it("splits its own clip at both edges of a middle selection", () => {
    const result = accepted(apply(base(), moveOf([{ itemId: "s:c0", inSeconds: 3, outSeconds: 5 }], null), "mv"));
    expect(result.items).toEqual([clip("s:c0", 0, 3), clip("mv:1", 5, 10), clip("mv:2", 3, 5)]);
  });

  it("splits the clip that the point names before the move", () => {
    const state = sequence([clip("a", 0, 10), gap("g", 3)]);
    const result = accepted(apply(state, moveOf([{ itemId: "g" }], { itemId: "a", atSeconds: 4 }), "mv"));
    expect(result.items).toEqual([clip("a", 0, 4), gap("g", 3), clip("mv:1", 4, 10)]);
  });

  it("splits a partial target and the clip that the point names, in one move", () => {
    const result = accepted(apply(base(), moveOf([{ itemId: "s:c0", inSeconds: 6, outSeconds: 8 }], { itemId: "s:c0", atSeconds: 2 }), "mv"));
    expect(result.items).toEqual([clip("s:c0", 0, 2), clip("mv:1", 6, 8), clip("mv:2", 2, 6), clip("mv:3", 8, 10)]);
  });

  it.each<[string, SequenceItem[], Target[], Point]>([
    ["an empty target list", [clip("a", 0, 2)], [], null],
    ["an unknown target", [clip("a", 0, 2)], [{ itemId: "x" }], null],
    [
      "targets that are not next to each other",
      [clip("a", 0, 1), gap("g", 1), clip("b", 2, 3)],
      [
        { itemId: "a", inSeconds: 0, outSeconds: 1 },
        { itemId: "b", inSeconds: 2, outSeconds: 3 },
      ],
      null,
    ],
    [
      "an inner target that is partial",
      [clip("a", 0, 1), clip("b", 1, 2), clip("c", 2, 3)],
      [
        { itemId: "a", inSeconds: 0, outSeconds: 1 },
        { itemId: "b", inSeconds: 1, outSeconds: 1.5 },
        { itemId: "c", inSeconds: 2, outSeconds: 3 },
      ],
      null,
    ],
    ["a point at a selected item", [clip("a", 0, 1), gap("g", 1)], [{ itemId: "a", inSeconds: 0, outSeconds: 1 }], { itemId: "a" }],
    ["a point time inside the selected range", [clip("s:c0", 0, 10)], [{ itemId: "s:c0", inSeconds: 3, outSeconds: 5 }], { itemId: "s:c0", atSeconds: 4 }],
    ["a point that does not exist", [gap("g", 1)], [{ itemId: "g" }], { itemId: "nope" }],
    ["a point time on a gap", [clip("a", 0, 2), gap("g", 1)], [{ itemId: "a", inSeconds: 0, outSeconds: 1 }], { itemId: "g", atSeconds: 0.5 }],
    ["a point time at a clip edge", [clip("a", 0, 10), gap("g", 1)], [{ itemId: "g" }], { itemId: "a", atSeconds: 0 }],
    ["a target range outside its clip", [clip("s:c0", 0, 10)], [{ itemId: "s:c0", inSeconds: 5, outSeconds: 12 }], null],
    ["the same item twice", [clip("a", 0, 4)], [{ itemId: "a", inSeconds: 0, outSeconds: 1 }, { itemId: "a", inSeconds: 2, outSeconds: 3 }], null],
  ])("refuses a move with %s", (_name, items, targets, to) => {
    expect(apply(sequence(items), moveOf(targets, to), "mv")).toMatchObject({ ok: false, code: "invalid-operation" });
  });
});

describe("insertGap", () => {
  it("appends a gap at the end", () => {
    expect(accepted(apply(base(), insertOf(null, 2), "ig")).items).toEqual([clip("s:c0", 0, 10), gap("ig:1", 2)]);
  });

  it("inserts a gap before an item", () => {
    const state = sequence([clip("a", 0, 2), clip("b", 5, 10)]);
    expect(accepted(apply(state, insertOf({ itemId: "b" }, 1), "ig")).items).toEqual([clip("a", 0, 2), gap("ig:1", 1), clip("b", 5, 10)]);
  });

  it("splits a clip at the point and puts the gap between the parts", () => {
    expect(accepted(apply(base(), insertOf({ itemId: "s:c0", atSeconds: 4 }, 2), "ig")).items).toEqual([
      clip("s:c0", 0, 4),
      gap("ig:1", 2),
      clip("ig:2", 4, 10),
    ]);
  });

  it("accepts the longest gap, 60 seconds", () => {
    expect(accepted(apply(base(), insertOf(null, 60), "ig")).items).toEqual([clip("s:c0", 0, 10), gap("ig:1", 60)]);
  });

  it.each<[string, SequenceItem[], Point, number]>([
    ["a zero gap", [clip("s:c0", 0, 10)], null, 0],
    ["a gap longer than 60 seconds", [clip("s:c0", 0, 10)], null, 61],
    ["a point on an unknown item", [clip("s:c0", 0, 10)], { itemId: "nope" }, 1],
    ["a point time on a gap", [gap("g", 1)], { itemId: "g", atSeconds: 0.5 }, 1],
    ["a point time at a clip edge", [clip("s:c0", 0, 10)], { itemId: "s:c0", atSeconds: 10 }, 1],
  ])("refuses an insert with %s", (_name, items, at, seconds) => {
    expect(apply(sequence(items), insertOf(at, seconds), "ig")).toMatchObject({ ok: false, code: "invalid-operation" });
  });
});

describe("setParagraphBreak", () => {
  it("adds a break in sorted order and keeps the items", () => {
    const state = sequence([clip("s:c0", 0, 10)], [2]);
    const result = accepted(apply(state, { kind: "setParagraphBreak", atSeconds: 1, on: true }, "p"));
    expect(result).toEqual({ ...state, paragraphBreaks: [1, 2] });
  });

  it("removes a break and keeps the items", () => {
    const state = sequence([clip("s:c0", 0, 10)], [1, 2]);
    const result = accepted(apply(state, { kind: "setParagraphBreak", atSeconds: 1, on: false }, "p"));
    expect(result).toEqual({ ...state, paragraphBreaks: [2] });
  });

  it.each<[string, number, boolean, number[]]>([
    ["a time before the source", -0.1, true, []],
    ["a time after the source", 10.1, true, []],
    ["a break that is already on", 2, true, [2]],
    ["a break that is not on", 3, false, [2]],
  ])("refuses a paragraph change with %s", (_name, atSeconds, on, paragraphBreaks) => {
    expect(apply(sequence([clip("s:c0", 0, 10)], paragraphBreaks), { kind: "setParagraphBreak", atSeconds, on }, "p")).toMatchObject({
      ok: false,
      code: "invalid-operation",
    });
  });
});

describe("item identity", () => {
  it("numbers the new pieces of two splits in one cut in sequence order", () => {
    const state = sequence([clip("a", 0, 4), clip("b", 5, 9)]);
    const targets: Target[] = [{ itemId: "a", inSeconds: 1, outSeconds: 2 }, { itemId: "b", inSeconds: 6, outSeconds: 7 }];
    expect(accepted(apply(state, cutOf(targets), "op")).items).toEqual([
      clip("a", 0, 1),
      clip("op:1", 2, 4),
      clip("b", 5, 6),
      clip("op:2", 7, 9),
    ]);
  });

  it("keeps the earlier id when a restore merges two clips", () => {
    const state = sequence([clip("a", 0, 3), clip("b", 4, 10)]);
    expect(accepted(apply(state, restoreOf(3, 4), "rs")).items).toEqual([clip("a", 0, 10)]);
  });

  it("keeps the id of the next clip when a restored part merges into it", () => {
    const state = sequence([clip("a", 5, 10)]);
    expect(accepted(apply(state, restoreOf(3, 5), "rs")).items).toEqual([clip("a", 3, 10)]);
  });

  it("keeps the id of the previous clip when a restored part merges into it", () => {
    const state = sequence([clip("a", 0, 3), gap("g", 1), clip("b", 8, 10)]);
    expect(accepted(apply(state, restoreOf(3, 5), "rs")).items).toEqual([clip("a", 0, 5), gap("g", 1), clip("b", 8, 10)]);
  });

  it("gives the same output when the same operation runs twice from one state", () => {
    const state = sequence([clip("a", 0, 4), gap("g", 1), clip("b", 5, 10)]);
    const op = moveOf([{ itemId: "b", inSeconds: 6, outSeconds: 8 }], { itemId: "a", atSeconds: 2 });
    const first = apply(state, op, "mv");
    const second = apply(state, op, "mv");
    expect(second).toEqual(first);
    expect(JSON.stringify(second)).toBe(JSON.stringify(first));
  });
});

describe("input", () => {
  it("never changes a frozen input state", () => {
    const state = deepFreeze(sequence([clip("a", 0, 4), gap("g", 1), clip("b", 5, 10)], [2]));
    const snapshot = JSON.stringify(state);
    const operations: EditOperation[] = [
      cutOf([{ itemId: "a", inSeconds: 1, outSeconds: 2 }]),
      restoreOf(4, 5),
      moveOf([{ itemId: "g" }], { itemId: "b" }),
      insertOf({ itemId: "a", atSeconds: 2 }, 1),
      { kind: "setParagraphBreak", atSeconds: 3, on: true },
    ];
    for (const op of operations) {
      const result = apply(state, op, "op");
      expect(result.ok).toBe(true);
      if (result.ok) expect(result.state.items).not.toBe(state.items);
    }
    expect(JSON.stringify(state)).toBe(snapshot);
  });
});

describe("round trip", () => {
  it("restores a cut from the middle of a clip with the same ids", () => {
    const before = base();
    const cutState = accepted(apply(before, cutOf([{ itemId: "s:c0", inSeconds: 3.2, outSeconds: 3.9 }]), "cut"));
    expect(accepted(apply(cutState, restoreOf(3.2, 3.9), "rs"))).toEqual(before);
  });

  it("restores a cut after another item moves, and keeps that move", () => {
    const before = sequence([clip("s:c0", 0, 10), gap("g", 1)]);
    const cutState = accepted(apply(before, cutOf([{ itemId: "s:c0", inSeconds: 3.2, outSeconds: 3.9 }]), "cut"));
    const moved = accepted(apply(cutState, moveOf([{ itemId: "g" }], { itemId: "s:c0" }), "mv"));
    expect(accepted(apply(moved, restoreOf(3.2, 3.9), "rs")).items).toEqual([gap("g", 1), clip("s:c0", 0, 10)]);
  });
});

describe("review S2 findings", () => {
  // S2-04: a duplicate source occurrence must not hide a valid bridge.
  it("bridges through a later clip pair when an earlier pair does not bridge", () => {
    const state = sequence([clip("a", 0, 1), clip("b", 8, 9), clip("c", 0, 1), clip("d", 2, 3)]);
    expect(accepted(apply(state, restoreOf(1, 2), "rs")).items).toEqual([clip("a", 0, 1), clip("b", 8, 9), clip("c", 0, 3)]);
  });

  // S2-05: one microsecond is a valid clip, and distinct microseconds never compare equal.
  it("restores a one-microsecond cut to the same state", () => {
    const before = createSequence("s", "src", 10);
    const cutState = accepted(apply(before, cutOf([{ itemId: "s:c0", inSeconds: 1, outSeconds: 1.000001 }]), "op"));
    expect(accepted(apply(cutState, restoreOf(1, 1.000001), "rs"))).toEqual(before);
  });

  it("accepts two targets that touch at one microsecond", () => {
    const targets: Target[] = [
      { itemId: "s:c0", inSeconds: 1, outSeconds: 1.000001 },
      { itemId: "s:c0", inSeconds: 1.000001, outSeconds: 1.000002 },
    ];
    expect(apply(base(), cutOf(targets), "op").ok).toBe(true);
  });

  it("refuses two targets that overlap by one microsecond", () => {
    const targets: Target[] = [
      { itemId: "s:c0", inSeconds: 0, outSeconds: 0.000002 },
      { itemId: "s:c0", inSeconds: 0.000001, outSeconds: 0.000003 },
    ];
    expect(apply(base(), cutOf(targets), "op")).toMatchObject({ ok: false, code: "invalid-operation" });
  });

  it.each<[string, EditOperation]>([
    ["a cut with a NaN time", cutOf([{ itemId: "s:c0", inSeconds: NaN, outSeconds: 2 }])],
    ["a restore with a NaN time", restoreOf(NaN, 2)],
    ["a paragraph break with a NaN time", { kind: "setParagraphBreak", atSeconds: NaN, on: true }],
    ["an insert with a NaN point time", insertOf({ itemId: "s:c0", atSeconds: NaN }, 1)],
  ])("refuses %s", (_name, op) => {
    expect(apply(base(), op, "op")).toMatchObject({ ok: false, code: "invalid-operation" });
  });

  // S2-06: move ranges, not item ids, decide contiguity and the point.
  it("moves a middle range to the start of its own clip", () => {
    const moved = accepted(apply(base(), moveOf([{ itemId: "s:c0", inSeconds: 3, outSeconds: 5 }], { itemId: "s:c0" }), "mv"));
    expect(moved.items).toEqual([clip("mv:1", 3, 5), clip("s:c0", 0, 3), clip("mv:2", 5, 10)]);
  });

  it("moves two touching targets of one clip together", () => {
    const targets: Target[] = [
      { itemId: "s:c0", inSeconds: 3, outSeconds: 4 },
      { itemId: "s:c0", inSeconds: 4, outSeconds: 5 },
    ];
    const moved = accepted(apply(base(), moveOf(targets, null), "mv"));
    expect(moved.items.map(item => (item.kind === "clip" ? [item.inSeconds, item.outSeconds] : []))).toEqual([
      [0, 3],
      [5, 10],
      [3, 5],
    ]);
  });

  it("refuses a point before the clip when the selection starts that clip", () => {
    expect(apply(base(), moveOf([{ itemId: "s:c0", inSeconds: 0, outSeconds: 3 }], { itemId: "s:c0" }), "mv")).toMatchObject({
      ok: false,
      code: "invalid-operation",
    });
  });

  it("refuses two targets on one clip that a gap separates", () => {
    const targets: Target[] = [
      { itemId: "s:c0", inSeconds: 1, outSeconds: 2 },
      { itemId: "s:c0", inSeconds: 3, outSeconds: 4 },
    ];
    expect(apply(base(), moveOf(targets, null), "mv")).toMatchObject({ ok: false, code: "invalid-operation" });
  });
});

describe("restore with several ranges", () => {
  it("places each range in order and numbers the new clips once, from left to right", () => {
    const state = sequence([clip("a", 0, 1), clip("b", 5, 6)]);
    expect(accepted(apply(state, restoreRanges([{ inSeconds: 2, outSeconds: 3 }, { inSeconds: 7, outSeconds: 8 }]), "rs")).items).toEqual([
      clip("a", 0, 1),
      clip("rs:1", 2, 3),
      clip("b", 5, 6),
      clip("rs:2", 7, 8),
    ]);
  });

  it("joins touching ranges into one clip that keeps the earlier id", () => {
    const state = sequence([clip("a", 0, 1), clip("b", 3, 4)]);
    expect(accepted(apply(state, restoreRanges([{ inSeconds: 1, outSeconds: 2 }, { inSeconds: 2, outSeconds: 3 }]), "rs")).items).toEqual([
      clip("a", 0, 4),
    ]);
  });

  it("adds the new range and skips the range that is already held", () => {
    const state = sequence([clip("a", 0, 5)]);
    expect(accepted(apply(state, restoreRanges([{ inSeconds: 1, outSeconds: 2 }, { inSeconds: 6, outSeconds: 7 }]), "rs")).items).toEqual([
      clip("a", 0, 5),
      clip("rs:1", 6, 7),
    ]);
  });

  it.each<[string, { inSeconds: number; outSeconds: number }[]]>([
    ["an empty range list", []],
    [
      "overlapping ranges",
      [
        { inSeconds: 1, outSeconds: 3 },
        { inSeconds: 2, outSeconds: 4 },
      ],
    ],
    ["an empty range", [{ inSeconds: 4, outSeconds: 4 }]],
    ["a range before the source", [{ inSeconds: -1, outSeconds: 2 }]],
    ["a range after the source", [{ inSeconds: 5, outSeconds: 11 }]],
    ["ranges that the sequence already holds", [{ inSeconds: 2, outSeconds: 3 }, { inSeconds: 5, outSeconds: 6 }]],
  ])("refuses a restore of %s", (_name, ranges) => {
    expect(apply(base(), restoreRanges(ranges), "rs")).toMatchObject({ ok: false, code: "invalid-operation" });
  });
});
