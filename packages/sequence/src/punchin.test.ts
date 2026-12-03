import { describe, expect, it } from "vitest";
import { apply, createSequence } from "./apply";
import { compileSequence } from "./compile";
import { fold } from "./history";
import { project } from "./project";
import { restoreEligibility, validateState } from "./validate";
import type {
  EditOperation,
  Generated,
  LogEntry,
  SequenceState,
  SourceWord,
  StoredPunchInOperation,
} from "./types";

const OP_ID = "11111111-2222-4333-8444-555555555555";

const WORDS: SourceWord[] = [
  { id: "w0", text: "alpha", start: 0.2, end: 0.6 },
  { id: "w1", text: "beta", start: 1.2, end: 1.6 },
  { id: "w2", text: "gamma", start: 3.2, end: 3.6 },
  { id: "w3", text: "delta", start: 5.2, end: 5.6 },
  { id: "w4", text: "echo", start: 7.2, end: 7.6 },
];

const HEARD_WORDS: SourceWord[] = [
  { id: "placeholder", text: "fixed", start: 0.1, end: 0.5 },
  { id: "placeholder", text: "words", start: 0.6, end: 1.0 },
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
    words: HEARD_WORDS.map((word) => ({ ...word })),
    coverSourceSeconds: 1.0,
    providerAssetId: "provider-sha",
    ...extra,
  };
}

function applied(state: SequenceState, op: EditOperation, opId = OP_ID): SequenceState {
  const result = apply(state, op, opId);
  if (!result.ok) throw new Error(`Unexpected refusal: ${result.message}`);
  return result.state;
}

