import { describe, expect, it } from "vitest";
import { apply, createSequence, type SequenceState } from "@verbal/sequence";
import type { TakeWord } from "./align";
import { attemptCutStep, pauseCutStep, planDraft } from "./draft";
import { splitBeats } from "./beats";

function word(text: string, start: number, end: number): TakeWord {
  return { text, start, end };
}

describe("planDraft", () => {
  const beats = splitBeats("Hello there.");

  it("returns the complement of the kept extents, sorted", () => {
    const plan = planDraft({
      beats,
      words: [word("Hello", 1.0, 1.4), word("there", 1.5, 1.9), word("Hello", 6.0, 6.4), word("there", 6.5, 6.9)],
      intervals: [
        { beatId: "b0", attempt: 1, start: 0, end: 5 },
        { beatId: "b0", attempt: 2, start: 5, end: 10 },
      ],
      sourceSeconds: 10,
    });

    expect(plan.beats[0]!.attempt?.attempt).toBe(2);
    expect(plan.attemptRanges).toEqual([
      { start: 0, end: 5.85 },
      { start: 7.05, end: 10 },
    ]);
    expect(plan.pauseRanges).toEqual([]);
  });

  it("trims a long pause inside the kept extent", () => {
    const plan = planDraft({
      beats,
      words: [word("Hello", 1.0, 1.4), word("there", 3.5, 3.9)],
      intervals: [{ beatId: "b0", attempt: 1, start: 0, end: 10 }],
      sourceSeconds: 10,
    });

    expect(plan.attemptRanges).toEqual([
      { start: 0, end: 0.85 },
      { start: 4.05, end: 10 },
    ]);
    expect(plan.pauseRanges).toEqual([{ start: 1.55, end: 3.35 }]);
  });

  it("returns no ranges when the kept extents cover the whole source", () => {
    const plan = planDraft({
      beats,
      words: [word("Hello", 0.1, 1.4), word("there", 1.5, 2.9)],
      intervals: [{ beatId: "b0", attempt: 1, start: 0, end: 3 }],
      sourceSeconds: 3,
    });

    expect(plan.attemptRanges).toEqual([]);
    expect(plan.pauseRanges).toEqual([]);
    expect(attemptCutStep("take1", plan.attemptRanges)(createSequence("seq", "src", 3))).toBeNull();
    expect(pauseCutStep("take1", plan.pauseRanges)(createSequence("seq", "src", 3))).toBeNull();
  });
});

describe("attemptCutStep", () => {
  it("maps ranges to cut targets on the clip of a one-clip state", () => {
    const state = createSequence("seq", "src", 10);
    const step = attemptCutStep("take1", [
      { start: 0, end: 0.85 },
      { start: 4.05, end: 10 },
    ])(state);

    expect(step?.opId).toBe("draft:take1:attempts");
    expect(step?.op).toEqual({
      kind: "cut",
      targets: [
        { itemId: "seq:c0", inSeconds: 0, outSeconds: 0.85 },
        { itemId: "seq:c0", inSeconds: 4.05, outSeconds: 10 },
      ],
    });
  });

  it("splits a range that spans two clips into one target per clip", () => {
    const state = apply(createSequence("seq", "src", 10), {
      kind: "cut",
      targets: [{ itemId: "seq:c0", inSeconds: 4, outSeconds: 6 }],
    }, "x");
    if (!state.ok) throw new Error("setup cut refused");
    const step = attemptCutStep("take1", [{ start: 3, end: 7 }])(state.state);

    expect(step?.op.targets).toHaveLength(2);
    expect(step?.op.targets).toEqual([
      { itemId: "seq:c0", inSeconds: 3, outSeconds: 4 },
      { itemId: "x:2", inSeconds: 6, outSeconds: 7 },
    ]);
  });

  it("skips a range that is already removed and returns null when nothing is left", () => {
    const state = apply(createSequence("seq", "src", 10), {
      kind: "cut",
      targets: [{ itemId: "seq:c0", inSeconds: 0, outSeconds: 5 }],
    }, "x");
    if (!state.ok) throw new Error("setup cut refused");

    expect(attemptCutStep("take1", [{ start: 1, end: 2 }])(state.state)).toBeNull();
  });

  it("returns null for an empty range list", () => {
    expect(attemptCutStep("take1", [])(createSequence("seq", "src", 10))).toBeNull();
  });
});

describe("pauseCutStep", () => {
  it("resolves pause targets against the state after the attempt cut", () => {
    const initial = createSequence("seq", "src", 10);
    const attempts = attemptCutStep("take1", [
      { start: 0, end: 5 },
      { start: 7, end: 10 },
    ])(initial);
    if (attempts === null) throw new Error("expected an attempt cut");
    const afterAttempts = apply(initial, attempts.op, attempts.opId);
    if (!afterAttempts.ok) throw new Error("attempt cut refused");
    const state: SequenceState = afterAttempts.state;
    const kept = state.items.find((item) => item.kind === "clip");

    expect(kept).toBeDefined();
    expect(kept!.id).not.toBe("seq:c0");

    const step = pauseCutStep("take1", [{ start: 5.5, end: 6 }])(state);

    expect(step?.opId).toBe("draft:take1:pauses");
    expect(step?.op).toEqual({
      kind: "cut",
      targets: [{ itemId: kept!.id, inSeconds: 5.5, outSeconds: 6 }],
    });
    expect(apply(state, step!.op, step!.opId).ok).toBe(true);
  });

  it("returns null when the pause range is already removed", () => {
    const state = apply(createSequence("seq", "src", 10), {
      kind: "cut",
      targets: [{ itemId: "seq:c0", inSeconds: 0, outSeconds: 5 }],
    }, "x");
    if (!state.ok) throw new Error("setup cut refused");

    expect(pauseCutStep("take1", [{ start: 1, end: 2 }])(state.state)).toBeNull();
  });
});
