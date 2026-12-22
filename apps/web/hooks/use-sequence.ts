import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { TranscriptDocument } from "@verbal/core/browser";
import type { SequenceView } from "@verbal/core/project-db";
import {
  boundaryBefore,
  editSummary as summarizeSequence,
  gapPointAfterWord,
  recordedCutInput,
  resolveCut,
  resolveMove,
  resolveRestoreKeys,
  toTranscriptDocument,
  type EditTotals,
  type HistoryEntry,
  type Operation,
  type RecordedCutInput,
  type Point,
  type ProjectedWord,
  type SequenceState,
  type SourceWord,
  type Target,
} from "@verbal/sequence";
import {
  getSequence,
  postSequenceOperation,
  type SequenceOperationBody,
  type SequenceOperationResult,
} from "../lib/api-client";

/** An inclusive range of word indices. */
export type IndexRange = {
  fromIndex: number;
  toIndex: number;
};

/** A word named by its id and its occurrence in view order, whatever its state. */
export type WordKey = {
  wordId: string;
  occurrence: number;
};

/** Callbacks for one queued edit. Each runs at most once. */
export type IntentOptions = {
  /** Runs when the server acknowledges the edit. */
  onAck?: () => void;
  /** Runs when the edit does not apply. */
  onFail?: () => void;
  /** Binds a prepared op to a reviewed sequence; a stale answer never retries. */
  bound?: { sequenceId: string; revision: number };
};

export type SequenceSaveState = "idle" | "saving" | "retrying" | "saved" | "error";

/** The recorded-only cut input of the acknowledged view, plus its state. */
export type CleanupInput = RecordedCutInput & { state: SequenceState };

/** The editable transcript, saved as sequence operations. */
export type SequenceController = {
  /** The current document, or null when no project is open. */
  document: TranscriptDocument | null;
  /** True while the current root's first read has not ended. */
  loading: boolean;
  /** The projected words of the newest acknowledged view, in display order. */
  projection: readonly ProjectedWord[];
  /** The cuts, removed time and kept time of the newest acknowledged view. */
  editSummary: EditTotals | null;
  /** The active sequence id, or null when no project is open. */
  sequenceId: string | null;
  /** The newest acknowledged revision, or null when no project is open. */
  revision: number | null;
  /** True while intents are queued or a request is in flight. */
  dirty: boolean;
  saveState: SequenceSaveState;
  /** The failure message. It stays until the next user action or a dismissal. */
  saveMessage: string | null;
  canUndo: boolean;
  canRedo: boolean;
  undoLabel: string | null;
  redoLabel: string | null;
  /** The newest 20 edits of the current branch, newest first (spec F6). */
  history: readonly HistoryEntry[];
  sourceWarning: string | null;
  /** The word keys in [fromIndex, toIndex] of the newest acknowledged view. */
  keysAt: (fromIndex: number, toIndex: number) => WordKey[];
  /** The index range the keys occupy in the newest acknowledged view, or null. */
  indexRangeOf: (keys: readonly WordKey[]) => IndexRange | null;
  /** Cuts the kept words of the keys as one operation. */
  removeKeys: (keys: readonly WordKey[], options?: IntentOptions) => void;
  /** Restores the removed words of the keys as one operation. */
  restoreKeys: (keys: readonly WordKey[], options?: IntentOptions) => void;
  /** Moves the block of keys by one block length, in the given direction. */
  moveKeys: (keys: readonly WordKey[], direction: 1 | -1, options?: IntentOptions) => void;
  /** Inserts air after a word key. */
  insertSilenceAt: (key: WordKey, seconds: number, options?: IntentOptions) => void;
  /** Starts a new paragraph at a word key. */
  splitAt: (key: WordKey, options?: IntentOptions) => void;
  /** Cuts the kept words in [fromIndex, toIndex]. */
  removeRange: (fromIndex: number, toIndex: number) => void;
  /** Derives punch-in targets for the words in [fromIndex, toIndex], or null when stale. */
  selectionTargets: (fromIndex: number, toIndex: number) => SelectionTargets | null;
  /** The transcript version the newest acknowledged view was built from. */
  transcriptVersion: number | null;
  /** Cuts every kept word in the ranges as one operation. */
  removeRanges: (ranges: readonly IndexRange[]) => void;
  /** Queues an operation whose targets are already fixed, such as a card choice. */
  applyPrepared: (op: Operation, subject: string, options?: IntentOptions) => void;
  /** Restores the removed words in [fromIndex, toIndex]. */
  restore: (fromIndex: number, toIndex: number) => void;
  /** Inserts air after a word by its document id. */
  insertSilence: (afterWordId: string, seconds: number) => void;
  /** Starts a new paragraph at a word by its document id. */
  splitSegment: (beforeWordId: string) => void;
  /** Moves an inclusive word block so it starts at targetIndex. */
  moveRange: (fromIndex: number, toIndex: number, targetIndex: number) => void;
  /** Undoes the newest acknowledged edit. Does nothing without history. */
  undo: () => void;
  /** Redoes the newest undone edit. Does nothing without redo history. */
  redo: () => void;
  /** Moves the cursor to the state right after one history entry, in one request. */
  jumpTo: (seq: number) => void;
  /** Clears the failure message. */
  dismissSaveMessage: () => void;
  /** Reloads the newest acknowledged view, dropping queued intents. */
  reload: (root?: string) => Promise<void>;
  /** The recorded-only input for Cleanup from the acknowledged view. */
  cleanupInput: CleanupInput | null;
  /**
   * Reloads for a mismatched Cleanup read without dropping queued edits.
   * Only the latest request for the current root adopts a view.
   */
  reloadForCleanup: (root?: string) => Promise<"loaded" | "absent" | "failed" | "superseded">;
};

/** The Edit view plus the linked-source warning. */
export type SequenceViewWithWarning = SequenceView & { sourceWarning: string | null };

