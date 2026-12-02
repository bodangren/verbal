import { describe, expect, it } from "vitest";
import { apply } from "./apply";
import { compileSequence } from "./compile";
import { project } from "./project";
import { gapPointAfterWord, resolveCut, resolveMove } from "./select";
import type {
  Generated,
  SequenceState,
  SourceWord,
  StoredPunchInOperation,
} from "./types";

const OP_ID = "11111111-2222-4333-8444-555555555555";
const OP_2 = "22222222-3333-4444-8555-666666666666";

const WORDS: SourceWord[] = [
  { id: "w0", text: "alpha", start: 0.2, end: 0.6 },
  { id: "w1", text: "beta", start: 1.2, end: 1.6 },
];

function stored(
  targets: StoredPunchInOperation["targets"],
  extra?: Partial<StoredPunchInOperation>,
): StoredPunchInOperation {
  return {
    kind: "punchIn",
    targets,
    assetId: "asset-sha",
    heardId: "heard-1",
    transcriptVersion: 1,
    heardSettingsHash: "settings-hash",
    text: "fixed words",
    cover: "auto",
    assetDurationSeconds: 1.2,
    words: [
      { id: "x", text: "fixed", start: 0.1, end: 0.5 },
      { id: "x", text: "words", start: 0.6, end: 1.0 },
    ],
    coverSourceSeconds: 1,
    providerAssetId: "provider-sha",
    ...extra,
  };
}

function punched(): SequenceState {
  const initial: SequenceState = {
    sequenceId: "seq",
    sourceId: "src",
    sourceDurationSeconds: 10,
    items: [{ kind: "clip", id: "a", inSeconds: 0, outSeconds: 10 }],
    paragraphBreaks: [],
  };
  const result = apply(initial, stored([{ itemId: "a", inSeconds: 1, outSeconds: 2 }]), OP_ID);
  if (!result.ok) throw new Error(result.message);
  return result.state;
}