describe("punchIn validation of one input state", () => {
  it("accepts one passage with removed ranges between targets", () => {
    const cut = apply(createSequence("seq", "src", 10), {
      kind: "cut",
      targets: [{ itemId: "seq:c0", inSeconds: 9, outSeconds: 10 }],
    }, OP_ID);
    if (!cut.ok) throw new Error(cut.message);
    void cut;
    const state = createSequence("seq", "src", 10);
    const middle = apply(state, {
      kind: "cut",
      targets: [{ itemId: "seq:c0", inSeconds: 4, outSeconds: 6 }],
    }, OP_ID);
    if (!middle.ok) throw new Error(middle.message);
    const removed = middle.state.items.find((item) => item.kind === "removed")!;
    const clipAfter = middle.state.items.find(
      (item) => item.kind === "clip" && item.inSeconds === 6,
    )!;
    const result = apply(middle.state, stored([
      { itemId: middle.state.items[0]!.id, inSeconds: 3, outSeconds: 4 },
      { itemId: clipAfter.id, inSeconds: 6, outSeconds: 7 },
    ]), OP_ID);
    expect(result.ok).toBe(true);
    void removed;
  });

  it("refuses two disjoint targets inside one clip with a kept fragment", () => {
    const state = createSequence("seq", "src", 10);
    const result = apply(state, stored([
      { itemId: "seq:c0", inSeconds: 1, outSeconds: 2 },
      { itemId: "seq:c0", inSeconds: 3, outSeconds: 4 },
    ]), OP_ID);
    expect(result).toEqual({
      ok: false,
      code: "invalid-operation",
      message: "A punch-in replaces one passage.",
    });
  });

  it("accepts adjacent targets inside one clip as one passage", () => {
    const state = createSequence("seq", "src", 10);
    const result = apply(state, stored([
      { itemId: "seq:c0", inSeconds: 1, outSeconds: 2 },
      { itemId: "seq:c0", inSeconds: 2, outSeconds: 3 },
    ]), OP_ID);
    expect(result.ok).toBe(true);
  });

  it("refuses a kept clip between targets", () => {
    const state: SequenceState = {
      sequenceId: "seq",
      sourceId: "src",
      sourceDurationSeconds: 10,
      items: [
        { kind: "clip", id: "a", inSeconds: 0, outSeconds: 4 },
        { kind: "clip", id: "b", inSeconds: 4, outSeconds: 6 },
        { kind: "clip", id: "c", inSeconds: 6, outSeconds: 10 },
      ],
      paragraphBreaks: [],
    };
    const result = apply(state, stored([
      { itemId: "a", inSeconds: 3, outSeconds: 4 },
      { itemId: "c", inSeconds: 6, outSeconds: 7 },
    ]), OP_ID);
    expect(result).toEqual({
      ok: false,
      code: "invalid-operation",
      message: "A punch-in replaces one passage.",
    });
  });

  it("refuses a gap between targets", () => {
    const state: SequenceState = {
      sequenceId: "seq",
      sourceId: "src",
      sourceDurationSeconds: 10,
      items: [
        { kind: "clip", id: "a", inSeconds: 0, outSeconds: 4 },
        { kind: "gap", id: "g", seconds: 1 },
        { kind: "clip", id: "c", inSeconds: 4, outSeconds: 10 },
      ],
      paragraphBreaks: [],
    };
    const result = apply(state, stored([
      { itemId: "a", inSeconds: 3, outSeconds: 4 },
      { itemId: "c", inSeconds: 4, outSeconds: 5 },
    ]), OP_ID);
    expect(result).toEqual({
      ok: false,
      code: "invalid-operation",
      message: "A punch-in replaces one passage.",
    });
  });

  it("refuses a generated item between targets", () => {
    const first = applied(createSequence("seq", "src", 10), stored([
      { itemId: "seq:c0", inSeconds: 1, outSeconds: 2 },
    ]));
    const generated = first.items.find((item) => item.kind === "generated")!;
    const clipAfter = first.items.find(
      (item) => item.kind === "clip" && item.inSeconds === 2,
    )!;
    const result = apply(first, stored([
      { itemId: first.items[0]!.id, inSeconds: 0, outSeconds: 1 },
      { itemId: clipAfter.id, inSeconds: 2, outSeconds: 3 },
    ]), "22222222-3333-4444-8555-666666666666");
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected a refusal");
    expect(result.message).toBe("A punch-in replaces one passage.");
    expect(generated.kind).toBe("generated");
  });

  it("sorts unsorted targets before applying", () => {
    const state = createSequence("seq", "src", 10);
    const middle = apply(state, {
      kind: "cut",
      targets: [{ itemId: "seq:c0", inSeconds: 4, outSeconds: 6 }],
    }, OP_ID);
    if (!middle.ok) throw new Error(middle.message);
    const clipBefore = middle.state.items[0]!;
    const clipAfter = middle.state.items[2]!;
    const result = apply(middle.state, stored([
      { itemId: clipAfter.id, inSeconds: 6, outSeconds: 7 },
      { itemId: clipBefore.id, inSeconds: 3, outSeconds: 4 },
    ]), OP_ID);
    expect(result.ok).toBe(true);
  });

  it("refuses a 30 s limit breach with limit-duration", () => {
    const state = createSequence("seq", "src", 60);
    const result = apply(state, stored([{ itemId: "seq:c0", inSeconds: 0, outSeconds: 31 }]), OP_ID);
    expect(result).toEqual({
      ok: false,
      code: "limit-duration",
      message: expect.stringContaining("30"),
    });
  });

  it("refuses a target outside its clip and a target on a gap", () => {
    const state = createSequence("seq", "src", 10);
    expect(
      apply(state, stored([{ itemId: "seq:c0", inSeconds: 9, outSeconds: 11 }]), OP_ID),
    ).toEqual({
      ok: false,
      code: "invalid-operation",
      message: expect.stringContaining("outside"),
    });
    const withGap = apply(state, { kind: "insertGap", at: null, seconds: 1 }, OP_ID);
    if (!withGap.ok) throw new Error(withGap.message);
    const gap = withGap.state.items.find((item) => item.kind === "gap")!;
    expect(apply(withGap.state, stored([{ itemId: gap.id }]), OP_ID)).toEqual({
      ok: false,
      code: "invalid-operation",
      message: expect.any(String),
    });
  });

  it("refuses a target on generated material", () => {
    const first = applied(createSequence("seq", "src", 10), stored([
      { itemId: "seq:c0", inSeconds: 1, outSeconds: 2 },
    ]));
    const generated = first.items.find((item) => item.kind === "generated")!;
    const result = apply(first, stored([
      { itemId: generated.id, inSeconds: 0, outSeconds: 0.5 },
    ]), "22222222-3333-4444-8555-666666666666");
    expect(result).toEqual({
      ok: false,
      code: "invalid-operation",
      message: "Punch in recorded speech only. Undo the earlier punch-in instead.",
    });
  });

  it("refuses a client op without the stored asset facts", () => {
    const state = createSequence("seq", "src", 10);
    const client = {
      kind: "punchIn",
      targets: [{ itemId: "seq:c0", inSeconds: 1, outSeconds: 2 }],
      assetId: "asset-sha",
      heardId: "heard-1",
      transcriptVersion: 1,
      heardSettingsHash: "settings-hash",
      text: "fixed words",
      cover: "auto",
    } as StoredPunchInOperation;
    expect(apply(state, client, OP_ID).ok).toBe(false);
  });
});

