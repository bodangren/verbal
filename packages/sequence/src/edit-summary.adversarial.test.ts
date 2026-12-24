// Adversarial tests for the Phase 1 edit summary (spec FR2: "Count maximal
// runs of `removed` items in display order. Sum their lengths in whole
// microseconds, including punch-in markers." and "The range track supplied
// `compiledDuration(compileSequence(state))`. Use it for 'Kept', including gaps
// and generated clips, before export frame rounding.").
//
// Every fixture below is a valid state: apps/web/../packages/sequence/src/validate.ts
// must accept it, so the counts come from a state the server can store.
import { describe, expect, it } from "vitest";
import { editSummary } from "./edit-summary";
import type { SequenceState } from "./types";
import { validateState } from "./validate";

function state(sourceDurationSeconds: number, items: SequenceState["items"]): SequenceState {
  const sequence: SequenceState = {
    sequenceId: "seq",
    sourceId: "src",
    sourceDurationSeconds,
    items,
    paragraphBreaks: [],
  };
  expect(validateState(sequence)).toBeNull();
  return sequence;
}

const PUNCH_IN_ID = "11111111-2222-4333-8444-555555555555";

function generated(
  id: string,
  inSeconds: number,
  outSeconds: number,
  assetDurationSeconds: number,
): SequenceState["items"][number] {
  return {
    kind: "generated",
    id,
    punchInId: PUNCH_IN_ID,
    assetId: "a".repeat(64),
    assetDurationSeconds,
    inSeconds,
    outSeconds,
    words: [{ id: `${id}:w1`, text: "fixed", start: inSeconds, end: outSeconds }],
    text: "fixed",
    cover: "auto",
    coverSourceSeconds: 0,
  };
}

describe("editSummary removed runs", () => {
  it("counts one run for removed items that share a source boundary", () => {
    const sequence = state(10, [
      { kind: "clip", id: "a", inSeconds: 0, outSeconds: 5 },
      { kind: "removed", id: "r1", inSeconds: 5, outSeconds: 7 },
      { kind: "removed", id: "r2", inSeconds: 7, outSeconds: 10 },
    ]);
    expect(editSummary(sequence)).toEqual({ cuts: 1, removedSeconds: 5, keptSeconds: 5 });
  });

  it("counts two runs when a kept clip sits between the removed ranges", () => {
    const sequence = state(10, [
      { kind: "clip", id: "a", inSeconds: 0, outSeconds: 5 },
      { kind: "removed", id: "r1", inSeconds: 5, outSeconds: 7 },
      { kind: "clip", id: "b", inSeconds: 7, outSeconds: 8 },
      { kind: "removed", id: "r2", inSeconds: 8, outSeconds: 10 },
    ]);
    expect(editSummary(sequence)).toEqual({ cuts: 2, removedSeconds: 4, keptSeconds: 6 });
  });

  it("counts the runs in display order, not in source order", () => {
    // A moved clip sits between the two removed ranges on screen, so the two
    // removed ranges form one run on screen and two runs in the source.
    const sequence = state(10, [
      { kind: "clip", id: "b", inSeconds: 7, outSeconds: 8 },
      { kind: "clip", id: "a", inSeconds: 0, outSeconds: 5 },
      { kind: "removed", id: "r1", inSeconds: 5, outSeconds: 7 },
      { kind: "removed", id: "r2", inSeconds: 8, outSeconds: 10 },
    ]);
    expect(editSummary(sequence)).toEqual({ cuts: 1, removedSeconds: 4, keptSeconds: 6 });
  });

  it("sums the removed spans in whole microseconds without float drift", () => {
    const sequence = state(4, [
      { kind: "clip", id: "a", inSeconds: 0, outSeconds: 1 },
      { kind: "removed", id: "r1", inSeconds: 1, outSeconds: 1.1 },
      { kind: "clip", id: "b", inSeconds: 1.1, outSeconds: 2 },
      { kind: "removed", id: "r2", inSeconds: 2, outSeconds: 2.1 },
      { kind: "clip", id: "c", inSeconds: 2.1, outSeconds: 3 },
      { kind: "removed", id: "r3", inSeconds: 3, outSeconds: 3.1 },
      { kind: "clip", id: "d", inSeconds: 3.1, outSeconds: 4 },
    ]);
    const totals = editSummary(sequence);
    expect(totals.cuts).toBe(3);
    // The plain float sum of the three spans drifts; the summary must not.
    expect(0.1 + 0.1 + 0.1).not.toBe(0.3);
    expect(totals.removedSeconds).toBe(0.3);
  });

  it("keeps one microsecond of a cut", () => {
    const sequence = state(2, [
      { kind: "removed", id: "r", inSeconds: 0, outSeconds: 0.000001 },
      { kind: "clip", id: "a", inSeconds: 0.000001, outSeconds: 2 },
    ]);
    expect(editSummary(sequence)).toEqual({ cuts: 1, removedSeconds: 0.000001, keptSeconds: 1.999999 });
  });

  it("counts two runs when a gap sits between the removed ranges", () => {
    const sequence = state(10, [
      { kind: "clip", id: "a", inSeconds: 0, outSeconds: 3 },
      { kind: "removed", id: "r1", inSeconds: 3, outSeconds: 4 },
      { kind: "gap", id: "silence", seconds: 0.5 },
      { kind: "removed", id: "r2", inSeconds: 4, outSeconds: 5 },
      { kind: "clip", id: "b", inSeconds: 5, outSeconds: 10 },
    ]);
    const totals = editSummary(sequence);
    expect(totals.cuts).toBe(2);
    expect(totals.removedSeconds).toBe(2);
    // The kept time holds the clips and the gap.
    expect(totals.keptSeconds).toBe(8.5);
  });

  it("counts no cut when nothing is removed", () => {
    const sequence = state(5, [{ kind: "clip", id: "a", inSeconds: 0, outSeconds: 5 }]);
    expect(editSummary(sequence)).toEqual({ cuts: 0, removedSeconds: 0, keptSeconds: 5 });
  });

  it("counts a cut that covers the whole source", () => {
    const sequence = state(3.25, [{ kind: "removed", id: "r", inSeconds: 0, outSeconds: 3.25 }]);
    expect(editSummary(sequence)).toEqual({ cuts: 1, removedSeconds: 3.25, keptSeconds: 0 });
  });
});