/** A server answer: the warning is absent when the answer does not carry it. */
type ServerView = SequenceView & { sourceWarning?: string | null };

/** The message for a save that is retried after a transport failure. */
export const NOT_SAVED_RETRY_MESSAGE = "Not saved — retrying";

/** Backoff before each retry of the same request. */
const RETRY_DELAYS_MS = [200, 400, 800];

const RETRY_HINT = "Check the transcript and try again.";
const CHANGED_REASON = `The project changed in another window. ${RETRY_HINT}`;
const UNREACHABLE_REASON = `The server did not answer. ${RETRY_HINT}`;
const JUMP_SUBJECT = "Could not move to that edit";
/** Shared empty projection, so an absent view keeps one array identity. */
const EMPTY_PROJECTION: readonly ProjectedWord[] = [];
/** Shared empty history, so an absent view keeps one array identity. */
const EMPTY_HISTORY: readonly HistoryEntry[] = [];

/** The message when a reload fails and the last acknowledged view stays. */
const LOAD_FAILED_MESSAGE =
  "Could not load the transcript. The server did not answer. Check the connection and try again.";
/** Delays before the view is fetched again after a failed reload. */
const LOAD_RETRY_DELAYS_MS = [2000, 5000];

/** One queued edit: the operation kind and the words it names, by key. */
type IntentBody =
  | { kind: "cut" | "restore"; words: WordKey[]; texts: string[] }
  | {
      kind: "move";
      words: WordKey[];
      texts: string[];
      to: { dest: WordKey | null } | { step: 1 | -1 };
    }
  | { kind: "insertGap"; after: WordKey; seconds: number; texts: string[] }
  | { kind: "split"; word: WordKey }
  | { kind: "undo" }
  | { kind: "redo" }
  | { kind: "jump"; targetSeq: number }
  | {
      kind: "prepared";
      op: Operation;
      subject: string;
      wordIds: string[];
      bound?: { sequenceId: string; revision: number };
    };

/** The operation of an intent, resolved against one acknowledged view. */
type Resolved = {
  op: SequenceOperationBody;
  /** The named start of the failure message, such as `Could not cut "world"`. */
  subject: string;
  /** The word ids the operation acts on, used to check a retry. */
  wordIds: string[];
};

type Prepared = Resolved & {
  sequenceId: string;
  expectedRevision: number;
};

type Intent = {
  /** One id per intent. A transport retry resends it; a real 409 replaces it. */
  opId: string;
  body: IntentBody;
  options: IntentOptions;
  prepared: Prepared | null;
  attempts: number;
  retried: boolean;
};

/** The newest acknowledged view, rebuilt for the pure sequence functions. */
type Snapshot = {
  view: SequenceViewWithWarning;
  state: SequenceState;
  /** Every transcript word, unique by word id. */
  words: SourceWord[];
  projection: ProjectedWord[];
};

/** A resolved intent, or a drop. An empty drop message means no message. */
type Outcome = Resolved | { drop: string };

function maxOutSeconds(view: SequenceView): number {
  if (!Array.isArray(view.items)) return 0;
  let max = 0;
  for (const item of view.items) {
    if (item.kind === "gap") continue;
    if (typeof item.outSeconds !== "number") continue;
    max = Math.max(max, item.outSeconds);
  }
  return max;
}

function isSequenceView(value: unknown): value is ServerView {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<string, unknown>;
  return (
    Array.isArray(record.items) &&
    Array.isArray(record.projection) &&
    typeof record.revision === "number" &&
    (record.sequenceId === null || typeof record.sequenceId === "string") &&
    (record.sourceId === null || typeof record.sourceId === "string")
  );
}

function snapshotOf(view: SequenceViewWithWarning | null): Snapshot | null {
  if (view === null || view.sequenceId === null || view.sourceId === null) return null;
  const state: SequenceState = {
    sequenceId: view.sequenceId,
    sourceId: view.sourceId,
    sourceDurationSeconds: maxOutSeconds(view),
    items: view.items.map((item) => ({ ...item })),
    paragraphBreaks: Array.isArray(view.paragraphBreaks) ? [...view.paragraphBreaks] : [],
  };
  const projection = view.projection;
  const seen = new Set<string>();
  const words: SourceWord[] = [];
  for (const entry of projection) {
    if (seen.has(entry.wordId)) continue;
    seen.add(entry.wordId);
    words.push({ id: entry.wordId, text: entry.text, start: entry.start, end: entry.end });
  }
  // Source order (then end order), as the selection resolvers require:
  // stored transcripts are normalised, but the view follows the sequence.
  words.sort((a, b) => a.start - b.start || a.end - b.end);
  return { view, state, words, projection };
}

/** The key of the entry at `index`, counting the same-word entries before it. */
function keyAt(projection: readonly ProjectedWord[], index: number): WordKey | null {
  const entry = projection[index];
  if (!entry) return null;
  let occurrence = 0;
  for (let i = 0; i < index; i += 1) {
    const other = projection[i];
    if (other && other.wordId === entry.wordId) occurrence += 1;
  }
  return { wordId: entry.wordId, occurrence };
}

/** The nth same-word entry in view order, whatever its state. */
function findEntry(projection: readonly ProjectedWord[], key: WordKey): ProjectedWord | undefined {
  let seen = -1;
  for (const entry of projection) {
    if (entry.wordId !== key.wordId) continue;
    seen += 1;
    if (seen === key.occurrence) return entry;
  }
  return undefined;
}

/** The entries of the keys, or null when one key is no longer in the view. */
function entriesFor(snap: Snapshot, keys: readonly WordKey[]): ProjectedWord[] | null {
  const entries: ProjectedWord[] = [];
  for (const key of keys) {
    const entry = findEntry(snap.projection, key);
    if (!entry) return null;
    entries.push(entry);
  }
  return entries;
}

