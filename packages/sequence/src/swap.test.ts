import { describe, expect, it } from "vitest";
import { apply, createSequence } from "./apply";
import { fold } from "./history";
import type {
  ApplyResult,
  CardIdentity,
  Clip,
  EditOperation,
  LogEntry,
  Removed,
  SequenceItem,
  SequenceState,
  Target,
} from "./types";

const clip = (id: string, inSeconds: number, outSeconds: number): Clip => ({
  kind: "clip",
  id,
  inSeconds,
  outSeconds,
});
const removed = (id: string, inSeconds: number, outSeconds: number): Removed => ({
  kind: "removed",
  id,
  inSeconds,
  outSeconds,
});
const sequence = (items: SequenceItem[], paragraphBreaks: number[] = []): SequenceState => ({
  sequenceId: "s",
  sourceId: "src",
  sourceDurationSeconds: 10,
  items,
  paragraphBreaks,
});
const card: CardIdentity = {
  takeId: "take-1",
  scriptRevision: "rev-1",
  beatId: "b0",
};
const swapOf = (restore: Target[], cut: Target[], withCard?: CardIdentity): EditOperation => ({
  kind: "swap",
  restore,
  cut,
  ...(withCard === undefined ? {} : { card: withCard }),
});

/** Returns the new state, or fails the test with the refusal message. */
function accepted(result: ApplyResult): SequenceState {
  if (!result.ok) throw new Error(`Refused: ${result.message}`);
  return result.state;
}

/** Returns the refusal message and fails the test when the operation was accepted. */
function refused(result: ApplyResult): string {
  if (result.ok) throw new Error("The operation must be refused.");
  expect(result.code).toBe("invalid-operation");
  return result.message;
}

/** Freezes a value and everything in it, so any write throws. */
function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    for (const key of Object.keys(value)) deepFreeze((value as Record<string, unknown>)[key]);
    Object.freeze(value);
  }
  return value;
}

/** Every source second belongs to exactly one clip or removed range. */
function expectCoverage(state: SequenceState): void {
  const spans = state.items
    .filter((item): item is Clip | Removed => item.kind === "clip" || item.kind === "removed")
    .map((item) => [item.inSeconds, item.outSeconds] as const)
    .sort((a, b) => a[0] - b[0]);
  let cursor = 0;
  for (const [from, to] of spans) {
    expect(from).toBeCloseTo(cursor, 6);
    expect(to).toBeGreaterThan(from);
    cursor = to;
  }
  expect(cursor).toBeCloseTo(state.sourceDurationSeconds, 6);
}

