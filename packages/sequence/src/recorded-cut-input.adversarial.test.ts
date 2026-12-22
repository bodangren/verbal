// Adversarial tests for recordedCutInput (spec F2): "Retain the full display
// index for each non-generated occurrence, including removed words." "For
// words, include kept and removed source words once per wordId. Keep the first
// occurrence's id, text, start and end. Sort by source start, then end." "Use
// the greatest clip or removed end as the source duration, or zero when empty.
// Ignore generated and gap lengths here."
import { describe, expect, it } from "vitest";
import { createSequence } from "./apply";
import { project } from "./project";
import { recordedCutInput, resolveCut } from "./select";
import { isNormalized } from "./words";
import type { SequenceItem, SequenceState, SourceWord } from "./types";

const WORDS: SourceWord[] = ["so", "um", "today", "um", "end"].map((text, index) => ({
  id: `w${index}`,
  text,
  start: index * 0.5,
  end: index * 0.5 + 0.4,
}));

const GENERATED = {
  kind: "generated",
  id: "g1",
  assetId: "b".repeat(64),
  assetDurationSeconds: 120,
  inSeconds: 0,
  outSeconds: 120,
  punchInId: "pi-1",
  words: [
    { id: "g1:w1", text: "um", start: 0.5, end: 0.9 },
    { id: "g1:w2", text: "end", start: 2, end: 2.4 },
    { id: "g1:w3", text: "um", start: 100, end: 100.4 },
  ],
  text: "um end um",
  cover: "auto",
  coverSourceSeconds: 0.5,
} as unknown as SequenceItem;

function stateWith(items: SequenceItem[]): SequenceState {
  return { ...createSequence("seq-1", "src-1", 10), items };
}

describe("recordedCutInput (F2)", () => {
  it("drops generated words with overlapping timestamps and keeps removed indices", () => {
    const state = stateWith([
      { kind: "clip", id: "c0", inSeconds: 0, outSeconds: 0.45 },
      { kind: "removed", id: "r0", inSeconds: 0.45, outSeconds: 0.95 },
      GENERATED,
      { kind: "gap", id: "gap1", seconds: 3 },
      { kind: "clip", id: "c1", inSeconds: 0.95, outSeconds: 10 },
    ]);
    const projection = project(state, WORDS);
    const input = recordedCutInput(state.items, projection);

    expect(input.recorded.map((entry) => [entry.wordId, entry.state])).toEqual([
      ["w0", "kept"],
      ["w1", "removed"],
      ["w2", "kept"],
      ["w3", "kept"],
      ["w4", "kept"],
    ]);
    expect(input.displayIndices.map((index) => projection[index]?.wordId)).toEqual([
      "w0",
      "w1",
      "w2",
      "w3",
      "w4",
    ]);
    expect(input.recorded.every((entry) => entry.origin !== "generated")).toBe(true);
    // The 120 s generated clip and the 3 s gap do not stretch the source.
    expect(input.sourceDurationSeconds).toBe(10);
    expect(input.words.map((word) => word.id)).toEqual(["w0", "w1", "w2", "w3", "w4"]);
    expect(isNormalized(input.words)).toBe(true);
  });

  it("keeps one source word per id, sorted by start, when clips play out of order", () => {
    const state = stateWith([
      { kind: "clip", id: "c1", inSeconds: 0.95, outSeconds: 10 },
      { kind: "clip", id: "c0", inSeconds: 0, outSeconds: 0.95 },
    ]);
    const input = recordedCutInput(state.items, project(state, WORDS));

    expect(input.recorded.map((entry) => entry.wordId)).toEqual(["w2", "w3", "w4", "w0", "w1"]);
    expect(input.words.map((word) => word.id)).toEqual(["w0", "w1", "w2", "w3", "w4"]);
    expect(new Set(input.words.map((word) => word.id)).size).toBe(input.words.length);
  });

  it("answers zero and empty lists for an empty view", () => {
    expect(recordedCutInput([], [])).toEqual({
      recorded: [],
      displayIndices: [],
      words: [],
      sourceDurationSeconds: 0,
    });
  });

  it("uses a trailing removed end as the source duration", () => {
    const state = stateWith([
      { kind: "clip", id: "c0", inSeconds: 0, outSeconds: 4 },
      { kind: "removed", id: "r0", inSeconds: 4, outSeconds: 10 },
    ]);
    expect(recordedCutInput(state.items, project(state, WORDS)).sourceDurationSeconds).toBe(10);
  });

  it("lets resolveCut refuse a removed key and a generated key", () => {
    const state = stateWith([
      { kind: "clip", id: "c0", inSeconds: 0, outSeconds: 0.45 },
      { kind: "removed", id: "r0", inSeconds: 0.45, outSeconds: 0.95 },
      GENERATED,
      { kind: "clip", id: "c1", inSeconds: 0.95, outSeconds: 10 },
    ]);
    const projection = project(state, WORDS);
    const input = recordedCutInput(state.items, projection);
    const cutState = { ...state, sourceDurationSeconds: input.sourceDurationSeconds };
    const removedKey = input.recorded[1]!.key;
    const generatedKey = projection.find((entry) => entry.origin === "generated")!.key;

    expect(Array.isArray(resolveCut(cutState, input.recorded, input.words, [removedKey]))).toBe(false);
    expect(Array.isArray(resolveCut(cutState, input.recorded, input.words, [generatedKey]))).toBe(false);
    // A mixed list fails as a whole; nothing is merged past the refused key.
    expect(
      Array.isArray(
        resolveCut(cutState, input.recorded, input.words, [input.recorded[3]!.key, generatedKey]),
      ),
    ).toBe(false);
  });

  it("gives the same targets for duplicate keys as for one key", () => {
    const state = stateWith([{ kind: "clip", id: "c0", inSeconds: 0, outSeconds: 10 }]);
    const input = recordedCutInput(state.items, project(state, WORDS));
    const cutState = { ...state, sourceDurationSeconds: input.sourceDurationSeconds };
    const key = input.recorded[1]!.key;

    expect(resolveCut(cutState, input.recorded, input.words, [key, key, key])).toEqual(
      resolveCut(cutState, input.recorded, input.words, [key]),
    );
  });
});