/** One punch-in target range per clip, in state order, from a word selection. */
export type SelectionTargets = {
  /** Kept-word ranges grouped by clip, in state order. */
  targets: Target[];
  /** The kept words joined for display, without generated or removed words. */
  text: string;
  /** True when the selection touches a generated word. */
  hasGenerated: boolean;
};

/**
 * Derives punch-in targets from a transcript selection, in the same shape
 * the card path uses (spec D9).
 *
 * Kept source words group by clip into `[first.start, last.end]` and join
 * into the selected text; removed words are skipped for the server to judge
 * the passage; generated words set the flag and contribute no range or text,
 * as asset-local times never address the source. Null when an index leaves
 * the view.
 */
export function targetsForRange(
  projection: readonly ProjectedWord[],
  fromIndex: number,
  toIndex: number,
): SelectionTargets | null {
  if (fromIndex > toIndex) {
    return null;
  }
  const targets: Target[] = [];
  const texts: string[] = [];
  let hasGenerated = false;
  let current: { itemId: string; inSeconds: number; outSeconds: number } | null = null;
  const flush = () => {
    if (current !== null) {
      targets.push(current);
      current = null;
    }
  };
  for (let index = fromIndex; index <= toIndex; index += 1) {
    const entry = projection[index];
    if (entry === undefined) {
      return null;
    }
    if (entry.origin === "generated") {
      hasGenerated = true;
      continue;
    }
    if (entry.state !== "kept" || entry.itemId === null) {
      continue;
    }
    texts.push(entry.text);
    if (current !== null && current.itemId === entry.itemId) {
      current.outSeconds = entry.end;
    } else {
      flush();
      current = { itemId: entry.itemId, inSeconds: entry.start, outSeconds: entry.end };
    }
  }
  flush();
  return { targets, text: joinTexts(texts), hasGenerated };
}

