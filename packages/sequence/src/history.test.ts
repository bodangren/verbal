/**
 * Phase 3 (Edit Inspector, FR4, F6-F7, F10): the PLANNED API that Green implements.
 *
 * In `packages/sequence/src/types.ts`:
 *   InspectorPresentation = { label: string; atSeconds: number | null;
 *                             direction?: "earlier" | "later"; cleanupWordCount?: number }
 *   LogEntry gains `revision?: number` (the sequence-local revision, set by the database mapper)
 *   and `inspector?: InspectorPresentation` (server-only, read from `payload_json`).
 *   HistoryEntry = { seq: number; label: string; atSeconds: number | null;
 *                    state: "current" | "past" | "redo" }
 *   JumpRequest = { opId: string; sequenceId: string; expectedRevision: number; targetSeq: number }
 *   `jump` is never an `Operation`; it has its own request type.
 *
 * In `packages/sequence/src/history.ts`:
 *   HISTORY_LIMIT = 20
 *   inspectorLabel({ op, words, direction?, cleanupWordCount?, storedLabel }): string
 *     Deleted “…”, Restored “…”, Moved “…” Earlier|Later, Inserted 1.0 s Silence,
 *     Split Paragraph, Removed N Cleanup Words; a card cut, swap or punch-in keeps its stored
 *     label; an edit with no affected words falls back to the stored label, then the kind.
 *   historyEntries(log, limit = HISTORY_LIMIT): HistoryEntry[]
 *     The newest `limit` edits of the branch (effective stack, then the reversed redo stack),
 *     newest first, undo and redo rows excluded. The top effective edit is "current";
 *     later branch entries are "redo"; earlier ones are "past". No row is current when the
 *     cursor is before the first edit or precedes the visible rows.
 *   planJump(log, targetSeq, limit = HISTORY_LIMIT):
 *     { ok: true; steps: ("undo" | "redo")[] } | Refusal
 *     Steps move the cursor to the state right after the named edit; [] for the current edit;
 *     a refusal (`invalid-operation`) for an unknown, undo/redo, or nonvisible target.
 *
 * In `packages/sequence/src/validate.ts`:
 *   validateJumpRequest(value): { ok: true; request: JumpRequest } | Refusal
 */
import { describe, expect, it } from "vitest";

import type { ApplyEdit } from "./history";
import {
  HISTORY_LIMIT,
  checkRedo,
  checkUndo,
  fold,
  historyEntries,
  inspectorLabel,
  planJump,
} from "./history";
import type { EditOperation, InspectorPresentation, LogEntry, SequenceState } from "./types";

/** A state whose items record each applied edit's `opId`, in order. */
function baseState(): SequenceState {
  return {
    sequenceId: "seq_1",
    sourceId: "src_1",
    sourceDurationSeconds: 10,
    items: [],
    paragraphBreaks: [],
  };
}

const cut = (itemId: string): EditOperation => ({
  kind: "cut",
  targets: [{ itemId, inSeconds: 0, outSeconds: 1 }],
});

const insertion = (seconds: number): EditOperation => ({ kind: "insertGap", at: null, seconds });

const fakeApply: ApplyEdit = (state, op, opId) => {
  if (op.kind === "insertGap" && op.seconds > 60) {
    return { ok: false, code: "invalid-operation", message: "The gap is too long." };
  }
  return {
    ok: true,
    state: {
      ...state,
      items: [...state.items, { kind: "clip", id: opId, inSeconds: 0, outSeconds: 1 }],
    },
  };
};

function edit(seq: number, opId: string, op: EditOperation, label: string | null = null): LogEntry {
  return { seq, opId, op, label };
}

function undo(seq: number): LogEntry {
  return { seq, opId: `undo_${seq}`, op: { kind: "undo" }, label: null };
}

function redo(seq: number): LogEntry {
  return { seq, opId: `redo_${seq}`, op: { kind: "redo" }, label: null };
}

function appliedIds(state: SequenceState): string[] {
  return state.items.map((item) => item.id);
}

