import type {
  ApplyResult,
  EditOperation,
  HistoryView,
  LogEntry,
  Refusal,
  SequenceState,
} from "./types";

/**
 * Applies one edit to a state and returns the new state or a refusal
 * (spec "Operation contracts"). History takes it as a parameter so the
 * fold stays independent of `apply.ts`.
 */
export type ApplyEdit = (state: SequenceState, op: EditOperation, opId: string) => ApplyResult;

/** The next Undo or Redo: the log number it reverses and its label. */
export type HistoryTarget = { ok: true; targetSeq: number; label: string };

type EffectiveEdit = {
  seq: number;
  opId: string;
  op: EditOperation;
  label: string;
};

type Stacks = {
  /** Effective edits, oldest first. The last one is the next Undo. */
  effective: EffectiveEdit[];
  /** Undone edits, in undo order. The last one is the next Redo. */
  redo: EffectiveEdit[];
};

function labelOf(entry: LogEntry): string {
  return entry.label ?? entry.op.kind;
}

function corruptLog(seq: number, what: string): Error {
  return new Error(`Corrupt log: ${what} at seq ${seq}.`);
}

function walk(log: readonly LogEntry[]): Stacks {
  const effective: EffectiveEdit[] = [];
  const redo: EffectiveEdit[] = [];

  for (const entry of log) {
    if (entry.op.kind === "undo") {
      const undone = effective.pop();
      if (!undone) throw corruptLog(entry.seq, "an undo with nothing to undo");
      redo.push(undone);
      continue;
    }

    if (entry.op.kind === "redo") {
      const redone = redo.pop();
      if (!redone) throw corruptLog(entry.seq, "a redo with nothing to redo");
      effective.push(redone);
      continue;
    }

    effective.push({ seq: entry.seq, opId: entry.opId, op: entry.op, label: labelOf(entry) });
    redo.length = 0;
  }

  return { effective, redo };
}

function topLabel(stack: readonly EffectiveEdit[]): { label: string } | null {
  const top = stack[stack.length - 1];
  return top ? { label: top.label } : null;
}

/**
 * Folds a linear log into the sequence state and the next Undo and Redo.
 * Edits push onto the effective stack; `undo` moves the newest edit to the
 * redo stack; `redo` moves it back; a new edit clears the redo stack.
 * Replays the effective stack from `initial`, with each entry's own `opId`.
 * Throws on a corrupt log: a bad `undo` or `redo`, or an edit that
 * `applyEdit` refuses.
 */
export function fold(
  initial: SequenceState,
  log: readonly LogEntry[],
  applyEdit: ApplyEdit,
): HistoryView {
  const { effective, redo } = walk(log);

  let state = initial;
  for (const entry of effective) {
    const result = applyEdit(state, entry.op, entry.opId);
    if (!result.ok) {
      throw new Error(
        `Corrupt log: the edit at seq ${entry.seq} was refused (${result.code}).`,
      );
    }
    state = result.state;
  }

  return {
    state,
    undo: topLabel(effective),
    redo: topLabel(redo),
  };
}

/**
 * Reports what an `undo` would reverse now: the newest effective edit, or a
 * `nothing-to-undo` refusal. Throws on a corrupt log, as `fold` does.
 */
export function checkUndo(log: readonly LogEntry[]): HistoryTarget | Refusal {
  const { effective } = walk(log);
  const top = effective[effective.length - 1];
  if (!top) {
    return { ok: false, code: "nothing-to-undo", message: "There is no edit to undo." };
  }
  return { ok: true, targetSeq: top.seq, label: top.label };
}

/**
 * Reports what a `redo` would apply again now: the newest undone edit, or a
 * `nothing-to-redo` refusal. Throws on a corrupt log, as `fold` does.
 */
export function checkRedo(log: readonly LogEntry[]): HistoryTarget | Refusal {
  const { redo } = walk(log);
  const top = redo[redo.length - 1];
  if (!top) {
    return { ok: false, code: "nothing-to-redo", message: "There is no undone edit to redo." };
  }
  return { ok: true, targetSeq: top.seq, label: top.label };
}