describe("cut over generated material", () => {
  it("splits a generated item and keeps asset-local words and coherent offsets", () => {
    const state = punched();
    const generated = state.items.find((item) => item.kind === "generated")!;
    const result = apply(state, {
      kind: "cut",
      targets: [{ itemId: generated.id, inSeconds: 0.4, outSeconds: 0.6 }],
    }, OP_2);
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("expected ok");
    const pieces = result.state.items.filter((item) => item.kind === "generated");
    expect(pieces).toHaveLength(2);
    expect(pieces[0]).toEqual(expect.objectContaining({ inSeconds: 0, outSeconds: 0.4 }));
    expect(pieces[1]).toEqual(expect.objectContaining({ inSeconds: 0.6, outSeconds: 1.2 }));
    for (const piece of pieces) {
      expect(piece.kind).toBe("generated");
      if (piece.kind !== "generated") continue;
      expect(piece.words).toHaveLength(2);
      expect(piece.coverSourceSeconds).toBe(1);
    }
    const compiled = compileSequence(result.state);
    const generatedPieces = compiled.filter((item) => item.kind === "generated");
    expect(generatedPieces).toEqual([
      expect.objectContaining({ inSeconds: 0, visualOffsetSeconds: 0 }),
      expect.objectContaining({ inSeconds: 0.6, visualOffsetSeconds: 0.6 }),
    ]);
    const view = project(result.state, WORDS);
    const keys = view.filter((entry) => entry.origin === "generated").map((entry) => entry.key);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it("deletes a whole generated item and leaves its markers removed", () => {
    const state = punched();
    const generated = state.items.find((item) => item.kind === "generated")!;
    const result = apply(state, { kind: "cut", targets: [{ itemId: generated.id }] }, OP_2);
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("expected ok");
    expect(result.state.items.some((item) => item.kind === "generated")).toBe(false);
    const marker = result.state.items.find((item) => item.kind === "removed")!;
    expect(marker.kind).toBe("removed");
    if (marker.kind !== "removed") throw new Error("expected a marker");
    expect(marker.punchInId).toBe(OP_ID);
  });
});

describe("move and swap over generated material", () => {
  it("moves a generated item only as a whole with its cover source", () => {
    const state = punched();
    const generated = state.items.find((item) => item.kind === "generated")!;
    const ranged = apply(state, {
      kind: "move",
      targets: [{ itemId: generated.id, inSeconds: 0, outSeconds: 0.5 }],
      to: null,
    }, OP_2);
    expect(ranged).toEqual({
      ok: false,
      code: "invalid-operation",
      message: "Move a generated clip as a whole.",
    });
    const whole = apply(state, {
      kind: "move",
      targets: [{ itemId: generated.id }],
      to: null,
    }, OP_2);
    expect(whole.ok).toBe(true);
    if (!whole.ok) throw new Error("expected ok");
    expect(whole.state.items.at(-1)).toEqual(expect.objectContaining({
      kind: "generated",
      coverSourceSeconds: 1,
    }));
  });

  it("refuses a move point inside a generated item", () => {
    const state = punched();
    const generated = state.items.find((item) => item.kind === "generated")!;
    const clip = state.items.find((item) => item.kind === "clip")!;
    const result = apply(state, {
      kind: "move",
      targets: [{ itemId: clip.id, inSeconds: 0, outSeconds: 1 }],
      to: { itemId: generated.id, atSeconds: 0.5 },
    }, OP_2);
    expect(result).toEqual({
      ok: false,
      code: "invalid-operation",
      message: "A move point cannot sit inside a generated clip.",
    });
    const before = apply(state, {
      kind: "insertGap",
      at: { itemId: generated.id },
      seconds: 0.5,
    }, OP_2);
    expect(before.ok).toBe(true);
  });

  it("swap refuses a generated target but checks its restore list", () => {
    const state = punched();
    const generated = state.items.find((item) => item.kind === "generated")!;
    expect(apply(state, {
      kind: "swap",
      restore: [],
      cut: [{ itemId: generated.id, inSeconds: 0, outSeconds: 0.5 }],
    }, OP_2)).toEqual({
      ok: false,
      code: "invalid-operation",
      message: "A Swap changes recorded attempts only.",
    });
    expect(apply(state, {
      kind: "swap",
      restore: [{ itemId: generated.id }],
      cut: [],
    }, OP_2)).toEqual({
      ok: false,
      code: "invalid-operation",
      message: "A Swap changes recorded attempts only.",
    });
  });
});

describe("selection over generated material", () => {
  it("selects generated words for cut and moves them as a whole", () => {
    const state = punched();
    const view = project(state, WORDS);
    const keys = view.filter((entry) => entry.origin === "generated").map((entry) => entry.key);
    expect(keys.length).toBeGreaterThan(0);
    const cut = resolveCut(state, view, WORDS, keys);
    expect(Array.isArray(cut)).toBe(true);
    if (!Array.isArray(cut)) throw new Error("expected targets");
    expect(cut.length).toBeGreaterThan(0);
    const move = resolveMove(state, view, WORDS, keys);
    expect(move).toEqual([{ itemId: view.find((entry) => entry.origin === "generated")!.itemId }]);
  });

  it("resolves a gap point after a generated word to the next item", () => {
    const state = punched();
    const view = project(state, WORDS);
    const key = view.find((entry) => entry.origin === "generated")!.key;
    const point = gapPointAfterWord(state, view, key);
    expect(point).toEqual({
      ok: true,
      point: expect.objectContaining({ itemId: expect.any(String) }),
    });
  });
});

describe("two generated items adjacent", () => {
  it("keeps two adjacent generated items distinct in compile and projection", () => {
    const first: SequenceState = {
      sequenceId: "seq", sourceId: "src", sourceDurationSeconds: 10,
      items: [
        { kind: "clip", id: "a", inSeconds: 0, outSeconds: 10 },
        {
          kind: "generated", id: "g1", assetId: "asset-1", assetDurationSeconds: 1,
          inSeconds: 0, outSeconds: 1, punchInId: OP_ID,
          words: [{ id: `${OP_ID}:w1`, text: "one", start: 0.1, end: 0.5 }],
          text: "one", cover: "auto", coverSourceSeconds: 0,
        } satisfies Generated,
        {
          kind: "generated", id: "g2", assetId: "asset-2", assetDurationSeconds: 2,
          inSeconds: 0, outSeconds: 2, punchInId: OP_2,
          words: [{ id: `${OP_2}:w1`, text: "two", start: 0.2, end: 0.6 }],
          text: "two", cover: "keep-picture", coverSourceSeconds: 3,
        } satisfies Generated,
      ],
      paragraphBreaks: [],
    };
    const compiled = compileSequence(first);
    const generatedCompiled = compiled.filter((item) => item.kind === "generated");
    expect(generatedCompiled.map((item) => item.itemId)).toEqual(["g1", "g2"]);
    const view = project(first, []);
    expect(view.map((entry) => entry.key)).toEqual([`${OP_ID}:w1@g1`, `${OP_2}:w1@g2`]);
  });
});