describe("fold", () => {
  it("returns the initial state for an empty log", () => {
    const initial = baseState();
    const view = fold(initial, [], fakeApply);
    expect(view.state).toEqual(initial);
    expect(view.undo).toBeNull();
    expect(view.redo).toBeNull();
  });

  it("replays edits in log order with their own opIds", () => {
    const log = [edit(1, "op_a", cut("clip_1")), edit(2, "op_b", insertion(1))];
    const view = fold(baseState(), log, fakeApply);
    expect(appliedIds(view.state)).toEqual(["op_a", "op_b"]);
    expect(view.undo).toEqual({ label: "insertGap" });
    expect(view.redo).toBeNull();
  });

  it("uses the entry label when present", () => {
    const log = [edit(1, "op_a", cut("clip_1"), 'cut "very"')];
    const view = fold(baseState(), log, fakeApply);
    expect(view.undo).toEqual({ label: 'cut "very"' });
  });

  it("removes the newest edit on undo and offers it for redo", () => {
    const log = [edit(1, "op_a", cut("clip_1")), edit(2, "op_b", insertion(1)), undo(3)];
    const view = fold(baseState(), log, fakeApply);
    expect(appliedIds(view.state)).toEqual(["op_a"]);
    expect(view.undo).toEqual({ label: "cut" });
    expect(view.redo).toEqual({ label: "insertGap" });
  });

  it("restores an undone edit on redo", () => {
    const log = [
      edit(1, "op_a", cut("clip_1")),
      edit(2, "op_b", insertion(1)),
      undo(3),
      redo(4),
    ];
    const view = fold(baseState(), log, fakeApply);
    expect(appliedIds(view.state)).toEqual(["op_a", "op_b"]);
    expect(view.undo).toEqual({ label: "insertGap" });
    expect(view.redo).toBeNull();
  });

  it("clears the redo stack when a new edit follows an undo", () => {
    const log = [
      edit(1, "op_a", cut("clip_1")),
      edit(2, "op_b", insertion(1)),
      undo(3),
      edit(4, "op_c", insertion(2)),
    ];
    const view = fold(baseState(), log, fakeApply);
    expect(appliedIds(view.state)).toEqual(["op_a", "op_c"]);
    expect(view.undo).toEqual({ label: "insertGap" });
    expect(view.redo).toBeNull();
  });

  it("walks multiple undos and redos in order", () => {
    const log = [
      edit(1, "op_a", cut("clip_1")),
      edit(2, "op_b", insertion(1)),
      edit(3, "op_c", insertion(2)),
      undo(4),
      undo(5),
    ];
    const view = fold(baseState(), log, fakeApply);
    expect(appliedIds(view.state)).toEqual(["op_a"]);
    expect(view.undo).toEqual({ label: "cut" });
    expect(view.redo).toEqual({ label: "insertGap" });

    const redone = fold(baseState(), [...log, redo(6)], fakeApply);
    expect(appliedIds(redone.state)).toEqual(["op_a", "op_b"]);
    expect(redone.undo).toEqual({ label: "insertGap" });
    expect(redone.redo).toEqual({ label: "insertGap" });

    const allRedone = fold(baseState(), [...log, redo(6), redo(7)], fakeApply);
    expect(appliedIds(allRedone.state)).toEqual(["op_a", "op_b", "op_c"]);
    expect(allRedone.undo).toEqual({ label: "insertGap" });
    expect(allRedone.redo).toBeNull();
  });

  it("gives a deep-equal state for the same log twice", () => {
    const log = [
      edit(1, "op_a", cut("clip_1")),
      edit(2, "op_b", insertion(1)),
      undo(3),
      edit(4, "op_c", insertion(2)),
    ];
    const first = fold(baseState(), log, fakeApply);
    const second = fold(baseState(), log, fakeApply);
    expect(second.state).toEqual(first.state);
    expect(second.undo).toEqual(first.undo);
    expect(second.redo).toEqual(first.redo);
  });

  it("does not change the initial state or the log", () => {
    const initial = baseState();
    const snapshot = structuredClone(initial);
    const log = [edit(1, "op_a", cut("clip_1"))];
    fold(initial, log, fakeApply);
    expect(initial).toEqual(snapshot);
    expect(log).toHaveLength(1);
  });

  it("throws on an undo with an empty stack", () => {
    expect(() => fold(baseState(), [undo(1)], fakeApply)).toThrow(/seq 1/);
  });

  it("throws on a redo with an empty redo stack", () => {
    const log = [edit(1, "op_a", cut("clip_1")), undo(2), redo(3), redo(4)];
    expect(() => fold(baseState(), log, fakeApply)).toThrow(/seq 4/);
  });

  it("throws on a replayed edit that the apply function refuses, naming the seq", () => {
    const log = [edit(1, "op_a", cut("clip_1")), edit(2, "op_b", insertion(61))];
    expect(() => fold(baseState(), log, fakeApply)).toThrow(/seq 2/);
  });
});

