import { describe, expect, it } from "vitest";
import { apply, checkRedo, checkUndo, createSequence, fold, project, resolveCut } from "./index";
import { ENGLISH_DURATION_SECONDS, ENGLISH_WORDS } from "./fixtures/english";
import type { EditOperation, LogEntry } from "./types";

describe("sequence history integration", () => {
  it("folds real edits and history entries like direct effective replay", () => {
    const initial = createSequence("history-seq", "history-src", ENGLISH_DURATION_SECONDS);
    const log: LogEntry[] = [];
    let state = initial;
    let seq = 0;
    const addCut = (wordIndex: number) => {
      const word = ENGLISH_WORDS[wordIndex]!;
      const view = project(state, ENGLISH_WORDS);
      const selected = view.find((entry) => entry.wordId === word.id && entry.state === "kept")!;
      const targets = resolveCut(state, view, ENGLISH_WORDS, [selected.key]);
      if (!Array.isArray(targets)) throw new Error("Fixture cut could not be resolved.");
      const op: EditOperation = { kind: "cut", targets };
      const opId = `history-cut-${word.id}-${seq + 1}`;
      const result = apply(state, op, opId);
      if (!result.ok) throw new Error(result.message);
      state = result.state;
      log.push({ seq: ++seq, opId, op, label: `cut "${word.text}"` });
    };
    const history = (kind: "undo" | "redo") => {
      const opId = `history-${kind}-${seq + 1}`;
      log.push({ seq: ++seq, opId, op: { kind }, label: null });
      state = fold(initial, log, apply).state;
    };

    addCut(1);
    addCut(4);
    history("undo");
    expect(checkUndo(log)).toEqual({ ok: true, targetSeq: 1, label: 'cut "morning"' });
    addCut(8);
    const redo = checkRedo(log);
    expect(redo.ok).toBe(false);
    if (!redo.ok) expect(redo.code).toBe("nothing-to-redo");

    const effective: { op: EditOperation; opId: string }[] = [];
    for (const entry of log) {
      if (entry.op.kind === "undo") effective.pop();
      else if (entry.op.kind === "redo") continue;
      else effective.push({ op: entry.op, opId: entry.opId });
    }
    let replay = initial;
    for (const entry of effective) {
      const result = apply(replay, entry.op, entry.opId);
      if (!result.ok) throw new Error(result.message);
      replay = result.state;
    }
    const first = fold(initial, log, apply);
    const second = fold(initial, log, apply);
    expect(first.state).toEqual(replay);
    expect(second.state).toEqual(first.state);
    expect(second.state.items.map(({ id }) => id)).toEqual(first.state.items.map(({ id }) => id));
    expect(first.undo).toEqual({ label: 'cut "you"' });
    expect(first.redo).toBeNull();
  });
});
