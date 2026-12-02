import { describe, expect, it } from "vitest";
import {
  project,
  type Clip,
  type Gap,
  type SequenceItem,
  type SequenceState,
  type SourceWord,
} from "@verbal/sequence";
import { freezeSequence, legacyFingerprint, requiresReanchor } from "./freeze";

const SPOKEN: SourceWord[] = [
  { id: "w0", text: "keep", start: 0, end: 0.5 },
  { id: "w1", text: "drop", start: 0.6, end: 1 },
  { id: "w2", text: "tail", start: 1.5, end: 2 },
];

function clip(id: string, inSeconds: number, outSeconds: number): Clip {
  return { kind: "clip", id, inSeconds, outSeconds };
}

function gap(id: string, seconds: number): Gap {
  return { kind: "gap", id, seconds };
}

function stateWith(items: SequenceItem[], sourceDurationSeconds = 3): SequenceState {
  return {
    sequenceId: "seq1",
    sourceId: "src1",
    sourceDurationSeconds,
    items,
    paragraphBreaks: [],
  };
}

/** Freezes a hand-built state with the projection of its own words. */
function freeze(state: SequenceState, words: readonly SourceWord[] = SPOKEN) {
  return freezeSequence({ state, projection: project(state, words) });
}

describe("freezeSequence", () => {
  it("builds the cut list and anchors from a cut sequence", () => {
    const frozen = freeze(stateWith([clip("c0", 0, 0.6), clip("c1", 1, 3)]));

    expect(frozen.cutList).toEqual({
      durationSeconds: 3,
      kept: [
        { start: 0, end: 0.6 },
        { start: 1, end: 3 },
      ],
      removed: [{ start: 0.6, end: 1 }],
      keptDurationSeconds: 2.6,
    });
    expect(frozen.removedWordIds).toEqual(["w1"]);
    expect(frozen.anchorWords).toEqual([
      { id: "w0@c0", start: 0, end: 0.5 },
      { id: "w2@c1", start: 1.1, end: 1.6 },
    ]);
    expect(frozen.masterDurationSeconds).toBe(2.6);
  });

  it("keeps every word when nothing is cut", () => {
    const frozen = freeze(stateWith([clip("c0", 0, 3)]));

    expect(frozen.removedWordIds).toEqual([]);
    expect(frozen.anchorWords).toEqual([
      { id: "w0@c0", start: 0, end: 0.5 },
      { id: "w1@c0", start: 0.6, end: 1 },
      { id: "w2@c0", start: 1.5, end: 2 },
    ]);
    expect(frozen.masterDurationSeconds).toBe(3);
    expect(frozen.cutList.kept).toEqual([{ start: 0, end: 3 }]);
  });

  it("maps a moved clip to its new sequence time", () => {
    const frozen = freeze(stateWith([clip("c0", 0.6, 2), clip("c1", 0, 0.5)]));

    expect(frozen.anchorWords).toEqual([
      { id: "w1@c0", start: 0, end: 0.4 },
      { id: "w2@c0", start: 0.9, end: 1.4 },
      { id: "w0@c1", start: 1.4, end: 1.9 },
    ]);
    expect(frozen.cutList.kept).toEqual([
      { start: 0.6, end: 2 },
      { start: 0, end: 0.5 },
    ]);
    expect(frozen.masterDurationSeconds).toBe(1.9);
    expect(frozen.legacyEligible).toBe(false);
  });

  it("counts a gap in the master duration and shifts later anchors", () => {
    const frozen = freeze(stateWith([clip("c0", 0, 0.5), gap("g0", 1.5), clip("c1", 1, 3)]));

    expect(frozen.anchorWords).toEqual([
      { id: "w0@c0", start: 0, end: 0.5 },
      { id: "w2@c1", start: 2.5, end: 3 },
    ]);
    expect(frozen.masterDurationSeconds).toBe(4);
    expect(frozen.cutList.kept).toEqual([
      { start: 0, end: 0.5 },
      { start: 1, end: 3 },
    ]);
    expect(frozen.legacyEligible).toBe(false);
  });

  it("gives two anchors with different keys for a range kept twice", () => {
    const words: SourceWord[] = [
      { id: "w0", text: "one", start: 0, end: 0.4 },
      { id: "w1", text: "two", start: 0.5, end: 0.9 },
      { id: "w2", text: "three", start: 1, end: 1.4 },
    ];
    const frozen = freeze(stateWith([clip("c0", 0, 2), clip("c1", 0, 2)], 2), words);

    expect(frozen.anchorWords).toEqual([
      { id: "w0@c0", start: 0, end: 0.4 },
      { id: "w1@c0", start: 0.5, end: 0.9 },
      { id: "w2@c0", start: 1, end: 1.4 },
      { id: "w0@c1", start: 2, end: 2.4 },
      { id: "w1@c1", start: 2.5, end: 2.9 },
      { id: "w2@c1", start: 3, end: 3.4 },
    ]);
    expect(frozen.cutList.kept).toEqual([
      { start: 0, end: 2 },
      { start: 0, end: 2 },
    ]);
    expect(frozen.cutList.removed).toEqual([]);
    expect(frozen.masterDurationSeconds).toBe(4);
  });

  it("freezes Thai words at their sequence time", () => {
    const thai: SourceWord[] = [
      { id: "t0", text: "สวัสดี", start: 0, end: 0.4 },
      { id: "t1", text: "ครับ", start: 0.6, end: 1 },
      { id: "t2", text: "ผม", start: 1.2, end: 1.6 },
    ];
    const frozen = freeze(stateWith([clip("c0", 0, 0.5), clip("c1", 1, 2)], 2), thai);

    expect(frozen.removedWordIds).toEqual(["t1"]);
    expect(frozen.anchorWords).toEqual([
      { id: "t0@c0", start: 0, end: 0.4 },
      { id: "t2@c1", start: 0.7, end: 1.1 },
    ]);
    expect(frozen.masterDurationSeconds).toBe(1.5);
  });

  it("produces no anchors when no clip keeps a word", () => {
    const frozen = freeze(stateWith([]));

    expect(frozen.anchorWords).toEqual([]);
    expect(frozen.removedWordIds).toEqual(["w0", "w1", "w2"]);
    expect(frozen.masterDurationSeconds).toBe(0);
    expect(frozen.cutList.removed).toEqual([{ start: 0, end: 3 }]);
  });

  it("gives a removed range no sequence time and no anchors", () => {
    const frozen = freeze(
      stateWith([
        clip("c0", 0, 0.6),
        { kind: "removed", id: "r0", inSeconds: 0.6, outSeconds: 1 },
        clip("c1", 1, 3),
      ]),
    );

    expect(frozen.cutList.kept).toEqual([
      { start: 0, end: 0.6 },
      { start: 1, end: 3 },
    ]);
    expect(frozen.anchorWords).toEqual([
      { id: "w0@c0", start: 0, end: 0.5 },
      { id: "w2@c1", start: 1.1, end: 1.6 },
    ]);
    expect(frozen.masterDurationSeconds).toBe(2.6);
    expect(frozen.removedWordIds).toEqual(["w1"]);
  });

  it("refuses a non-positive source duration", () => {
    expect(() => freeze(stateWith([clip("c0", 0, 1)], 0))).toThrow(
      /duration must be a positive number/,
    );
  });
});

