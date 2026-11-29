/**
 * The contract of the sequence model (spec `range_sequence_20261128`, D4 to D10
 * and "Operation contracts"). Types only; the logic lives in sibling modules.
 * Every time is in seconds, rounded to microseconds (see `time.ts`).
 */

export type ItemId = string;

/** A kept range of the sequence's source, in source seconds. `inSeconds < outSeconds`. */
export type Clip = {
  kind: "clip";
  id: ItemId;
  inSeconds: number;
  outSeconds: number;
};

/**
 * A removed range of the sequence's source, in source seconds. A cut leaves it
 * in place; it plays nothing and compiles to nothing. `inSeconds < outSeconds`.
 */
export type Removed = {
  kind: "removed";
  id: ItemId;
  inSeconds: number;
  outSeconds: number;
};

/** Inserted air: black video and silent audio. `0 < seconds <= MAX_GAP_SECONDS`. */
export type Gap = {
  kind: "gap";
  id: ItemId;
  seconds: number;
};

export type SequenceItem = Clip | Removed | Gap;

/**
 * One sequence belongs to one source. Every clip and every removed range
 * refers to that source. Together they cover `[0, sourceDurationSeconds]`
 * exactly once, with no overlap (spec D4a). Each item has its own id.
 */
export type SequenceState = {
  sequenceId: string;
  sourceId: string;
  /** Length of the source; clips and removed ranges stay inside `[0, sourceDurationSeconds]`. */
  sourceDurationSeconds: number;
  items: SequenceItem[];
  /** Sorted, unique source times where a paragraph starts. They change no media. */
  paragraphBreaks: number[];
};

/**
 * A point in the sequence:
 * - `{itemId, atSeconds}`: a source time strictly inside that clip; the clip splits there.
 * - `{itemId}`: directly before that item.
 * - `null`: the end of the sequence.
 */
export type Point = { itemId: ItemId; atSeconds: number } | { itemId: ItemId } | null;

/**
 * A target: `{itemId, inSeconds, outSeconds}` for part of a clip or of a
 * removed range, with `inSeconds < outSeconds` inside the item bounds,
 * or `{itemId}` for a whole gap or a whole removed range.
 */
export type Target = { itemId: ItemId; inSeconds: number; outSeconds: number } | { itemId: ItemId };

/**
 * The stable identity of a review card (spec D9): the take, the script
 * snapshot and the beat. Swap and Cut carry it in their payload.
 */
export type CardIdentity = {
  takeId: string;
  scriptRevision: string;
  beatId: string;
  /** The chosen alternative attempt of a Swap, one-based (spec D9). */
  attemptIndex?: number;
};

export type CutOperation = { kind: "cut"; targets: Target[]; card?: CardIdentity };

/** One operation that turns removed ranges back into clips, as one undo step. */
export type RestoreOperation = { kind: "restore"; targets: Target[] };

/**
 * Restores an alternative attempt and cuts the kept attempt in one step
 * (spec D9). Both lists refer to the input state.
 */
export type SwapOperation = {
  kind: "swap";
  restore: Target[];
  cut: Target[];
  card?: CardIdentity;
};
export type MoveOperation = { kind: "move"; targets: Target[]; to: Point };
export type InsertGapOperation = { kind: "insertGap"; at: Point; seconds: number };
export type SetParagraphBreakOperation = { kind: "setParagraphBreak"; atSeconds: number; on: boolean };
export type UndoOperation = { kind: "undo" };
export type RedoOperation = { kind: "redo" };

/** An operation that changes the sequence state directly. */
export type EditOperation =
  | CutOperation
  | RestoreOperation
  | SwapOperation
  | MoveOperation
  | InsertGapOperation
  | SetParagraphBreakOperation;

export type Operation = EditOperation | UndoOperation | RedoOperation;

/** What a client sends. `opId` is a client UUID; new item ids derive from it (`<opId>:<n>`). */
export type OperationRequest = {
  opId: string;
  sequenceId: string;
  expectedRevision: number;
  op: Operation;
};

export type RefusalCode = "invalid-operation" | "nothing-to-undo" | "nothing-to-redo";

export type Refusal = { ok: false; code: RefusalCode; message: string };
export type Applied = { ok: true; state: SequenceState };
export type ApplyResult = Applied | Refusal;

/** One accepted operation in the log, in log order. */
export type LogEntry = {
  seq: number;
  opId: string;
  op: Operation;
  /** Short name for Undo and Redo, for example `cut "very"`; null for undo and redo entries. */
  label: string | null;
};

/** The result of folding a log: the state and the next Undo and Redo, if any. */
export type HistoryView = {
  state: SequenceState;
  undo: { label: string } | null;
  redo: { label: string } | null;
};

/** One item of the compiled export timeline; the same shape as `TimelineItem` in `@verbal/media`. */
export type CompiledItem =
  | { kind: "video"; startSeconds: number; endSeconds: number }
  | { kind: "silence"; durationSeconds: number };

/** A transcript word in source seconds, as stored in a transcript version. */
export type SourceWord = {
  id: string;
  text: string;
  start: number;
  end: number;
};

/** One word of the transcript view. */
export type ProjectedWord = {
  /** `<wordId>@<itemId>` for a kept occurrence; `<wordId>@<removedId>` for a removed word. */
  key: string;
  wordId: string;
  text: string;
  start: number;
  end: number;
  state: "kept" | "removed";
  /** The clip that keeps the word, or the removed range that holds it. Null only when the state leaves the word outside every clip and removed range. */
  itemId: ItemId | null;
  /** True for the first kept word at or after a paragraph break, and for the first word. */
  paragraphStart: boolean;
};

/** The longest gap one `insertGap` may add. */
export const MAX_GAP_SECONDS = 60;

/**
 * The most a cut boundary may lie from a word edge (spec "Boundary rule"):
 * 50 ms, the handle the old cut list used.
 */
export const BOUNDARY_HANDLE_SECONDS = 0.05;