describe("editSummary kept time", () => {
  it("reconciles the removed and the kept time with the source for plain cuts", () => {
    const sequence = state(20, [
      { kind: "removed", id: "r1", inSeconds: 0, outSeconds: 2.5 },
      { kind: "clip", id: "a", inSeconds: 2.5, outSeconds: 9 },
      { kind: "removed", id: "r2", inSeconds: 9, outSeconds: 11 },
      { kind: "clip", id: "b", inSeconds: 11, outSeconds: 20 },
    ]);
    const totals = editSummary(sequence);
    expect(totals.removedSeconds + totals.keptSeconds).toBe(20);
    expect(totals.cuts).toBe(2);
  });

  it("keeps the gaps in the kept time", () => {
    const sequence = state(3, [
      { kind: "gap", id: "lead", seconds: 0.5 },
      { kind: "clip", id: "a", inSeconds: 0, outSeconds: 2 },
      { kind: "removed", id: "r", inSeconds: 2, outSeconds: 3 },
    ]);
    expect(editSummary(sequence)).toEqual({ cuts: 1, removedSeconds: 1, keptSeconds: 2.5 });
  });

  it("keeps the playable part of a generated clip and counts its marker", () => {
    const sequence = state(5, [
      { kind: "removed", id: "r1", inSeconds: 0, outSeconds: 2, punchInId: PUNCH_IN_ID },
      generated("replacement", 0.5, 2.5, 3),
      { kind: "clip", id: "a", inSeconds: 2, outSeconds: 5 },
    ]);
    const totals = editSummary(sequence);
    expect(totals.cuts).toBe(1);
    expect(totals.removedSeconds).toBe(2);
    // The generated clip plays two seconds; the kept timeline is five seconds.
    expect(totals.keptSeconds).toBe(5);
  });

  it("keeps only the playable part of a long generated asset", () => {
    const sequence = state(3, [
      { kind: "removed", id: "r1", inSeconds: 0, outSeconds: 1, punchInId: PUNCH_IN_ID },
      generated("replacement", 1, 3, 10),
      { kind: "clip", id: "a", inSeconds: 1, outSeconds: 3 },
    ]);
    const totals = editSummary(sequence);
    expect(totals.cuts).toBe(1);
    expect(totals.removedSeconds).toBe(1);
    // The asset holds ten seconds; the timeline plays the two playable ones.
    expect(totals.keptSeconds).toBe(4);
  });
});
