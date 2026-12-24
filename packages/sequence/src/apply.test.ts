import { describe, expect, it } from "vitest";
import { apply, createSequence, sequenceDuration } from "./apply";
import { project } from "./project";
import { resolveRestoreKeys } from "./select";
import type { ApplyResult, Clip, EditOperation, Gap, Point, Removed, SequenceItem, SequenceState, Target } from "./types";

const clip = (id: string, inSeconds: number, outSeconds: number): Clip => ({ kind: "clip", id, inSeconds, outSeconds });
const removed = (id: string, inSeconds: number, outSeconds: number): Removed => ({ kind: "removed", id, inSeconds, outSeconds });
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
const restoreOf = (targets: Target[]): EditOperation => ({ kind: "restore", targets });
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

  it("adds the clip and gap seconds and skips the removed seconds", () => {
    expect(sequenceDuration(sequence([clip("a", 0, 2.5), removed("r", 2.5, 4), gap("g", 1.25)]))).toBe(3.75);
  });

  it("counts a generated item by its played range", () => {
    expect(
      sequenceDuration(
        sequence([
          clip("a", 0, 2),
          {
            kind: "generated",
            id: "g",
            assetId: "sha",
            assetDurationSeconds: 5,
            inSeconds: 1,
            outSeconds: 3,
            punchInId: "p1",
            words: [],
            text: "fixed",
            cover: "auto",
            coverSourceSeconds: 0,
          },
          gap("g1", 1.25),
        ]),
      ),
    ).toBe(5.25);
  });
});

describe("cut", () => {
  it("turns the middle of a clip into a removed range in place", () => {
    const result = accepted(apply(base(), cutOf([{ itemId: "s:c0", inSeconds: 3, outSeconds: 7 }]), "op"));
    expect(result.items).toEqual([clip("s:c0", 0, 3), removed("op:1", 3, 7), clip("op:2", 7, 10)]);
  });

  it("keeps the id on the left fragment when the start is cut", () => {
    const result = accepted(apply(base(), cutOf([{ itemId: "s:c0", inSeconds: 0, outSeconds: 3 }]), "op"));
    expect(result.items).toEqual([removed("s:c0", 0, 3), clip("op:1", 3, 10)]);
  });

  it("keeps the id on the left fragment when the end is cut", () => {
    const result = accepted(apply(base(), cutOf([{ itemId: "s:c0", inSeconds: 7, outSeconds: 10 }]), "op"));
    expect(result.items).toEqual([clip("s:c0", 0, 7), removed("op:1", 7, 10)]);
  });

  it("turns a wholly cut clip into one removed range that keeps the id", () => {
    const result = accepted(apply(base(), cutOf([{ itemId: "s:c0", inSeconds: 0, outSeconds: 10 }]), "op"));
    expect(result.items).toEqual([removed("s:c0", 0, 10)]);
  });

  it("removes a gap", () => {
    const state = sequence([clip("a", 0, 2), gap("g", 1)]);
    expect(accepted(apply(state, cutOf([{ itemId: "g" }]), "op")).items).toEqual([clip("a", 0, 2)]);
  });

  it("cuts two parts of one clip and numbers the new pieces in order", () => {
    const targets = [
      { itemId: "s:c0", inSeconds: 5, outSeconds: 6 },
      { itemId: "s:c0", inSeconds: 1, outSeconds: 2 },
    ];
    const result = accepted(apply(base(), cutOf(targets), "op"));
    expect(result.items).toEqual([
      clip("s:c0", 0, 1),
      removed("op:1", 1, 2),
      clip("op:2", 2, 5),
      removed("op:3", 5, 6),
      clip("op:4", 6, 10),
    ]);
  });

  it("cuts parts of two clips and a gap in one step", () => {
    const state = sequence([clip("a", 0, 4), gap("g", 2), clip("b", 6, 10)]);
    const targets: Target[] = [{ itemId: "a", inSeconds: 1, outSeconds: 2 }, { itemId: "g" }, { itemId: "b", inSeconds: 8, outSeconds: 9 }];
    const result = accepted(apply(state, cutOf(targets), "op"));
    expect(result.items).toEqual([
      clip("a", 0, 1),
      removed("op:1", 1, 2),
      clip("op:2", 2, 4),
      clip("b", 6, 8),
      removed("op:3", 8, 9),
      clip("op:4", 9, 10),
    ]);
  });

  it("keeps touching removed ranges separate (S2-02)", () => {
    const state = sequence([clip("a", 0, 4), removed("r", 4, 6), clip("b", 6, 10)]);
    const result = accepted(apply(state, cutOf([{ itemId: "a", inSeconds: 2, outSeconds: 4 }]), "op"));
    expect(result.items).toEqual([clip("a", 0, 2), removed("op:1", 2, 4), removed("r", 4, 6), clip("b", 6, 10)]);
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
    ["a part of a removed range", [removed("r", 1, 5)], [{ itemId: "r", inSeconds: 2, outSeconds: 3 }]],
    ["a whole removed range", [removed("r", 1, 5)], [{ itemId: "r" }]],
  ])("refuses a cut with %s", (_name, items, targets) => {
    expect(apply(sequence(items), cutOf(targets), "op")).toMatchObject({ ok: false, code: "invalid-operation" });
  });
});