describe("freezeSequence fingerprint", () => {
  it("is a stable 64-hex hash of the same freeze", () => {
    const first = freeze(stateWith([clip("c0", 0, 0.6), clip("c1", 1, 3)]));
    const second = freeze(stateWith([clip("c0", 0, 0.6), clip("c1", 1, 3)]));

    expect(first.fingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(second.fingerprint).toBe(first.fingerprint);
  });

  it("changes when only the order changes", () => {
    const plain = freeze(stateWith([clip("c0", 0, 3)]));
    const moved = freeze(stateWith([clip("c0", 0.6, 2), clip("c1", 0, 0.5)]));

    expect(moved.fingerprint).not.toBe(plain.fingerprint);
  });

  it("changes when a cut changes the compiled items", () => {
    const whole = freeze(stateWith([clip("c0", 0, 3)]));
    const cut = freeze(stateWith([clip("c0", 0, 0.6), clip("c1", 1, 3)]));

    expect(cut.fingerprint).not.toBe(whole.fingerprint);
  });

  it("changes when a gap shifts the anchors", () => {
    const plain = freeze(stateWith([clip("c0", 0, 0.5), clip("c1", 1, 3)]));
    const gapped = freeze(stateWith([clip("c0", 0, 0.5), gap("g0", 1.5), clip("c1", 1, 3)]));

    expect(gapped.fingerprint).not.toBe(plain.fingerprint);
  });
});

describe("requiresReanchor", () => {
  it("is false when the storyboard points at the current freeze", () => {
    const frozen = freeze(stateWith([clip("c0", 0, 0.6), clip("c1", 1, 3)]));

    expect(requiresReanchor(frozen, frozen.fingerprint)).toBe(false);
  });

  it("is true when the freeze has changed", () => {
    const frozen = freeze(stateWith([clip("c0", 0, 0.6), clip("c1", 1, 3)]));

    expect(requiresReanchor(frozen, "stale-fingerprint")).toBe(true);
  });

  it("treats a stored legacy fingerprint as fresh on a plain cut", () => {
    const frozen = freeze(stateWith([clip("c0", 0, 0.6), clip("c1", 1, 3)]));

    expect(requiresReanchor(frozen, legacyFingerprint(frozen))).toBe(false);
  });

  it("rejects a legacy match once a gap is inserted", () => {
    const plain = freeze(stateWith([clip("c0", 0, 0.6), clip("c1", 1, 3)]));
    const gapped = freeze(stateWith([clip("c0", 0, 0.6), gap("g0", 0.5), clip("c1", 1, 3)]));

    expect(legacyFingerprint(gapped)).toBe(legacyFingerprint(plain));
    expect(requiresReanchor(gapped, legacyFingerprint(plain))).toBe(true);
  });

  it("rejects a legacy match when the clips are reordered", () => {
    const moved = freeze(stateWith([clip("c0", 0.6, 2), clip("c1", 0, 0.5)]));

    expect(requiresReanchor(moved, legacyFingerprint(moved))).toBe(true);
  });
});

describe("freezeSequence with a generated item", () => {
  it("freezes generated audio, anchors its words, and leaves legacy eligibility off", () => {
    const state = stateWith([
      clip("c0", 0, 1),
      {
        kind: "generated",
        id: "g",
        assetId: "asset-sha",
        assetDurationSeconds: 1.2,
        inSeconds: 0,
        outSeconds: 1.2,
        punchInId: "op-1",
        words: [{ id: "op-1:w1", text: "fixed", start: 0.1, end: 0.5 }],
        text: "fixed",
        cover: "auto",
        coverSourceSeconds: 0,
      },
      { kind: "removed", id: "r", inSeconds: 1, outSeconds: 2, punchInId: "op-1" },
      clip("c1", 2, 3),
    ]);
    const frozen = freeze(state);
    expect(frozen.masterDurationSeconds).toBeCloseTo(3.2, 6);
    expect(frozen.cutList.kept).toEqual([
      { start: 0, end: 1 },
      { start: 2, end: 3 },
    ]);
    expect(frozen.anchorWords).toContainEqual({ id: "op-1:w1@g", start: 1.1, end: 1.5 });
    expect(frozen.legacyEligible).toBe(false);
    expect(frozen.removedWordIds).not.toContain("op-1:w1");
  });
});