describe("checkUndo", () => {
  it("refuses with nothing-to-undo on an empty log", () => {
    const result = checkUndo([]);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("nothing-to-undo");
  });

  it("targets the newest effective edit", () => {
    const log = [edit(1, "op_a", cut("clip_1")), edit(7, "op_b", insertion(1))];
    expect(checkUndo(log)).toEqual({ ok: true, targetSeq: 7, label: "insertGap" });
  });

  it("skips undone edits", () => {
    const log = [edit(1, "op_a", cut("clip_1")), edit(5, "op_b", insertion(1)), undo(6)];
    expect(checkUndo(log)).toEqual({ ok: true, targetSeq: 1, label: "cut" });
  });

  it("refuses when every edit is undone", () => {
    const log = [edit(1, "op_a", cut("clip_1")), undo(2)];
    const result = checkUndo(log);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("nothing-to-undo");
  });

  it("throws on a corrupt log", () => {
    expect(() => checkUndo([undo(1)])).toThrow(/seq 1/);
  });
});

describe("checkRedo", () => {
  it("refuses with nothing-to-redo when no edit is undone", () => {
    const result = checkRedo([edit(1, "op_a", cut("clip_1"))]);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("nothing-to-redo");
  });

  it("targets the newest undone edit", () => {
    const log = [
      edit(1, "op_a", cut("clip_1")),
      edit(2, "op_b", insertion(1)),
      undo(3),
      undo(4),
      redo(5),
    ];
    expect(checkRedo(log)).toEqual({ ok: true, targetSeq: 2, label: "insertGap" });
  });

  it("clears the target when a new edit follows an undo", () => {
    const log = [
      edit(1, "op_a", cut("clip_1")),
      undo(2),
      edit(3, "op_b", insertion(1)),
    ];
    const result = checkRedo(log);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("nothing-to-redo");
  });

  it("throws on a corrupt log", () => {
    expect(() => checkRedo([redo(1)])).toThrow(/seq 1/);
  });
});