describe("restore", () => {
  const marked = () => sequence([clip("a", 0, 3), removed("r", 3, 7), clip("b", 7, 10)]);

  it("turns a whole removed range back into a clip between its neighbours", () => {
    expect(accepted(apply(marked(), restoreOf([{ itemId: "r" }]), "rs")).items).toEqual([clip("a", 0, 10)]);
  });

  it("turns part of a removed range into a clip in place", () => {
    expect(accepted(apply(marked(), restoreOf([{ itemId: "r", inSeconds: 4, outSeconds: 6 }]), "rs")).items).toEqual([
      clip("a", 0, 3),
      removed("r", 3, 4),
      clip("rs:1", 4, 6),
      removed("rs:2", 6, 7),
      clip("b", 7, 10),
    ]);
  });

  it("merges a restored part that touches its clip neighbour", () => {
    expect(accepted(apply(marked(), restoreOf([{ itemId: "r", inSeconds: 3, outSeconds: 5 }]), "rs")).items).toEqual([
      clip("a", 0, 5),
      removed("rs:1", 5, 7),
      clip("b", 7, 10),
    ]);
  });

  it("restores a removed range at the start and keeps the order", () => {
    const state = sequence([removed("r", 0, 3), clip("b", 3, 10)]);
    expect(accepted(apply(state, restoreOf([{ itemId: "r" }]), "rs")).items).toEqual([clip("r", 0, 10)]);
  });

  it("restores several removed ranges in one step and merges what touches", () => {
    const state = sequence([removed("r1", 0, 2), clip("a", 2, 4), removed("r2", 4, 6)]);
    expect(accepted(apply(state, restoreOf([{ itemId: "r1" }, { itemId: "r2", inSeconds: 4, outSeconds: 5 }]), "rs")).items).toEqual([
      clip("r1", 0, 5),
      removed("rs:1", 5, 6),
    ]);
  });

  it("undoes a cut exactly, with the same items and ids", () => {
    const before = base();
    const cutState = accepted(apply(before, cutOf([{ itemId: "s:c0", inSeconds: 3.2, outSeconds: 3.9 }]), "cut"));
    const removedId = cutState.items[1]!.id;
    expect(accepted(apply(cutState, restoreOf([{ itemId: removedId }]), "rs"))).toEqual(before);
  });

  it("restores the original order when a gap precedes the cut (S2-17)", () => {
    const before = sequence([gap("g", 1), clip("s:c0", 0, 10)]);
    const cutState = accepted(apply(before, cutOf([{ itemId: "s:c0", inSeconds: 0, outSeconds: 3 }]), "cut"));
    expect(cutState.items).toEqual([gap("g", 1), removed("s:c0", 0, 3), clip("cut:1", 3, 10)]);
    const removedId = cutState.items[1]!.id;
    expect(accepted(apply(cutState, restoreOf([{ itemId: removedId }]), "rs"))).toEqual(before);
  });

  it("restores the original order of [2,3],[0,2] after a cut and a restore (S2-17)", () => {
    const before = sequence([clip("a", 2, 3), clip("b", 0, 2)]);
    const cutState = accepted(apply(before, cutOf([{ itemId: "a", inSeconds: 2, outSeconds: 3 }]), "cut"));
    expect(cutState.items).toEqual([removed("a", 2, 3), clip("b", 0, 2)]);
    expect(accepted(apply(cutState, restoreOf([{ itemId: "a" }]), "rs"))).toEqual(before);
  });

  it("restores only the cut occurrence of a repeated range (S2-18)", () => {
    const before = sequence([clip("a", 5, 6), removed("r", 5, 6), clip("b", 5, 6)]);
    const cutState = accepted(apply(before, cutOf([{ itemId: "a", inSeconds: 5, outSeconds: 6 }]), "cut"));
    expect(cutState.items).toEqual([removed("a", 5, 6), removed("r", 5, 6), clip("b", 5, 6)]);
    const restored = accepted(apply(cutState, restoreOf([{ itemId: "a" }]), "rs"));
    expect(restored.items).toEqual([clip("a", 5, 6), removed("r", 5, 6), clip("b", 5, 6)]);
    expect(restored).toEqual(before);
  });

  it.each<[string, SequenceItem[], Target[]]>([
    ["an empty target list", [removed("r", 0, 5)], []],
    ["an unknown item", [removed("r", 0, 5)], [{ itemId: "x" }]],
    [
      "overlapping targets on one removed range",
      [removed("r", 0, 5)],
      [
        { itemId: "r", inSeconds: 1, outSeconds: 3 },
        { itemId: "r", inSeconds: 2, outSeconds: 4 },
      ],
    ],
    ["a range outside the removed range", [removed("r", 0, 5)], [{ itemId: "r", inSeconds: 4, outSeconds: 6 }]],
    ["an empty range", [removed("r", 0, 5)], [{ itemId: "r", inSeconds: 2, outSeconds: 2 }]],
    ["a part of a clip", [clip("a", 0, 5)], [{ itemId: "a", inSeconds: 1, outSeconds: 2 }]],
    ["a whole clip", [clip("a", 0, 5)], [{ itemId: "a" }]],
    ["a whole gap", [gap("g", 1)], [{ itemId: "g" }]],
  ])("refuses a restore of %s", (_name, items, targets) => {
    expect(apply(sequence(items), restoreOf(targets), "rs")).toMatchObject({
      ok: false,
      code: "invalid-operation",
    });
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

  it("moves a whole removed range and keeps its id", () => {
    const state = sequence([clip("a", 0, 2), removed("r", 2, 5), clip("b", 5, 10)]);
    const result = accepted(apply(state, moveOf([{ itemId: "r" }], null), "mv"));
    expect(result.items).toEqual([clip("a", 0, 2), clip("b", 5, 10), removed("r", 2, 5)]);
  });

  it("moves part of a removed range to the end", () => {
    const state = sequence([clip("a", 0, 2), removed("r", 2, 5), clip("b", 5, 10)]);
    const result = accepted(apply(state, moveOf([{ itemId: "r", inSeconds: 2, outSeconds: 3 }], null), "mv"));
    expect(result.items).toEqual([clip("a", 0, 2), removed("mv:1", 3, 5), clip("b", 5, 10), removed("r", 2, 3)]);
  });

  it("moves a clip before a removed range", () => {
    const state = sequence([removed("r", 2, 5), clip("a", 0, 2)]);
    const result = accepted(apply(state, moveOf([{ itemId: "a", inSeconds: 0, outSeconds: 2 }], { itemId: "r" }), "mv"));
    expect(result.items).toEqual([clip("a", 0, 2), removed("r", 2, 5)]);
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
    ["a point time on a removed range", [clip("a", 0, 2), removed("r", 2, 5)], [{ itemId: "a", inSeconds: 0, outSeconds: 1 }], { itemId: "r", atSeconds: 3 }],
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

  it("inserts a gap before a removed range", () => {
    const state = sequence([clip("a", 0, 2), removed("r", 2, 5)]);
    expect(accepted(apply(state, insertOf({ itemId: "r" }, 1), "ig")).items).toEqual([clip("a", 0, 2), gap("ig:1", 1), removed("r", 2, 5)]);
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
  it("numbers the new pieces of two cuts in one cut in sequence order", () => {
    const state = sequence([clip("a", 0, 4), clip("b", 5, 9)]);
    const targets: Target[] = [{ itemId: "a", inSeconds: 1, outSeconds: 2 }, { itemId: "b", inSeconds: 6, outSeconds: 7 }];
    expect(accepted(apply(state, cutOf(targets), "op")).items).toEqual([
      clip("a", 0, 1),
      removed("op:1", 1, 2),
      clip("op:2", 2, 4),
      clip("b", 5, 6),
      removed("op:3", 6, 7),
      clip("op:4", 7, 9),
    ]);
  });

  it("keeps the earlier id when a restore merges two clips", () => {
    const state = sequence([clip("a", 0, 3), removed("r", 3, 4), clip("b", 4, 10)]);
    expect(accepted(apply(state, restoreOf([{ itemId: "r" }]), "rs")).items).toEqual([clip("a", 0, 10)]);
  });

  it("keeps each cut's exact range when a cut fills the gap between two removed ranges (S2-02)", () => {
    const state = sequence([removed("r1", 0, 3), clip("a", 3, 4), removed("r2", 4, 10)]);
    const cutState = accepted(apply(state, cutOf([{ itemId: "a", inSeconds: 3, outSeconds: 4 }]), "cut"));
    expect(cutState.items).toEqual([removed("r1", 0, 3), removed("a", 3, 4), removed("r2", 4, 10)]);
  });

  it("brings back exactly the second cut and keeps the first marker (S2-02)", () => {
    const words = [
      { id: "a", text: "one", start: 1.0, end: 1.1 },
      { id: "b", text: "two", start: 1.1, end: 1.55 },
    ];
    const first = accepted(apply(base(), cutOf([{ itemId: "s:c0", inSeconds: 1.0, outSeconds: 1.1 }]), "c1"));
    expect(first.items).toEqual([
      clip("s:c0", 0, 1.0),
      removed("c1:1", 1.0, 1.1),
      clip("c1:2", 1.1, 10),
    ]);
    const second = accepted(apply(first, cutOf([{ itemId: "c1:2", inSeconds: 1.1, outSeconds: 1.55 }]), "c2"));
    expect(second.items).toEqual([
      clip("s:c0", 0, 1.0),
      removed("c1:1", 1.0, 1.1),
      removed("c1:2", 1.1, 1.55),
      clip("c2:1", 1.55, 10),
    ]);
    const view = project(second, words);
    const key = view.find((entry) => entry.wordId === "b" && entry.state === "removed")!.key;
    const restore = resolveRestoreKeys(second, view, words, [key]);
    expect("targets" in restore).toBe(true);
    if (!("targets" in restore)) return;
    expect(restore.targets).toEqual([{ itemId: "c1:2", inSeconds: 1.1, outSeconds: 1.55 }]);
    const restored = accepted(apply(second, { kind: "restore", targets: restore.targets }, "rs"));
    expect(restored.items).toEqual([
      clip("s:c0", 0, 1.0),
      removed("c1:1", 1.0, 1.1),
      clip("c1:2", 1.1, 10),
    ]);
    expect(project(restored, words).find((entry) => entry.wordId === "a")?.state).toBe("removed");
    expect(project(restored, words).find((entry) => entry.wordId === "b")?.state).toBe("kept");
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
    const state = deepFreeze(sequence([clip("a", 0, 4), removed("r", 4, 6), gap("g", 1), clip("b", 6, 10)], [2]));
    const snapshot = JSON.stringify(state);
    const operations: EditOperation[] = [
      cutOf([{ itemId: "a", inSeconds: 1, outSeconds: 2 }]),
      restoreOf([{ itemId: "r" }]),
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
    const removedId = cutState.items[1]!.id;
    expect(accepted(apply(cutState, restoreOf([{ itemId: removedId }]), "rs"))).toEqual(before);
  });

  it("restores a cut after another item moves, and keeps that move", () => {
    const before = sequence([clip("s:c0", 0, 10), gap("g", 1)]);
    const cutState = accepted(apply(before, cutOf([{ itemId: "s:c0", inSeconds: 3.2, outSeconds: 3.9 }]), "cut"));
    const moved = accepted(apply(cutState, moveOf([{ itemId: "g" }], { itemId: "s:c0" }), "mv"));
    const removedId = moved.items.find((item) => item.kind === "removed")!.id;
    expect(accepted(apply(moved, restoreOf([{ itemId: removedId }]), "rs")).items).toEqual([gap("g", 1), clip("s:c0", 0, 10)]);
  });
});

describe("review S2 findings", () => {
  // S2-05: one microsecond is a valid clip, and distinct microseconds never compare equal.
  it("cuts and restores a one-microsecond range to the same state", () => {
    const before = createSequence("s", "src", 10);
    const cutState = accepted(apply(before, cutOf([{ itemId: "s:c0", inSeconds: 1, outSeconds: 1.000001 }]), "op"));
    const removedId = cutState.items[1]!.id;
    expect(accepted(apply(cutState, restoreOf([{ itemId: removedId }]), "rs"))).toEqual(before);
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
    ["a restore with a NaN time", restoreOf([{ itemId: "r", inSeconds: NaN, outSeconds: 2 }])],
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

describe("move keeps the punch-in mark of removed ranges", () => {
  const replaced = (): Removed => ({ ...removed("r", 1, 2), punchInId: "p" });
  const punched = () =>
    sequence([
      clip("a", 0, 1),
      {
        kind: "generated",
        id: "g",
        assetId: "sha",
        assetDurationSeconds: 1,
        inSeconds: 0,
        outSeconds: 1,
        punchInId: "p",
        words: [],
        text: "fixed",
        cover: "auto",
        coverSourceSeconds: 1,
      },
      replaced(),
      clip("b", 2, 10),
    ]);

  it.each<[string, Target[]]>([
    ["another word", [{ itemId: "b", inSeconds: 2.2, outSeconds: 2.5 }]],
    ["a part of the removed range", [{ itemId: "r", inSeconds: 1.5, outSeconds: 2 }]],
  ])("after a move of %s", (_name, targets) => {
    const moved = accepted(apply(punched(), moveOf(targets, { itemId: "a" }), "op"));

    const marks = moved.items.filter((item): item is Removed => item.kind === "removed");
    expect(marks.length).toBeGreaterThan(0);
    for (const mark of marks) {
      expect(mark.punchInId).toBe("p");
      expect(apply(moved, restoreOf([{ itemId: mark.id }]), "op2")).toMatchObject({ ok: false });
    }
  });
});
