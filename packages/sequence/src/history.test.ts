import { describe, expect, it } from "vitest";

import type { ApplyEdit } from "./history";
import { checkRedo, checkUndo, fold } from "./history";
import type { EditOperation, LogEntry, SequenceState } from "./types";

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