describe("inspectorLabel", () => {
  const cutOp: EditOperation = { kind: "cut", targets: [{ itemId: "c0", inSeconds: 0, outSeconds: 1 }] };

  it("names a cut Deleted with the quoted words", () => {
    expect(inspectorLabel({ op: cutOp, words: ["alpha", "beta"], storedLabel: 'cut "alpha beta"' })).toBe(
      "Deleted “alpha beta”",
    );
  });

  it("shows three words and an ellipsis for a longer cut", () => {
    expect(
      inspectorLabel({ op: cutOp, words: ["alpha", "beta", "gamma", "delta", "epsilon"], storedLabel: null }),
    ).toBe("Deleted “alpha beta gamma …”");
  });

  it("joins Thai words without a space and keeps a space between mixed scripts", () => {
    expect(inspectorLabel({ op: cutOp, words: ["สวัสดี", "ครับ"], storedLabel: null })).toBe("Deleted “สวัสดีครับ”");
    expect(inspectorLabel({ op: cutOp, words: ["alpha", "สวัสดี"], storedLabel: null })).toBe(
      "Deleted “alpha สวัสดี”",
    );
  });

  it("names a restore Restored", () => {
    const op: EditOperation = { kind: "restore", targets: [{ itemId: "r0" }] };
    expect(inspectorLabel({ op, words: ["beta"], storedLabel: 'restore "beta"' })).toBe("Restored “beta”");
  });

  it("names a move with the direction word", () => {
    const op: EditOperation = { kind: "move", targets: [{ itemId: "c0" }], to: null };
    expect(inspectorLabel({ op, words: ["alpha", "beta"], direction: "earlier", storedLabel: null })).toBe(
      "Moved “alpha beta” Earlier",
    );
    expect(inspectorLabel({ op, words: ["alpha"], direction: "later", storedLabel: null })).toBe(
      "Moved “alpha” Later",
    );
  });

  it("names a move without a direction word when the display order did not change", () => {
    const op: EditOperation = { kind: "move", targets: [{ itemId: "c0" }], to: null };
    expect(inspectorLabel({ op, words: ["alpha"], storedLabel: null })).toBe("Moved “alpha”");
  });

  it("names a gap insert with one decimal", () => {
    expect(inspectorLabel({ op: insertion(1), words: [], storedLabel: null })).toBe("Inserted 1.0 s Silence");
    expect(inspectorLabel({ op: insertion(2.5), words: [], storedLabel: null })).toBe("Inserted 2.5 s Silence");
  });

  it("names a paragraph split", () => {
    const op: EditOperation = { kind: "setParagraphBreak", atSeconds: 2, on: true };
    expect(inspectorLabel({ op, words: [], storedLabel: "split paragraph" })).toBe("Split Paragraph");
  });

  it("names a cleanup cut by its verified word count, not by its words", () => {
    const op: EditOperation = {
      kind: "cut",
      targets: [{ itemId: "c0", inSeconds: 0, outSeconds: 1 }],
      cleanup: { transcriptVersion: 1, proposalIds: ["p1", "p2"] },
    };
    expect(inspectorLabel({ op, words: ["um", "uh"], cleanupWordCount: 14, storedLabel: 'cut "um uh"' })).toBe(
      "Removed 14 Cleanup Words",
    );
  });

  it("keeps the stored name of a script card, a swap and a punch-in", () => {
    const card = { takeId: "t1", scriptRevision: "r1", beatId: "b2" };
    const cardCut: EditOperation = { kind: "cut", targets: [], card };
    expect(inspectorLabel({ op: cardCut, words: ["alpha"], storedLabel: "Cut beat 3" })).toBe("Cut beat 3");
    const swap: EditOperation = { kind: "swap", restore: [], cut: [], card };
    expect(inspectorLabel({ op: swap, words: ["alpha"], storedLabel: "Swap beat 3" })).toBe("Swap beat 3");
    const punch: EditOperation = {
      kind: "punchIn",
      targets: [],
      assetId: "a",
      heardId: "h",
      transcriptVersion: 1,
      heardSettingsHash: "s",
      text: "hello there",
      cover: "auto",
    };
    expect(inspectorLabel({ op: punch, words: ["alpha"], storedLabel: 'punch in "hello there"' })).toBe(
      'punch in "hello there"',
    );
  });

  it("falls back to the stored label, then the kind, when no word is known", () => {
    expect(inspectorLabel({ op: cutOp, words: [], storedLabel: 'cut "very"' })).toBe('cut "very"');
    expect(inspectorLabel({ op: cutOp, words: [], storedLabel: null })).toBe("cut");
  });
});

