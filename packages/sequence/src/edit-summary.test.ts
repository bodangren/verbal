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

describe("editSummary", () => {
  it("keeps the full source duration before the first cut", () => {
    const sequence = state(5.125001, [
      { kind: "clip", id: "a", inSeconds: 0, outSeconds: 5.125001 },
    ]);
    expect(editSummary(sequence)).toEqual({ cuts: 0, removedSeconds: 0, keptSeconds: 5.125001 });
  });

  it("counts a full cut once and keeps no time", () => {
    const sequence = state(3.25, [
      { kind: "removed", id: "r", inSeconds: 0, outSeconds: 3.25 },
    ]);
    expect(editSummary(sequence)).toEqual({ cuts: 1, removedSeconds: 3.25, keptSeconds: 0 });
  });

  it("counts adjacent removals in display order even when their source ranges do not touch", () => {
    const sequence = state(5, [
      { kind: "removed", id: "r1", inSeconds: 0, outSeconds: 0.1 },
      { kind: "removed", id: "r2", inSeconds: 4.8, outSeconds: 5 },
      { kind: "clip", id: "a", inSeconds: 0.1, outSeconds: 4.8 },
    ]);
    expect(editSummary(sequence)).toEqual({ cuts: 1, removedSeconds: 0.3, keptSeconds: 4.7 });
  });

  it("counts both edge cuts and the cut between sparse clips to the microsecond", () => {
    const sequence = state(20, [
      { kind: "removed", id: "r1", inSeconds: 0, outSeconds: 0.150001 },
      { kind: "clip", id: "a", inSeconds: 0.150001, outSeconds: 1 },
      { kind: "removed", id: "r2", inSeconds: 1, outSeconds: 19 },
      { kind: "clip", id: "b", inSeconds: 19, outSeconds: 19.8 },
      { kind: "removed", id: "r3", inSeconds: 19.8, outSeconds: 20 },
    ]);
    expect(editSummary(sequence)).toEqual({ cuts: 3, removedSeconds: 18.350001, keptSeconds: 1.649999 });
  });

  it("keeps a leading gap and separates cuts across an interior gap", () => {
    const sequence = state(4, [
      { kind: "gap", id: "lead", seconds: 0.125001 },
      { kind: "removed", id: "r1", inSeconds: 0, outSeconds: 1 },
      { kind: "gap", id: "pause", seconds: 0.25 },
      { kind: "removed", id: "r2", inSeconds: 1, outSeconds: 2 },
      { kind: "clip", id: "a", inSeconds: 2, outSeconds: 4 },
    ]);
    expect(editSummary(sequence)).toEqual({ cuts: 2, removedSeconds: 2, keptSeconds: 2.375001 });
  });

  it("keeps the playable replacement and counts the punch-in marker with the adjacent cut", () => {
    const punchInId = "11111111-2222-4333-8444-555555555555";
    const sequence = state(7, [
      { kind: "clip", id: "a", inSeconds: 0, outSeconds: 1 },
      { kind: "removed", id: "r1", inSeconds: 1, outSeconds: 2 },
      {
        kind: "generated",
        id: "replacement",
        punchInId,
        assetId: "a".repeat(64),
        assetDurationSeconds: 2,
        inSeconds: 0.25,
        outSeconds: 1.5,
        words: [{ id: `${punchInId}:w1`, text: "fixed", start: 0.5, end: 1 }],
        text: "fixed",
        cover: "auto",
        coverSourceSeconds: 2,
      },
      { kind: "removed", id: "marker", punchInId, inSeconds: 2, outSeconds: 4 },
      { kind: "removed", id: "r2", inSeconds: 4, outSeconds: 5 },
      { kind: "clip", id: "b", inSeconds: 5, outSeconds: 7 },
    ]);
    expect(editSummary(sequence)).toEqual({ cuts: 2, removedSeconds: 4, keptSeconds: 4.25 });
  });
});