describe("punchIn result shape", () => {
  function punched(): SequenceState {
    return applied(createSequence("seq", "src", 10), stored([
      { itemId: "seq:c0", inSeconds: 1, outSeconds: 2 },
    ]));
  }

  it("gives deterministic ids, markers with punchInId, and the item before the first marker", () => {
    const state = punched();
    expect(state.items.map((item) => item.id)).toEqual([
      "seq:c0",
      `${OP_ID}:1`,
      `${OP_ID}:2`,
      `${OP_ID}:3`,
    ]);
    expect(state.items.map((item) => item.kind)).toEqual(["clip", "generated", "removed", "clip"]);
    const marker = state.items[2]!;
    expect(marker.kind).toBe("removed");
    if (marker.kind !== "removed") throw new Error("expected a removed marker");
    expect(marker.punchInId).toBe(OP_ID);
    expect(marker.inSeconds).toBe(1);
    expect(marker.outSeconds).toBe(2);
  });

  it("stores the cover source and asset facts on the generated item", () => {
    const state = punched();
    const item = state.items[1]!;
    expect(item.kind).toBe("generated");
    if (item.kind !== "generated") throw new Error("expected a generated item");
    expect(item.assetDurationSeconds).toBe(1.2);
    expect(item.inSeconds).toBe(0);
    expect(item.outSeconds).toBe(1.2);
    expect(item.coverSourceSeconds).toBe(1);
    expect(item.words.map((word) => word.id)).toEqual([`${OP_ID}:w1`, `${OP_ID}:w2`]);
  });

  it("covers a target at the clip start, at the clip end, and over the whole clip", () => {
    const state = createSequence("seq", "src", 10);
    const atStart = applied(state, stored([{ itemId: "seq:c0", inSeconds: 0, outSeconds: 1 }]));
    expect(atStart.items.map((item) => item.kind)).toEqual(["generated", "removed", "clip"]);
    const atEnd = applied(state, stored([{ itemId: "seq:c0", inSeconds: 9, outSeconds: 10 }]));
    expect(atEnd.items.map((item) => item.kind)).toEqual(["clip", "generated", "removed"]);
    const whole = applied(state, stored([{ itemId: "seq:c0", inSeconds: 0, outSeconds: 10 }]));
    expect(whole.items.map((item) => item.kind)).toEqual(["generated", "removed"]);
  });

  it("places a second punch-in next to the first", () => {
    const first = punched();
    const clipAfter = first.items.find((item) => item.kind === "clip" && item.inSeconds === 2)!;
    const second = applied(first, stored([
      { itemId: clipAfter.id, inSeconds: 2, outSeconds: 3 },
    ]), "22222222-3333-4444-8555-666666666666");
    const generated = second.items.filter((item) => item.kind === "generated");
    expect(generated).toHaveLength(2);
    expect(validateState(second)).toBeNull();
  });
});