/** Resolves once no edit intent is queued or in flight. */
export async function waitForQueueIdle(isIdle: () => boolean): Promise<void> {
  while (!isIdle()) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/** The keys in [fromIndex, toIndex] of the view, whatever their state. */
function keysInRange(snap: Snapshot, fromIndex: number, toIndex: number): WordKey[] {
  const keys: WordKey[] = [];
  const seen = new Set<string>();
  for (let index = fromIndex; index <= toIndex; index += 1) {
    const key = keyAt(snap.projection, index);
    if (!key) continue;
    const id = `${key.wordId}#${key.occurrence}`;
    if (seen.has(id)) continue;
    seen.add(id);
    keys.push(key);
  }
  return keys;
}

function uniqueKeys(keys: readonly WordKey[]): WordKey[] {
  const seen = new Set<string>();
  const unique: WordKey[] = [];
  for (const key of keys) {
    const id = `${key.wordId}#${key.occurrence}`;
    if (seen.has(id)) continue;
    seen.add(id);
    unique.push(key);
  }
  return unique;
}

const THAI_END = /\p{Script=Thai}$/u;
const THAI_START = /^\p{Script=Thai}/u;

/** Joins words with a space, except between two Thai words, which take none. */
export function joinTexts(texts: readonly string[]): string {
  let joined = "";
  for (const text of texts) {
    if (joined === "") {
      joined = text;
      continue;
    }
    const glue = THAI_END.test(joined) && THAI_START.test(text) ? "" : " ";
    joined += glue + text;
  }
  return joined;
}

/** `alpha beta …` when more words follow, `alpha beta` otherwise. */
function quotedWords(texts: readonly string[]): string {
  const shown = joinTexts(texts.slice(0, 3));
  return texts.length > 3 ? `${shown} …` : shown;
}

function sortedByStart(words: readonly SourceWord[]): SourceWord[] {
  return [...words].sort((a, b) => a.start - b.start || a.end - b.end);
}

function sentence(text: string): string {
  return /[.!?…]$/u.test(text) ? text : `${text}.`;
}

/** A server text followed by what the creator does next. */
function withHint(text: string): string {
  return `${sentence(text)} ${RETRY_HINT}`;
}

/** The named start, then what happened and what to do. */
function messageFor(subject: string, reason: string): string {
  return `${subject}. ${sentence(reason)}`;
}

function textsFor(snap: Snapshot, keys: readonly WordKey[]): string[] {
  const texts: string[] = [];
  for (const key of keys) {
    const entry = findEntry(snap.projection, key);
    if (entry) texts.push(entry.text);
  }
  return texts;
}

function subjectOf(body: IntentBody, snap: Snapshot): string {
  const quote = (texts: readonly string[]) =>
    texts.length === 0 ? "" : ` "${quotedWords(texts)}"`;
  switch (body.kind) {
    case "cut":
      return `Could not cut${quote(body.texts)}`;
    case "restore":
      return `Could not restore${quote(body.texts)}`;
    case "move":
      return `Could not move${quote(body.texts)}`;
    case "insertGap":
      return `Could not insert silence${quote(body.texts)}`;
    case "split":
      return "Could not start a new segment";
    case "undo":
      return snap.view.undo ? `Could not undo ${snap.view.undo.label}` : "Could not undo";
    case "redo":
      return snap.view.redo ? `Could not redo ${snap.view.redo.label}` : "Could not redo";
    case "jump":
      return JUMP_SUBJECT;
    case "prepared":
      return body.subject;
  }
}

/** The position of an entry in the view. */
function indexOfEntry(snap: Snapshot, entry: ProjectedWord): number {
  return snap.projection.indexOf(entry);
}

/** The destination of a move, as a point, or null when it is gone from the view. */
function moveTarget(
  snap: Snapshot,
  dest: WordKey | null,
  words: readonly SourceWord[],
): { to: Point } | null {
  if (dest === null) return { to: null };
  const entry = findEntry(snap.projection, dest);
  if (!entry || entry.itemId === null) return null;
  const item = snap.state.items.find((candidate) => candidate.id === entry.itemId);
  if (!item) return null;
  if (entry.state === "kept" && item.kind === "clip") {
    const sourceIndex = words.findIndex((word) => word.id === entry.wordId);
    if (sourceIndex < 0) return null;
    const at = boundaryBefore(words, sourceIndex, snap.state.sourceDurationSeconds);
    return {
      to:
        Math.round(at * 1_000_000) > Math.round(item.inSeconds * 1_000_000)
          ? { itemId: item.id, atSeconds: at }
          : { itemId: item.id },
    };
  }
  return { to: { itemId: item.id } };
}

/** Resolves one intent against one acknowledged view. */
function resolveIntent(body: IntentBody, snap: Snapshot): Outcome {
  const subject = subjectOf(body, snap);
  const gone: Outcome = { drop: messageFor(subject, CHANGED_REASON) };
  const silent: Outcome = { drop: "" };

  switch (body.kind) {
    case "cut": {
      const entries = entriesFor(snap, body.words);
      if (entries === null) return gone;
      const kept = entries.filter((entry) => entry.state === "kept");
      if (kept.length === 0) return silent;
      const targets = resolveCut(
        snap.state,
        snap.projection,
        snap.words,
        kept.map((entry) => entry.key),
      );
      if (!Array.isArray(targets) || targets.length === 0) return gone;
      return {
        op: { kind: "cut", targets },
        subject,
        wordIds: kept.map((entry) => entry.wordId),
      };
    }
    case "restore": {
      const entries = entriesFor(snap, body.words);
      if (entries === null) return gone;
      const removed = entries.filter((entry) => entry.state === "removed");
      if (removed.length === 0) return silent;
      const resolved = resolveRestoreKeys(
        snap.state,
        snap.projection,
        snap.words,
        removed.map((entry) => entry.key),
      );
      if (!("targets" in resolved) || resolved.targets.length === 0) return gone;
      return {
        op: { kind: "restore", targets: resolved.targets },
        subject,
        wordIds: removed.map((entry) => entry.wordId),
      };
    }
    case "move": {
      const entries = entriesFor(snap, body.words);
      if (entries === null) return gone;
      const kept = entries.filter((entry) => entry.state === "kept");
      if (kept.length === 0) return silent;
      const words = sortedByStart(snap.words);
      const targets = resolveMove(
        snap.state,
        snap.projection,
        snap.words,
        kept.map((entry) => entry.key),
      );
      if (!Array.isArray(targets) || targets.length === 0) return gone;

      let dest: WordKey | null;
      if ("step" in body.to) {
        // The block moves by one block length, measured on the newest view.
        const start = Math.min(...entries.map((entry) => indexOfEntry(snap, entry)));
        const length = entries.length;
        const target = start + body.to.step * length;
        if (target < 0 || target > snap.projection.length - length || target === start) {
          return silent;
        }
        const destIndex = target <= start ? target : target + length;
        dest = destIndex < snap.projection.length ? keyAt(snap.projection, destIndex) : null;
      } else {
        dest = body.to.dest;
      }

      const destination = moveTarget(snap, dest, words);
      if (destination === null) return gone;
      return {
        op: { kind: "move", targets, to: destination.to },
        subject,
        wordIds: kept.map((entry) => entry.wordId),
      };
    }
    case "insertGap": {
      const entry = findEntry(snap.projection, body.after);
      if (!entry) return gone;
      const point = gapPointAfterWord(snap.state, snap.projection, entry.key);
      if (!point.ok) return { drop: messageFor(subject, point.message) };
      return {
        op: { kind: "insertGap", at: point.point, seconds: body.seconds },
        subject,
        wordIds: [entry.wordId],
      };
    }
    case "split": {
      const entry = findEntry(snap.projection, body.word);
      if (!entry) return gone;
      return {
        op: { kind: "setParagraphBreak", atSeconds: entry.start, on: true },
        subject,
        wordIds: [entry.wordId],
      };
    }
    case "undo":
      if (snap.view.undo == null) return silent;
      return { op: { kind: "undo" }, subject, wordIds: [] };
    case "redo":
      if (snap.view.redo == null) return silent;
      return { op: { kind: "redo" }, subject, wordIds: [] };
    case "jump": {
      const row = snap.view.history?.find((entry) => entry.seq === body.targetSeq);
      if (row === undefined) return gone;
      if (row.state === "current") return silent;
      return { op: { kind: "jump", targetSeq: body.targetSeq }, subject, wordIds: [] };
    }
    case "prepared":
      return { op: body.op, subject, wordIds: body.wordIds };
  }
}

function sameWords(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((id, index) => id === b[index]);
}

/** Reads the view of `root`. Returns null when the read fails or the answer is not a view. */
async function fetchView(root: string | null): Promise<ServerView | null> {
  if (!root) return null;
  try {
    const fresh: unknown = await getSequence(root);
    return isSequenceView(fresh) ? fresh : null;
  } catch {
    return null;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Owns the Edit view: the transcript document derived from the newest
 * acknowledged sequence, an intent queue that sends one operation at a time,
 * and the save state with Undo and Redo names.
 *
 * Intents name words by key, not by index. Just before each send, an intent
 * resolves against the newest acknowledged view. A lost answer retries the
 * same request. A conflict (409) re-resolves an edit once, and never retries
 * Undo or Redo. A refusal (422) drops the intent and refreshes the view.
 */
export function useSequence(root: string | null): SequenceController {
  const [view, setView] = useState<SequenceViewWithWarning | null>(null);
  // The root whose first read has ended. A root that differs is still loading.
  const [loadedRoot, setLoadedRoot] = useState<string | null>(null);
  const [pending, setPending] = useState(0);
  const [saveState, setSaveState] = useState<SequenceSaveState>("idle");
  const [failure, setFailure] = useState<string | null>(null);

  const viewRef = useRef<SequenceViewWithWarning | null>(null);
  const queueRef = useRef<Intent[]>([]);
  const busyRef = useRef(false);
  const loadingRef = useRef(false);
  const inFlightRef = useRef<Promise<void> | null>(null);
  const epochRef = useRef(0);
  const rootRef = useRef(root);
  const viewRootRef = useRef<string | null>(null);
  const failureRef = useRef<string | null>(null);
  const drainRef = useRef<() => Promise<void>>(async () => undefined);
  const reloadRef = useRef<(nextRoot?: string) => Promise<void>>(async () => undefined);
  const loadFailedRef = useRef(false);
  const viewVersionRef = useRef(0);
  const retryLoadRef = useRef<() => Promise<boolean>>(async () => false);
  const retryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // The reload read in flight: its root and epoch. It owns that root's loading state.
  const fetchingRef = useRef<{ root: string; epoch: number } | null>(null);

  const setFailureText = useCallback((text: string | null) => {
    failureRef.current = text;
    setFailure(text);
  }, []);

  /** Adopts a view when no newer reload has started since. A missing warning keeps the last one. */
  const adopt = useCallback((next: unknown, epoch: number) => {
    if (epoch !== epochRef.current) return;
    setLoadedRoot(rootRef.current);
    if (!isSequenceView(next)) {
      viewRef.current = null;
      viewRootRef.current = rootRef.current;
      setView(null);
      return;
    }
    const warning =
      next.sourceWarning === undefined
        ? (viewRef.current?.sourceWarning ?? null)
        : next.sourceWarning;
    const merged: SequenceViewWithWarning = { ...next, sourceWarning: warning };
    viewRef.current = merged;
    viewRootRef.current = rootRef.current;
    viewVersionRef.current += 1;
    setView(merged);
  }, []);

  const snapshot = useMemo(() => snapshotOf(view), [view]);

  const document = useMemo(() => {
    if (snapshot === null || snapshot.view.transcriptVersion === null) return null;
    return toTranscriptDocument(snapshot.state, snapshot.projection).document;
  }, [snapshot]);
  const projection = useMemo(() => snapshot?.projection ?? EMPTY_PROJECTION, [snapshot]);
  const totals = useMemo(
    () => (snapshot === null ? null : summarizeSequence(snapshot.state)),
    [snapshot],
  );
  const cleanupInput = useMemo<CleanupInput | null>(() => {
    if (snapshot === null) return null;
    const input = recordedCutInput(snapshot.state.items, snapshot.projection);
    return {
      ...input,
      state: { ...snapshot.state, sourceDurationSeconds: input.sourceDurationSeconds },
    };
  }, [snapshot]);

  // A layout effect, not a passive one: the Edit view's selection follow is a
  // passive effect of a child, and it must read the newest view. Layout
  // effects of every component run before any passive effect.
  const snapshotRef = useRef(snapshot);
  const documentRef = useRef(document);
  useLayoutEffect(() => {
    snapshotRef.current = snapshot;
    documentRef.current = document;
  });
  useEffect(() => {
    rootRef.current = root;
  });

  // A new project must not inherit the previous projection, totals or caret
  // while its own view is still loading.
  useLayoutEffect(() => {
    if (root !== viewRootRef.current && viewRef.current !== null) {
      viewRef.current = null;
      setView(null);
    }
  }, [root]);

  // Loads the view for the current root; every project open also calls
  // reload(), which wins ties through the epoch.
  useEffect(() => {
    if (!root) return;
    const epoch = epochRef.current;
    const version = viewVersionRef.current;
    let cancelled = false;
    void (async () => {
      try {
        const fresh: unknown = await getSequence(root);
        if (cancelled || epoch !== epochRef.current) return;
        // A reload read of this root owns the view: it ends the loading state.
        const fetching = fetchingRef.current;
        if (fetching !== null && fetching.root === root && fetching.epoch === epoch) return;
        if (!isSequenceView(fresh)) {
          setLoadedRoot(root);
          return;
        }
        adopt(fresh, epoch);
        setSaveState("saved");
      } catch {
        // A newer load or acknowledgement already owns this root's view.
        if (cancelled || epoch !== epochRef.current || viewVersionRef.current !== version) return;
        setLoadedRoot(root);
        viewRef.current = null;
        setView(null);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [root, adopt]);

  const settle = useCallback(() => {
    setSaveState(failureRef.current !== null ? "error" : "saved");
  }, []);

  const takeHead = useCallback(() => {
    queueRef.current.shift();
    setPending(queueRef.current.length);
  }, []);

  const failWith = useCallback(
    (message: string, options: IntentOptions) => {
      setFailureText(message);
      setSaveState("error");
      options.onFail?.();
    },
    [setFailureText],
  );

  /**
   * Fetches the view again after a failed reload. It runs only when no edit is
   * queued or in flight, so a late read cannot overwrite a newer acknowledgement.
   */
  const retryLoad = useCallback(async (): Promise<boolean> => {
    if (!rootRef.current || busyRef.current || loadingRef.current) return false;
    if (queueRef.current.length > 0) return false;
    const epoch = epochRef.current;
    const version = viewVersionRef.current;
    const rootAtStart = rootRef.current;
    const fresh = await fetchView(rootAtStart);
    // A newer view arrived meanwhile (an acknowledgement): this read is older.
    if (epoch !== epochRef.current || viewVersionRef.current !== version) {
      return false;
    }
    if (fresh === null) {
      setLoadedRoot(rootAtStart);
      return false;
    }
    loadFailedRef.current = false;
    adopt(fresh, epoch);
    if (failureRef.current === LOAD_FAILED_MESSAGE) setFailureText(null);
    settle();
    return true;
  }, [adopt, setFailureText, settle]);

  /** Fetches again after each delay in turn, until one fetch succeeds. */
  const armLoadRetry = useCallback(function arm(step: number): void {
    if (step >= LOAD_RETRY_DELAYS_MS.length) return;
    if (retryTimerRef.current !== null) clearTimeout(retryTimerRef.current);
    retryTimerRef.current = setTimeout(() => {
      retryTimerRef.current = null;
      void retryLoadRef.current().then((ok) => {
        if (!ok) arm(step + 1);
      });
    }, LOAD_RETRY_DELAYS_MS[step] ?? 0);
  }, []);

  /** Sends the queued intents one at a time, in order. */
  const drain = useCallback(async function drainQueue(): Promise<void> {
    if (busyRef.current || loadingRef.current) return;
    busyRef.current = true;
    const epoch = epochRef.current;
    try {
      while (queueRef.current.length > 0) {
        if (epoch !== epochRef.current) return;
        const intent = queueRef.current[0]!;

        if (intent.prepared === null) {
          const snap = snapshotOf(viewRef.current);
          if (snap === null) {
            takeHead();
            continue;
          }
          const resolved = resolveIntent(intent.body, snap);
          if ("drop" in resolved) {
            takeHead();
            if (resolved.drop !== "") failWith(resolved.drop, intent.options);
            continue;
          }
          const bound = intent.body.kind === "prepared" ? intent.body.bound : undefined;
          intent.prepared = bound === undefined
            ? {
                ...resolved,
                sequenceId: snap.view.sequenceId ?? "",
                expectedRevision: snap.view.revision,
              }
            : { ...resolved, sequenceId: bound.sequenceId, expectedRevision: bound.revision };
        }
        const prepared = intent.prepared;

        setSaveState("saving");
        let outcome: SequenceOperationResult | null = null;
        const call = postSequenceOperation({
          root: rootRef.current ?? "",
          opId: intent.opId,
          sequenceId: prepared.sequenceId,
          expectedRevision: prepared.expectedRevision,
          op: prepared.op,
        });
        inFlightRef.current = call.then(
          () => undefined,
          () => undefined,
        );
        try {
          outcome = await call;
        } catch {
          outcome = null;
        } finally {
          inFlightRef.current = null;
        }

        // A switch owns the queue, the failure text and the save state now.
        if (epoch !== epochRef.current) return;

        if (outcome === null) {
          // Transport failure: resend the same request, with the same opId.
          intent.attempts += 1;
          if (intent.attempts <= RETRY_DELAYS_MS.length) {
            setSaveState("retrying");
            await sleep(RETRY_DELAYS_MS[intent.attempts - 1] ?? 0);
            continue;
          }
          // The reload drops every queued edit, so each one is named and told.
          const dropped = queueRef.current.splice(0);
          setPending(0);
          const extra = dropped.length - 1;
          setFailureText(
            extra === 0
              ? messageFor(prepared.subject, UNREACHABLE_REASON)
              : `${prepared.subject} and ${extra} more ${extra === 1 ? "edit" : "edits"}. ${RETRY_HINT}`,
          );
          setSaveState("error");
          for (const item of dropped) item.options.onFail?.();
          void reloadRef.current();
          return;
        }

        if (outcome.ok) {
          takeHead();
          adopt(outcome.view, epoch);
          // An acknowledgement is a fresh view, so an older failed load is over.
          loadFailedRef.current = false;
          if (failureRef.current === LOAD_FAILED_MESSAGE) setFailureText(null);
          intent.options.onAck?.();
          continue;
        }

        if (outcome.status === 422) {
          takeHead();
          const code = "code" in outcome ? outcome.code : "";
          if (code !== "nothing-to-undo" && code !== "nothing-to-redo") {
            failWith(messageFor(prepared.subject, withHint(outcome.message)), intent.options);
          }
          const fresh = await fetchView(rootRef.current);
          if (fresh !== null) adopt(fresh, epoch);
          continue;
        }

        if (outcome.status === 409) {
          const fresh = await fetchView(rootRef.current);
          if (epoch !== epochRef.current) return;
          if (fresh !== null) adopt(fresh, epoch);
          const retry = fresh === null ? null : snapshotOf(viewRef.current);
          const isHistory =
            intent.body.kind === "undo" ||
            intent.body.kind === "redo" ||
            intent.body.kind === "jump";
          if (isHistory || intent.body.kind === "prepared" || intent.retried || retry === null) {
            takeHead();
            failWith(messageFor(prepared.subject, CHANGED_REASON), intent.options);
            continue;
          }
          const again = resolveIntent(intent.body, retry);
          if ("drop" in again) {
            takeHead();
            if (again.drop !== "") failWith(again.drop, intent.options);
            continue;
          }
          if (!sameWords(again.wordIds, prepared.wordIds)) {
            takeHead();
            failWith(messageFor(prepared.subject, CHANGED_REASON), intent.options);
            continue;
          }
          intent.opId = crypto.randomUUID();
          intent.retried = true;
          intent.prepared = {
            ...again,
            sequenceId: retry.view.sequenceId ?? "",
            expectedRevision: retry.view.revision,
          };
          continue;
        }

        takeHead();
        // The 410 old-project text is complete as it is; other server texts get the hint.
        const reason =
          "message" in outcome
            ? outcome.status === 410
              ? outcome.message
              : withHint(outcome.message)
            : UNREACHABLE_REASON;
        failWith(messageFor(prepared.subject, reason), intent.options);
      }
    } finally {
      busyRef.current = false;
      if (epoch !== epochRef.current) {
        // The switch's reload may have ended while this drain still held the queue.
        if (!loadingRef.current && queueRef.current.length > 0) void drainRef.current();
      } else if (!loadingRef.current) {
        settle();
      }
    }
  }, [adopt, failWith, setFailureText, settle, takeHead]);

  useEffect(() => {
    drainRef.current = drain;
  }, [drain]);

  const enqueue = useCallback(
    (body: IntentBody, options: IntentOptions = {}) => {
      // A user action after a failed reload fetches the view again.
      if (loadFailedRef.current) void retryLoadRef.current();
      queueRef.current.push({
        opId: crypto.randomUUID(),
        body,
        options,
        prepared: null,
        attempts: 0,
        retried: false,
      });
      setPending(queueRef.current.length);
      // A user action ends the previous failure message.
      setFailureText(null);
      setSaveState("saving");
      void drain();
    },
    [drain, setFailureText],
  );

  const applyPrepared = useCallback(
    (op: Operation, subject: string, options: IntentOptions = {}) => {
      enqueue({ kind: "prepared", op, subject, wordIds: [], bound: options.bound }, options);
    },
    [enqueue],
  );

  const keysAt = useCallback((fromIndex: number, toIndex: number): WordKey[] => {
    const snap = snapshotRef.current;
    return snap === null ? [] : keysInRange(snap, fromIndex, toIndex);
  }, []);

  const selectionTargets = useCallback(
    (fromIndex: number, toIndex: number): SelectionTargets | null => {
      const snap = snapshotRef.current;
      if (snap === null) {
        return null;
      }
      return targetsForRange(snap.projection, fromIndex, toIndex);
    },
    [],
  );

  const indexRangeOf = useCallback((keys: readonly WordKey[]): IndexRange | null => {
    const snap = snapshotRef.current;
    if (snap === null || keys.length === 0) return null;
    let fromIndex = Number.POSITIVE_INFINITY;
    let toIndex = -1;
    for (const key of keys) {
      const entry = findEntry(snap.projection, key);
      if (!entry) return null;
      const index = indexOfEntry(snap, entry);
      fromIndex = Math.min(fromIndex, index);
      toIndex = Math.max(toIndex, index);
    }
    return { fromIndex, toIndex };
  }, []);

  const removeKeys = useCallback(
    (keys: readonly WordKey[], options?: IntentOptions) => {
      const snap = snapshotRef.current;
      if (snap === null) return;
      const words = uniqueKeys(keys);
      if (words.length === 0) return;
      enqueue({ kind: "cut", words, texts: textsFor(snap, words) }, options);
    },
    [enqueue],
  );

  const restoreKeys = useCallback(
    (keys: readonly WordKey[], options?: IntentOptions) => {
      const snap = snapshotRef.current;
      if (snap === null) return;
      const words = uniqueKeys(keys);
      if (words.length === 0) return;
      enqueue({ kind: "restore", words, texts: textsFor(snap, words) }, options);
    },
    [enqueue],
  );

  const moveKeys = useCallback(
    (keys: readonly WordKey[], direction: 1 | -1, options?: IntentOptions) => {
      const snap = snapshotRef.current;
      if (snap === null) return;
      const words = uniqueKeys(keys);
      if (words.length === 0) return;
      enqueue(
        { kind: "move", words, texts: textsFor(snap, words), to: { step: direction } },
        options,
      );
    },
    [enqueue],
  );

  const insertSilenceAt = useCallback(
    (key: WordKey, seconds: number, options?: IntentOptions) => {
      if (!Number.isFinite(seconds) || seconds <= 0) return;
      const snap = snapshotRef.current;
      if (snap === null) return;
      enqueue(
        { kind: "insertGap", after: key, seconds, texts: textsFor(snap, [key]) },
        options,
      );
    },
    [enqueue],
  );

  const splitAt = useCallback(
    (key: WordKey, options?: IntentOptions) => {
      if (snapshotRef.current === null) return;
      enqueue({ kind: "split", word: key }, options);
    },
    [enqueue],
  );

  const removeRange = useCallback(
    (fromIndex: number, toIndex: number) => {
      removeKeys(keysAt(fromIndex, toIndex));
    },
    [keysAt, removeKeys],
  );

  const removeRanges = useCallback(
    (ranges: readonly IndexRange[]) => {
      const keys = ranges.flatMap(({ fromIndex, toIndex }) => keysAt(fromIndex, toIndex));
      removeKeys(keys);
    },
    [keysAt, removeKeys],
  );

  const restore = useCallback(
    (fromIndex: number, toIndex: number) => {
      restoreKeys(keysAt(fromIndex, toIndex));
    },
    [keysAt, restoreKeys],
  );

  const insertSilence = useCallback(
    (afterWordId: string, seconds: number) => {
      const snap = snapshotRef.current;
      const doc = documentRef.current;
      if (snap === null || doc === null) return;
      const index = doc.words.findIndex((word) => word.id === afterWordId);
      const key = index < 0 ? null : keyAt(snap.projection, index);
      if (!key) return;
      insertSilenceAt(key, seconds);
    },
    [insertSilenceAt],
  );

  const splitSegment = useCallback(
    (beforeWordId: string) => {
      const snap = snapshotRef.current;
      const doc = documentRef.current;
      if (snap === null || doc === null) return;
      const index = doc.words.findIndex((word) => word.id === beforeWordId);
      const key = index < 0 ? null : keyAt(snap.projection, index);
      if (!key) return;
      splitAt(key);
    },
    [splitAt],
  );

  const moveRange = useCallback(
    (fromIndex: number, toIndex: number, targetIndex: number) => {
      const snap = snapshotRef.current;
      const doc = documentRef.current;
      if (snap === null || doc === null) return;
      if (
        !Number.isInteger(fromIndex) ||
        !Number.isInteger(toIndex) ||
        !Number.isInteger(targetIndex) ||
        fromIndex < 0 ||
        toIndex < fromIndex ||
        toIndex >= snap.projection.length
      ) {
        return;
      }
      const words = keysInRange(snap, fromIndex, toIndex);
      if (words.length === 0) return;
      const blockLength = toIndex - fromIndex + 1;
      const maxTarget = doc.words.length - blockLength;
      const target = Math.min(Math.max(targetIndex, 0), maxTarget);
      if (target === fromIndex) return;
      const destIndex = target <= fromIndex ? target : target + blockLength;
      const dest = destIndex < snap.projection.length ? keyAt(snap.projection, destIndex) : null;
      enqueue({ kind: "move", words, texts: textsFor(snap, words), to: { dest } });
    },
    [enqueue],
  );

  const undo = useCallback(() => {
    const hasEdit = queueRef.current.some(
      (intent) => intent.body.kind !== "undo" && intent.body.kind !== "redo",
    );
    if (viewRef.current?.undo == null && !hasEdit) return;
    enqueue({ kind: "undo" });
  }, [enqueue]);

  const redo = useCallback(() => {
    const hasEdit = queueRef.current.some(
      (intent) => intent.body.kind !== "undo" && intent.body.kind !== "redo",
    );
    if (viewRef.current?.redo == null && !hasEdit) return;
    enqueue({ kind: "redo" });
  }, [enqueue]);

  const jumpTo = useCallback(
    (seq: number) => {
      const current = viewRef.current;
      if (current === null || !Number.isSafeInteger(seq) || seq < 1) return;
      const row = current.history?.find((entry) => entry.seq === seq);
      if (row === undefined) {
        failWith(messageFor(JUMP_SUBJECT, CHANGED_REASON), {});
        return;
      }
      if (row.state === "current") return;
      enqueue({ kind: "jump", targetSeq: seq });
    },
    [enqueue, failWith],
  );

  const dismissSaveMessage = useCallback(() => {
    setFailureText(null);
    if (queueRef.current.length === 0) settle();
  }, [setFailureText, settle]);

  const reload = useCallback(
    async (nextRoot?: string) => {
      const target = nextRoot ?? rootRef.current;
      if (nextRoot !== undefined) {
        const previousRoot = rootRef.current;
        rootRef.current = nextRoot;
        setFailureText(null);
        if (nextRoot !== previousRoot && viewRootRef.current !== nextRoot) {
          viewRef.current = null;
          setView(null);
        }
      }
      const epoch = epochRef.current + 1;
      epochRef.current = epoch;
      queueRef.current = [];
      setPending(0);
      if (!target) {
        loadingRef.current = false;
        viewRef.current = null;
        setView(null);
        setSaveState("idle");
        return;
      }
      loadingRef.current = true;
      // A request in flight commits first, so the fetch below shows its result.
      const inFlight = inFlightRef.current;
      if (inFlight !== null) await inFlight;
      if (epoch !== epochRef.current) return;
      fetchingRef.current = { root: target, epoch };
      const fresh = await fetchView(target);
      if (fetchingRef.current?.epoch === epoch) fetchingRef.current = null;
      if (epoch !== epochRef.current) return;
      loadingRef.current = false;
      // The read for target has ended, whatever it found.
      if (target === rootRef.current) setLoadedRoot(target);
      if (fresh !== null) {
        loadFailedRef.current = false;
        adopt(fresh, epoch);
        if (failureRef.current === LOAD_FAILED_MESSAGE) setFailureText(null);
      } else if (viewRootRef.current !== target || viewRef.current === null) {
        // Another project, or nothing to keep: the transcript goes. A view
        // already adopted for this root stays, even when this read failed.
        viewRef.current = null;
        setView(null);
      } else {
        // Keep the last acknowledged view, name the failure, and fetch again later.
        loadFailedRef.current = true;
        if (failureRef.current === null) setFailureText(LOAD_FAILED_MESSAGE);
        armLoadRetry(0);
      }
      settle();
      void drainRef.current();
    },
    [adopt, armLoadRetry, setFailureText, settle],
  );

  useEffect(() => {
    reloadRef.current = reload;
  }, [reload]);

  /**
   * Reloads for Cleanup without clearing queued edits. A null read keeps the
   * last view; only the latest request for the current root adopts a new one.
   */
  const reloadForCleanup = useCallback(
    async (nextRoot?: string): Promise<"loaded" | "absent" | "failed" | "superseded"> => {
      const target = nextRoot ?? rootRef.current;
      if (!target || target !== rootRef.current) return "superseded";
      if (
        busyRef.current ||
        loadingRef.current ||
        queueRef.current.length > 0 ||
        inFlightRef.current !== null
      ) {
        return "superseded";
      }
      const epoch = epochRef.current;
      const version = viewVersionRef.current;
      const rootAtStart = rootRef.current;
      const fresh = await fetchView(target);
      if (fresh === null) return "failed";
      if (
        rootRef.current !== rootAtStart ||
        epoch !== epochRef.current ||
        viewVersionRef.current !== version ||
        busyRef.current ||
        loadingRef.current ||
        queueRef.current.length > 0 ||
        inFlightRef.current !== null
      ) {
        return "superseded";
      }
      adopt(fresh, epoch);
      return fresh.sequenceId === null || fresh.transcriptVersion === null ? "absent" : "loaded";
    },
    [adopt],
  );

  useEffect(() => {
    retryLoadRef.current = retryLoad;
  }, [retryLoad]);

  useEffect(
    () => () => {
      if (retryTimerRef.current !== null) clearTimeout(retryTimerRef.current);
    },
    [],
  );

  return {
    document,
    loading: root !== null && root !== "" && loadedRoot !== root,
    projection,
    editSummary: totals,
    sequenceId: view?.sequenceId ?? null,
    revision: view?.revision ?? null,
    dirty: pending > 0,
    saveState,
    saveMessage: failure,
    canUndo: view?.undo != null,
    canRedo: view?.redo != null,
    undoLabel: view?.undo?.label ?? null,
    redoLabel: view?.redo?.label ?? null,
    history: view?.history ?? EMPTY_HISTORY,
    sourceWarning: view?.sourceWarning ?? null,
    transcriptVersion: view?.transcriptVersion ?? null,
    keysAt,
    indexRangeOf,
    selectionTargets,
    removeKeys,
    restoreKeys,
    moveKeys,
    insertSilenceAt,
    splitAt,
    removeRange,
    removeRanges,
    applyPrepared,
    restore,
    insertSilence,
    splitSegment,
    moveRange,
    undo,
    redo,
    jumpTo,
    dismissSaveMessage,
    reload,
    cleanupInput,
    reloadForCleanup,
  };
}