describe("historyEntries", () => {
  function logEdit(
    seq: number,
    label: string,
    inspector?: InspectorPresentation,
    revision?: number,
  ): LogEntry {
    return {
      seq,
      opId: `op_${seq}`,
      op: insertion(seq),
      label,
      ...(revision === undefined ? {} : { revision }),
      ...(inspector === undefined ? {} : { inspector }),
    };
  }

  function edits(count: number, firstSeq = 1): LogEntry[] {
    return Array.from({ length: count }, (_, index) => logEdit(firstSeq + index, `edit ${firstSeq + index}`));
  }

  it("exposes a 20-entry limit", () => {
    expect(HISTORY_LIMIT).toBe(20);
  });

  it("returns an empty list for an empty log", () => {
    expect(historyEntries([])).toEqual([]);
  });

  it("lists edits newest first and marks the top effective edit current", () => {
    const rows = historyEntries(edits(3));
    expect(rows.map((row) => [row.seq, row.state])).toEqual([
      [3, "current"],
      [2, "past"],
      [1, "past"],
    ]);
  });

  it("uses the stored presentation label and time, else the stored label with no time", () => {
    const rows = historyEntries([
      logEdit(1, "cut", { label: "Deleted “alpha”", atSeconds: 1.25 }),
      logEdit(2, 'cut "old"'),
      { seq: 3, opId: "op_3", op: insertion(3), label: null },
    ]);
    expect(rows).toEqual([
      { seq: 3, label: "insertGap", atSeconds: null, state: "current" },
      { seq: 2, label: 'cut "old"', atSeconds: null, state: "past" },
      { seq: 1, label: "Deleted “alpha”", atSeconds: 1.25, state: "past" },
    ]);
  });

  it("keeps a null time for an edit the server could not time", () => {
    const rows = historyEntries([logEdit(1, "x", { label: "Inserted 1.0 s Silence", atSeconds: null })]);
    expect(rows[0]).toEqual({ seq: 1, label: "Inserted 1.0 s Silence", atSeconds: null, state: "current" });
  });

  it("excludes undo and redo rows and marks undone edits as redo entries", () => {
    const log = [...edits(3), undo(4), undo(5)];
    const rows = historyEntries(log);
    expect(rows.map((row) => [row.seq, row.state])).toEqual([
      [3, "redo"],
      [2, "redo"],
      [1, "current"],
    ]);
  });

  it("marks no row current when every edit is undone", () => {
    const rows = historyEntries([...edits(2), undo(3), undo(4)]);
    expect(rows.map((row) => [row.seq, row.state])).toEqual([
      [2, "redo"],
      [1, "redo"],
    ]);
  });

  it("returns every row to its place after a redo", () => {
    const rows = historyEntries([...edits(2), undo(3), redo(4)]);
    expect(rows.map((row) => [row.seq, row.state])).toEqual([
      [2, "current"],
      [1, "past"],
    ]);
  });

  it("drops the redo branch when a new edit follows an undo", () => {
    const log = [...edits(3), undo(4), logEdit(5, "branch")];
    const rows = historyEntries(log);
    expect(rows.map((row) => [row.seq, row.state])).toEqual([
      [5, "current"],
      [2, "past"],
      [1, "past"],
    ]);
  });

  it("identifies a row by its global seq when other sequences interleave", () => {
    const log = [logEdit(2, "a"), logEdit(7, "b"), undo(11), logEdit(14, "c")];
    const rows = historyEntries(log);
    expect(rows.map((row) => [row.seq, row.state])).toEqual([
      [14, "current"],
      [2, "past"],
    ]);
  });

  it("shows all 20 edits at the boundary and the newest 20 of 21", () => {
    expect(historyEntries(edits(20)).map((row) => row.seq)).toEqual(
      Array.from({ length: 20 }, (_, index) => 20 - index),
    );
    const rows = historyEntries(edits(21));
    expect(rows).toHaveLength(20);
    expect(rows[0]?.seq).toBe(21);
    expect(rows[19]?.seq).toBe(2);
  });

  it("includes redo entries in the 20 newest and keeps the cursor row when visible", () => {
    const log = [...edits(25), undo(26), undo(27)];
    const rows = historyEntries(log);
    expect(rows).toHaveLength(20);
    expect(rows.slice(0, 3).map((row) => [row.seq, row.state])).toEqual([
      [25, "redo"],
      [24, "redo"],
      [23, "current"],
    ]);
    expect(rows.filter((row) => row.state === "current")).toHaveLength(1);
  });

  it("marks no row current when the cursor precedes the visible rows", () => {
    const log = [...edits(25), ...Array.from({ length: 22 }, (_, index) => undo(26 + index))];
    const rows = historyEntries(log);
    expect(rows).toHaveLength(20);
    expect(rows[0]?.seq).toBe(25);
    expect(rows[19]?.seq).toBe(6);
    expect(rows.every((row) => row.state === "redo")).toBe(true);
  });

  it("honours a smaller explicit limit", () => {
    expect(historyEntries(edits(5), 2).map((row) => row.seq)).toEqual([5, 4]);
  });
});