describe("validateState coverage invariant", () => {
  it("accepts clips with punch-in markers and generated material", () => {
    const state: SequenceState = {
      sequenceId: "seq",
      sourceId: "src",
      sourceDurationSeconds: 10,
      items: [
        { kind: "clip", id: "a", inSeconds: 0, outSeconds: 1 },
        {
          kind: "generated", id: "g", assetId: "sha", assetDurationSeconds: 1.2,
          inSeconds: 0, outSeconds: 1.2, punchInId: OP_ID, words: [], text: "fixed",
          cover: "auto", coverSourceSeconds: 1,
        } satisfies Generated,
        { kind: "removed", id: "r", inSeconds: 1, outSeconds: 2, punchInId: OP_ID },
        { kind: "clip", id: "b", inSeconds: 2, outSeconds: 10 },
      ],
      paragraphBreaks: [],
    };
    expect(validateState(state)).toBeNull();
  });

  it("refuses a gap in the source coverage", () => {
    const state: SequenceState = {
      sequenceId: "seq",
      sourceId: "src",
      sourceDurationSeconds: 10,
      items: [
        { kind: "clip", id: "a", inSeconds: 0, outSeconds: 1 },
        { kind: "clip", id: "b", inSeconds: 2, outSeconds: 10 },
      ],
      paragraphBreaks: [],
    };
    expect(validateState(state)).toBe("Clips and removed ranges must cover the source exactly once.");
  });

  it("refuses a generated item outside its asset and a word outside the asset", () => {
    const base: Generated = {
      kind: "generated", id: "g", assetId: "sha", assetDurationSeconds: 1.2,
      inSeconds: 0, outSeconds: 1.2, punchInId: OP_ID,
      words: [{ id: `${OP_ID}:w1`, text: "fixed", start: 0.1, end: 0.5 }],
      text: "fixed", cover: "auto", coverSourceSeconds: 1,
    };
    const over = (item: Generated): SequenceState => ({
      sequenceId: "seq", sourceId: "src", sourceDurationSeconds: 10,
      items: [
        { kind: "clip", id: "a", inSeconds: 0, outSeconds: 10 },
        item,
      ],
      paragraphBreaks: [],
    });
    expect(validateState(over({ ...base, outSeconds: 2 }))).toContain("outside its asset");
    expect(validateState(over({
      ...base,
      words: [{ id: `${OP_ID}:w1`, text: "fixed", start: 0.1, end: 2 }],
    }))).toContain("outside its asset");
    expect(validateState(over({ ...base, assetId: " " }))).toContain("needs an asset");
  });

  it("accepts a moved state that keeps the source coverage", () => {
    const state: SequenceState = {
      sequenceId: "seq",
      sourceId: "src",
      sourceDurationSeconds: 4,
      items: [
        { kind: "clip", id: "b", inSeconds: 2, outSeconds: 4 },
        { kind: "clip", id: "a", inSeconds: 0, outSeconds: 2 },
      ],
      paragraphBreaks: [],
    };
    expect(validateState(state)).toBeNull();
  });

  it("refuses playback-adjacent targets with kept source material between them", () => {
    const state: SequenceState = {
      sequenceId: "seq",
      sourceId: "src",
      sourceDurationSeconds: 6,
      items: [
        { kind: "clip", id: "a", inSeconds: 0, outSeconds: 2 },
        { kind: "clip", id: "b", inSeconds: 4, outSeconds: 6 },
        { kind: "clip", id: "c", inSeconds: 2, outSeconds: 4 },
      ],
      paragraphBreaks: [],
    };
    const result = apply(state, stored([
      { itemId: "a", inSeconds: 0, outSeconds: 2 },
      { itemId: "b", inSeconds: 4, outSeconds: 6 },
    ]), OP_ID);
    expect(result).toEqual({
      ok: false,
      code: "invalid-operation",
      message: "A punch-in replaces one passage.",
    });
  });
});

