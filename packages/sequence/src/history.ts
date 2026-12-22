import type {
  ApplyResult,
  EditOperation,
  HistoryEntry,
  HistoryView,
  InspectorPresentation,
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
  revision?: number;
  inspector?: InspectorPresentation;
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

    effective.push({
      seq: entry.seq,
      opId: entry.opId,
      op: entry.op,
      label: labelOf(entry),
      ...(entry.revision === undefined ? {} : { revision: entry.revision }),
      ...(entry.inspector === undefined ? {} : { inspector: entry.inspector }),
    });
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

/** The newest number of edits the inspector lists (spec FR4, F6). */
export const HISTORY_LIMIT = 20;

/** Joins word texts, with no space between adjacent Thai words. */
function joinWordTexts(texts: readonly string[]): string {
  const thai = /\p{Script=Thai}/u;
  return texts.reduce((joined, text, index) => {
    if (index === 0) return text;
    const previous = texts[index - 1] ?? "";
    const separator =
      thai.test(previous.slice(-1)) && thai.test(text.slice(0, 1)) ? "" : " ";
    return `${joined}${separator}${text}`;
  }, "");
}

/** `alpha beta …` when more words follow, `alpha beta` otherwise. */
function quotedWords(texts: readonly string[]): string {
  const shown = joinWordTexts(texts.slice(0, 3));
  return texts.length > 3 ? `${shown} …` : shown;
}

/** The inputs of one inspector label (spec F7). */
export type InspectorLabelInput = {
  op: EditOperation;
  words: readonly string[];
  direction?: "earlier" | "later";
  cleanupWordCount?: number;
  storedLabel: string | null;
};

/**
 * Makes the history list label of one edit (spec FR4, F7). Card cuts, swaps
 * and punch-ins keep their stored names. A cleanup cut names its verified
 * word count. Other edits name the words they affect, and fall back to the
 * stored label and then the operation kind when no word is known.
 */
export function inspectorLabel({
  op,
  words,
  direction,
  cleanupWordCount,
  storedLabel,
}: InspectorLabelInput): string {
  const fallback = storedLabel ?? op.kind;
  if (op.kind === "cut" && op.cleanup !== undefined && cleanupWordCount !== undefined) {
    const word = cleanupWordCount === 1 ? "Word" : "Words";
    return `Removed ${cleanupWordCount} Cleanup ${word}`;
  }
  if (
    op.kind === "swap" ||
    op.kind === "punchIn" ||
    (op.kind === "cut" && op.card !== undefined)
  ) {
    return fallback;
  }
  switch (op.kind) {
    case "cut":
      return words.length === 0 ? fallback : `Deleted “${quotedWords(words)}”`;
    case "restore":
      return words.length === 0 ? fallback : `Restored “${quotedWords(words)}”`;
    case "move":
      if (words.length === 0) return fallback;
      if (direction === undefined) return `Moved “${quotedWords(words)}”`;
      return `Moved “${quotedWords(words)}” ${direction === "earlier" ? "Earlier" : "Later"}`;
    case "insertGap":
      return `Inserted ${op.seconds.toFixed(1)} s Silence`;
    case "setParagraphBreak":
      return op.on ? "Split Paragraph" : fallback;
  }
  return fallback;
}

/**
 * Lists the newest `limit` edits of the current branch, newest first (spec
 * F6). Undo and redo rows are excluded; the top effective edit is `current`,
 * later branch edits are `redo`, and earlier ones are `past`. No row is
 * current when the cursor is before the first edit or precedes the visible
 * rows.
 */
export function historyEntries(
  log: readonly LogEntry[],
  limit: number = HISTORY_LIMIT,
): HistoryEntry[] {
  if (limit <= 0) return [];
  const { effective, redo } = walk(log);
  const branch = [...effective, ...redo.slice().reverse()];
  const start = Math.max(0, branch.length - limit);
  const cursor = effective.length - 1;
  const rows: HistoryEntry[] = [];
  for (let index = branch.length - 1; index >= start; index -= 1) {
    const entry = branch[index]!;
    const state = index === cursor ? "current" : index > cursor ? "redo" : "past";
    rows.push({
      seq: entry.seq,
      label: entry.inspector?.label ?? entry.label,
      atSeconds: entry.inspector ? entry.inspector.atSeconds : null,
      state,
      ...(entry.inspector?.reason === undefined ? {} : { reason: entry.inspector.reason }),
    });
  }
  return rows;
}

/**
 * Plans the undo and redo steps that move the cursor to the state right after
 * the named edit (spec F6). The current edit takes no step. An unknown, undo or
 * redo row, discarded edit or edit outside the newest `limit` refuses with
 * `invalid-operation`.
 */
export function planJump(
  log: readonly LogEntry[],
  targetSeq: number,
  limit: number = HISTORY_LIMIT,
): { ok: true; steps: ("undo" | "redo")[] } | Refusal {
  if (typeof targetSeq !== "number" || !Number.isSafeInteger(targetSeq) || targetSeq < 1) {
    return { ok: false, code: "invalid-operation", message: "The target must be a positive edit number." };
  }
  const { effective, redo } = walk(log);
  const branch = [...effective, ...redo.slice().reverse()];
  const start = Math.max(0, branch.length - limit);
  let index = -1;
  for (let cursor = start; cursor < branch.length; cursor += 1) {
    if (branch[cursor]!.seq === targetSeq) {
      index = cursor;
      break;
    }
  }
  if (index < 0) {
    return { ok: false, code: "invalid-operation", message: "That edit is not in the history." };
  }
  const applied = effective.length;
  const desired = index + 1;
  const steps: ("undo" | "redo")[] = [];
  if (desired < applied) {
    for (let step = 0; step < applied - desired; step += 1) steps.push("undo");
  } else {
    for (let step = 0; step < desired - applied; step += 1) steps.push("redo");
  }
  return { ok: true, steps };
}