describe("planJump", () => {
  function plainEdits(count: number): LogEntry[] {
    return Array.from({ length: count }, (_, index) => edit(index + 1, `op_${index + 1}`, insertion(1)));
  }

  it("plans no step for the current edit", () => {
    expect(planJump(plainEdits(3), 3)).toEqual({ ok: true, steps: [] });
  });

  it("plans one undo per edit after the target, newest first", () => {
    expect(planJump(plainEdits(5), 3)).toEqual({ ok: true, steps: ["undo", "undo"] });
  });

  it("plans one redo per undone edit up to the target", () => {
    const log = [...plainEdits(4), undo(5), undo(6), undo(7)];
    expect(planJump(log, 4)).toEqual({ ok: true, steps: ["redo", "redo", "redo"] });
    expect(planJump(log, 2)).toEqual({ ok: true, steps: ["redo"] });
  });

  it("plans undo steps from the current edit back to the target", () => {
    const log = [...plainEdits(4), undo(5)];
    expect(planJump(log, 1)).toEqual({ ok: true, steps: ["undo", "undo"] });
  });

  it("refuses a seq that names no edit, an undo row or a redo row", () => {
    const log = [...plainEdits(3), undo(4), redo(5)];
    for (const target of [0, 6, 99, 4, 5]) {
      expect(planJump(log, target)).toMatchObject({ ok: false, code: "invalid-operation" });
    }
  });

  it("refuses an edit that a later edit discarded from the branch", () => {
    const log = [...plainEdits(3), undo(4), edit(5, "op_5", insertion(2))];
    expect(planJump(log, 3)).toMatchObject({ ok: false, code: "invalid-operation" });
    expect(planJump(log, 5)).toEqual({ ok: true, steps: [] });
    expect(planJump(log, 2)).toEqual({ ok: true, steps: ["undo"] });
  });

  it("refuses a malformed target", () => {
    const log = plainEdits(3);
    for (const target of [Number.NaN, 1.5, -1, Number.POSITIVE_INFINITY]) {
      expect(planJump(log, target)).toMatchObject({ ok: false, code: "invalid-operation" });
    }
  });

  it("allows the oldest of 20 and refuses the 21st-newest edit", () => {
    expect(planJump(plainEdits(20), 1)).toEqual({ ok: true, steps: Array(19).fill("undo") });
    const log = plainEdits(21);
    expect(planJump(log, 1)).toMatchObject({ ok: false, code: "invalid-operation" });
    expect(planJump(log, 2)).toEqual({ ok: true, steps: Array(19).fill("undo") });
  });

  it("refuses the hidden cursor edit and allows the visible redo rows", () => {
    const log = [...plainEdits(25), ...Array.from({ length: 22 }, (_, index) => undo(26 + index))];
    // The cursor sits after edit 3, which the newest 20 hide.
    expect(planJump(log, 3)).toMatchObject({ ok: false, code: "invalid-operation" });
    expect(planJump(log, 6)).toEqual({ ok: true, steps: ["redo", "redo", "redo"] });
    expect(planJump(log, 25)).toEqual({ ok: true, steps: Array(22).fill("redo") });
  });
});

describe("historyEntries reason (Phase 2 Red)", () => {
  it("copies reason and has no reason key when absent", () => {
    const withReason: LogEntry = {
      seq: 1,
      opId: "op_a",
      op: cut("clip_1"),
      label: "cut",
      inspector: {
        label: 'Deleted "one"',
        atSeconds: 0.5,
        reason: "make it tight",
      } as unknown as InspectorPresentation,
    };
    const withoutReason: LogEntry = {
      seq: 2,
      opId: "op_b",
      op: cut("clip_2"),
      label: "cut",
      inspector: { label: 'Deleted "two"', atSeconds: 1.0 },
    };

    const rows = historyEntries([withReason, withoutReason]) as unknown as Array<
      Record<string, unknown>
    >;

    expect(rows[0]?.reason).toBeUndefined();
    expect("reason" in (rows[0] ?? {})).toBe(false);
    expect(rows[1]?.reason).toBe("make it tight");
  });
});

describe("historyEntries with undo and redo rows", () => {
  it("keeps undo and redo rows out of the history and keeps the reason", () => {
    const log: LogEntry[] = [
      {
        seq: 1,
        opId: "op_a",
        op: cut("clip_1"),
        label: "cut",
        inspector: { label: 'Deleted "one"', atSeconds: 0.5, reason: "make it tight" },
      },
      { seq: 2, opId: "op_u", op: { kind: "undo" }, label: null },
      { seq: 3, opId: "op_r", op: { kind: "redo" }, label: null },
    ];

    expect(historyEntries(log)).toEqual([
      {
        seq: 1,
        label: 'Deleted "one"',
        atSeconds: 0.5,
        state: "current",
        reason: "make it tight",
      },
    ]);
  });
});