describe("restoreEligibility shared by restore and swap", () => {
  function replaced(): SequenceState {
    return applied(createSequence("seq", "src", 10), stored([
      { itemId: "seq:c0", inSeconds: 1, outSeconds: 2 },
    ]));
  }

  it("refuses restore and swap.restore while the generated item remains", () => {
    const state = replaced();
    const marker = state.items.find((item) => item.kind === "removed")!;
    expect(restoreEligibility(state, [{ itemId: marker.id }])).toBe(
      "This range is replaced by a generated clip. Undo the punch-in to restore it.",
    );
    const restore = apply(state, { kind: "restore", targets: [{ itemId: marker.id }] }, OP_ID);
    expect(restore).toEqual({
      ok: false,
      code: "invalid-operation",
      message: "This range is replaced by a generated clip. Undo the punch-in to restore it.",
    });
    const swap = apply(state, {
      kind: "swap",
      restore: [{ itemId: marker.id }],
      cut: [],
    }, OP_ID);
    expect(swap).toEqual({
      ok: false,
      code: "invalid-operation",
      message: "This range is replaced by a generated clip. Undo the punch-in to restore it.",
    });
  });

  it("allows restore after the last generated part is cut", () => {
    const state = replaced();
    const generated = state.items.find((item) => item.kind === "generated")!;
    const cut = applied(state, { kind: "cut", targets: [{ itemId: generated.id }] });
    expect(cut.items.some((item) => item.kind === "generated")).toBe(false);
    const marker = cut.items.find((item) => item.kind === "removed")!;
    expect(restoreEligibility(cut, [{ itemId: marker.id }])).toBeNull();
    const restore = apply(cut, { kind: "restore", targets: [{ itemId: marker.id }] }, OP_ID);
    expect(restore.ok).toBe(true);
    if (restore.ok) {
      expect(restore.state.items.every((item) => item.kind === "clip")).toBe(true);
    }
  });
});

describe("compile with identity, cover and offset", () => {
  it("emits the generated piece with identity, resolved cover and offset", () => {
    const state: SequenceState = {
      sequenceId: "seq", sourceId: "src", sourceDurationSeconds: 10,
      items: [
        { kind: "clip", id: "a", inSeconds: 0, outSeconds: 1 },
        {
          kind: "generated", id: "g", assetId: "asset-sha", assetDurationSeconds: 1.25,
          inSeconds: 0.25, outSeconds: 1.0, punchInId: OP_ID,
          words: [{ id: `${OP_ID}:w1`, text: "fixed", start: 0.1, end: 0.5 }],
          text: "fixed", cover: "keep-picture", coverSourceSeconds: 0.5,
        },
        { kind: "removed", id: "r", inSeconds: 1, outSeconds: 2, punchInId: OP_ID },
        { kind: "clip", id: "b", inSeconds: 2, outSeconds: 3 },
      ],
      paragraphBreaks: [],
    };
    const items = compileSequence(state, {
      coverFor: (item) => ({
        kind: "source-video",
        sourceSeconds: item.coverSourceSeconds + item.inSeconds,
        mute: true,
        freezeLastFrame: true,
      }),
    });
    expect(items).toEqual([
      { kind: "video", startSeconds: 0, endSeconds: 1 },
      {
        kind: "generated", itemId: "g", assetId: "asset-sha",
        inSeconds: 0.25, durationSeconds: 0.75, visualOffsetSeconds: 0.25,
        cover: { kind: "source-video", sourceSeconds: 0.75, mute: true, freezeLastFrame: true },
      },
      { kind: "video", startSeconds: 2, endSeconds: 3 },
    ]);
  });

  it("falls back to a text card without coverFor", () => {
    const state: SequenceState = {
      sequenceId: "seq", sourceId: "src", sourceDurationSeconds: 10,
      items: [
        {
          kind: "generated", id: "g", assetId: "asset-sha", assetDurationSeconds: 1.2,
          inSeconds: 0, outSeconds: 1.2, punchInId: OP_ID, words: [],
          text: "fixed", cover: "auto", coverSourceSeconds: 1,
        },
      ],
      paragraphBreaks: [],
    };
    expect(compileSequence(state)).toEqual([
      {
        kind: "generated", itemId: "g", assetId: "asset-sha",
        inSeconds: 0, durationSeconds: 1.2, visualOffsetSeconds: 0,
        cover: { kind: "text-card", text: "fixed" },
      },
    ]);
  });
});