describe("swap", () => {
  it("restores the alternative and cuts the kept attempt in one step", () => {
    const state = deepFreeze(sequence([
      clip("left", 0, 1),
      clip("first", 1, 3),
      removed("gap", 3, 5),
      removed("alt", 5, 7),
      removed("tail", 7, 8),
      clip("right", 8, 10),
    ]));

    const result = accepted(
      apply(
        state,
        swapOf(
          [{ itemId: "alt", inSeconds: 5, outSeconds: 7 }],
          [{ itemId: "first", inSeconds: 1, outSeconds: 3 }],
        ),
        "op",
      ),
    );

    expect(result.items).toEqual([
      clip("left", 0, 1),
      removed("first", 1, 3),
      removed("gap", 3, 5),
      clip("alt", 5, 7),
      removed("tail", 7, 8),
      clip("right", 8, 10),
    ]);
    expect(state.items).toHaveLength(6);
    expectCoverage(result);
  });

  it("restores part of a removed range and cuts part of a clip", () => {
    const state = sequence([
      clip("a", 0, 4),
      removed("alt", 4, 8),
      clip("b", 8, 10),
    ]);

    const result = accepted(
      apply(
        state,
        swapOf(
          [{ itemId: "alt", inSeconds: 5, outSeconds: 7 }],
          [{ itemId: "a", inSeconds: 1, outSeconds: 2 }],
        ),
        "op",
      ),
    );

    expect(result.items).toEqual([
      clip("a", 0, 1),
      removed("op:1", 1, 2),
      clip("op:2", 2, 4),
      removed("alt", 4, 5),
      clip("op:3", 5, 7),
      removed("op:4", 7, 8),
      clip("b", 8, 10),
    ]);
    expectCoverage(result);
  });

  it("refuses every invalid pair before it changes anything", () => {
    const state = deepFreeze(sequence([
      clip("a", 0, 4),
      removed("alt", 4, 8),
      clip("b", 8, 10),
    ]));

    expect(
      refused(
        apply(
          state,
          swapOf(
            [{ itemId: "gone", inSeconds: 4, outSeconds: 5 }],
            [{ itemId: "a", inSeconds: 1, outSeconds: 2 }],
          ),
          "op",
        ),
      ),
    ).toMatch(/does not exist/i);

    expect(
      refused(
        apply(
          state,
          swapOf(
            [{ itemId: "alt", inSeconds: 4, outSeconds: 5 }],
            [{ itemId: "a", inSeconds: 3, outSeconds: 5 }],
          ),
          "op",
        ),
      ),
    ).toMatch(/outside/i);

    expect(
      refused(
        apply(
          state,
          swapOf(
            [
              { itemId: "alt", inSeconds: 4, outSeconds: 6 },
              { itemId: "alt", inSeconds: 5, outSeconds: 7 },
            ],
            [],
          ),
          "op",
        ),
      ),
    ).toMatch(/overlap/i);

    // The input state is malformed here: the clip and the removed range share
    // source seconds. The two lists are valid alone but name the same span.
    const overlapping = deepFreeze(sequence([clip("a", 0, 5), removed("r", 4, 6)]));
    expect(
      refused(
        apply(
          overlapping,
          swapOf(
            [{ itemId: "r", inSeconds: 4, outSeconds: 6 }],
            [{ itemId: "a", inSeconds: 4, outSeconds: 5 }],
          ),
          "op",
        ),
      ),
    ).toMatch(/overlap/i);

    expect(state.items).toHaveLength(3);
    expect(overlapping.items).toHaveLength(2);
  });

  it("applies the cut list alone when no alternative is restored", () => {
    const state = sequence([clip("a", 0, 4), removed("alt", 4, 8), clip("b", 8, 10)]);

    const result = accepted(apply(state, swapOf([], [{ itemId: "a", inSeconds: 1, outSeconds: 2 }]), "op"));

    expect(result.items).toEqual([
      clip("a", 0, 1),
      removed("op:1", 1, 2),
      clip("op:2", 2, 4),
      removed("alt", 4, 8),
      clip("b", 8, 10),
    ]);
  });

  it("applies the restore list alone when no kept material is cut", () => {
    const state = sequence([clip("a", 0, 4), removed("alt", 4, 8), clip("b", 8, 10)]);

    const result = accepted(
      apply(state, swapOf([{ itemId: "alt", inSeconds: 5, outSeconds: 7 }], []), "op"),
    );

    expect(result.items).toEqual([
      clip("a", 0, 4),
      removed("alt", 4, 5),
      clip("op:1", 5, 7),
      removed("op:2", 7, 8),
      clip("b", 8, 10),
    ]);
  });

  it("refuses a swap whose restore and cut lists are both empty", () => {
    const state = sequence([clip("a", 0, 10)]);
    expect(refused(apply(state, swapOf([], []), "op"))).toMatch(/restore or cut|empty/i);
  });

  it("merges the clips that the swap makes touch, once", () => {
    const state = sequence([
      clip("first", 0, 2),
      clip("middle", 2, 4),
      removed("alt", 4, 6),
      clip("right", 6, 10),
    ]);

    const result = accepted(
      apply(
        state,
        swapOf(
          [{ itemId: "alt", inSeconds: 4, outSeconds: 6 }],
          [{ itemId: "first", inSeconds: 0, outSeconds: 2 }],
        ),
        "op",
      ),
    );

    expect(result.items).toEqual([removed("first", 0, 2), clip("middle", 2, 10)]);
    expectCoverage(result);
  });

  it("restores the exact state through Undo and Redo", () => {
    const initial = deepFreeze(createSequence("s", "src", 10));
    const cutEntry: LogEntry = {
      seq: 1,
      opId: "op-cut",
      op: { kind: "cut", targets: [{ itemId: "s:c0", inSeconds: 2, outSeconds: 4 }] },
      label: "Cut beat 1",
    };
    const swapEntry: LogEntry = {
      seq: 2,
      opId: "op-swap",
      op: swapOf(
        [{ itemId: "op-cut:1", inSeconds: 2, outSeconds: 4 }],
        [{ itemId: "op-cut:2", inSeconds: 4, outSeconds: 6 }],
        { takeId: "take-1", scriptRevision: "rev-1", beatId: "b0" },
      ),
      label: "Swap beat 1",
    };
    const undoEntry: LogEntry = { seq: 3, opId: "op-undo", op: { kind: "undo" }, label: null };
    const redoEntry: LogEntry = { seq: 4, opId: "op-redo", op: { kind: "redo" }, label: null };

    const afterCut = fold(initial, [cutEntry], apply).state;
    const afterSwap = fold(initial, [cutEntry, swapEntry], apply).state;
    expect(afterSwap).not.toEqual(afterCut);

    expect(fold(initial, [cutEntry, swapEntry, undoEntry], apply).state).toEqual(afterCut);
    expect(
      fold(initial, [cutEntry, swapEntry, undoEntry, redoEntry], apply).state,
    ).toEqual(afterSwap);
  });

  it("keeps the card identity in the operation", () => {
    const op = swapOf([{ itemId: "alt" }], [{ itemId: "first", inSeconds: 0, outSeconds: 1 }], card);
    expect(op).toMatchObject({ kind: "swap", card });
  });
});