describe("projection with generated words", () => {
  it("projects midpoints with item-scoped keys and asset-local times", () => {
    const state: SequenceState = {
      sequenceId: "seq", sourceId: "src", sourceDurationSeconds: 10,
      items: [
        { kind: "clip", id: "a", inSeconds: 0, outSeconds: 2 },
        {
          kind: "generated", id: "g", assetId: "asset-sha", assetDurationSeconds: 1.2,
          inSeconds: 0.2, outSeconds: 1.0, punchInId: OP_ID,
          words: [
            { id: `${OP_ID}:w1`, text: "fixed", start: 0.1, end: 0.3 },
            { id: `${OP_ID}:w2`, text: "words", start: 0.3, end: 0.5 },
            { id: `${OP_ID}:w3`, text: "late", start: 1.0, end: 1.2 },
          ],
          text: "fixed words late", cover: "auto", coverSourceSeconds: 0,
        },
        { kind: "removed", id: "r", inSeconds: 2, outSeconds: 3, punchInId: OP_ID },
        { kind: "clip", id: "b", inSeconds: 3, outSeconds: 10 },
      ],
      paragraphBreaks: [],
    };
    const view = project(state, WORDS);
    const generated = view.filter((entry) => entry.origin === "generated");
    expect(generated.map((entry) => entry.key)).toEqual([
      `${OP_ID}:w1@g`,
      `${OP_ID}:w2@g`,
    ]);
    expect(generated[0]).toEqual(expect.objectContaining({
      state: "kept",
      itemId: "g",
      start: 0.1,
      end: 0.3,
    }));
    expect(view.findIndex((entry) => entry.key === `${OP_ID}:w1@g`)).toBeGreaterThan(
      view.findIndex((entry) => entry.key === "w1@a"),
    );
    expect(view.filter((entry) => entry.origin === "generated").every((entry) => !entry.paragraphStart)).toBe(true);
  });

  it("gives a split-boundary word to the later part", () => {
    const first: SequenceState = {
      sequenceId: "seq", sourceId: "src", sourceDurationSeconds: 10,
      items: [
        {
          kind: "generated", id: "g", assetId: "asset-sha", assetDurationSeconds: 1.2,
          inSeconds: 0, outSeconds: 0.5, punchInId: OP_ID,
          words: [{ id: `${OP_ID}:w1`, text: "fixed", start: 0.4, end: 0.6 }],
          text: "fixed", cover: "auto", coverSourceSeconds: 0,
        },
        {
          kind: "generated", id: "g2", assetId: "asset-sha", assetDurationSeconds: 1.2,
          inSeconds: 0.5, outSeconds: 1.2, punchInId: OP_ID,
          words: [{ id: `${OP_ID}:w1`, text: "fixed", start: 0.4, end: 0.6 }],
          text: "fixed", cover: "auto", coverSourceSeconds: 0,
        },
        { kind: "clip", id: "a", inSeconds: 0, outSeconds: 10 },
      ],
      paragraphBreaks: [],
    };
    const view = project(first, []);
    expect(view.map((entry) => entry.key)).toEqual([`${OP_ID}:w1@g2`]);
  });
});

describe("history with a punch-in", () => {
  it("folds a stored operation without a store read and restores exact state on undo", () => {
    const initial = createSequence("seq", "src", 10);
    const op = stored([{ itemId: "seq:c0", inSeconds: 1, outSeconds: 2 }]);
    const log: LogEntry[] = [{ seq: 1, opId: OP_ID, op, label: 'punch in "fixed words"' }];
    const view = fold(initial, log, apply);
    const direct = applied(initial, op);
    expect(view.state).toEqual(direct);
    expect(view.undo).toEqual({ label: 'punch in "fixed words"' });
    const undone = fold(initial, [...log, { seq: 2, opId: "undo-1", op: { kind: "undo" }, label: null }], apply);
    expect(undone.state).toEqual(initial);
    expect(undone.redo).toEqual({ label: 'punch in "fixed words"' });
    const redone = fold(initial, [
      ...log,
      { seq: 2, opId: "undo-1", op: { kind: "undo" }, label: null },
      { seq: 3, opId: "redo-1", op: { kind: "redo" }, label: null },
    ], apply);
    expect(redone.state).toEqual(direct);
  });

  it("refuses a paragraph break inside a replaced marker but allows one at its edge", () => {
    const state = applied(createSequence("seq", "src", 10), stored([
      { itemId: "seq:c0", inSeconds: 1, outSeconds: 2 },
    ]));
    expect(apply(state, { kind: "setParagraphBreak", atSeconds: 1.5, on: true }, OP_ID)).toEqual({
      ok: false,
      code: "invalid-operation",
      message: "A paragraph break cannot split a generated replacement.",
    });
    const edge = apply(state, { kind: "setParagraphBreak", atSeconds: 1, on: true }, OP_ID);
    expect(edge.ok).toBe(true);
  });
});
