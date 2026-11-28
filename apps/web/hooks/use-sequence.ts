import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { TranscriptDocument } from "@verbal/core/browser";
import type { SequenceView } from "@verbal/core/project-db";
import {
  boundaryBefore,
  gapPointAfterWord,
  resolveCut,
  resolveMove,
  resolveRestoreKeys,
  toTranscriptDocument,
  type Operation,
  type Point,
  type ProjectedWord,
  type SequenceState,
  type SourceWord,
} from "@verbal/sequence";
import { getSequence, postSequenceOperation } from "../lib/api-client";

/** An inclusive range of word indices. */
export type IndexRange = {
  fromIndex: number;
  toIndex: number;
};

export type SequenceSaveState = "idle" | "saving" | "saved" | "error";

/** The editable transcript, saved as sequence operations. */
export type SequenceController = {
  /** The current document, or null when no project is open. */
  document: TranscriptDocument | null;
  /** The active sequence id, or null when no project is open. */
  sequenceId: string | null;
  /** The newest acknowledged revision, or null when no project is open. */
  revision: number | null;
  /** True while intents are queued or a request is in flight. */
  dirty: boolean;
  saveState: SequenceSaveState;
  saveMessage: string | null;
  canUndo: boolean;
  canRedo: boolean;
  undoLabel: string | null;
  redoLabel: string | null;
  sourceWarning: string | null;
  /** Cuts the kept words in [fromIndex, toIndex]. */
  removeRange: (fromIndex: number, toIndex: number) => void;
  /** Cuts every kept word in the ranges as one operation. */
  removeRanges: (ranges: readonly IndexRange[]) => void;
  /** Restores the removed words in [fromIndex, toIndex]. */
  restore: (fromIndex: number, toIndex: number) => void;
  /** Inserts air after a word by its document id. */
  insertSilence: (afterWordId: string, seconds: number) => void;
  /** Starts a new paragraph at a word by its document id. */
  splitSegment: (beforeWordId: string) => void;
  /** Moves an inclusive word block so it starts at targetIndex. */
  moveRange: (fromIndex: number, toIndex: number, targetIndex: number) => void;
  undo: () => void;
  redo: () => void;
  /** Reloads the newest acknowledged view, dropping queued intents. */
  reload: (root?: string) => Promise<void>;
};

/** The Edit view plus the linked-source warning. */
export type SequenceViewWithWarning = SequenceView & { sourceWarning: string | null };

/** One queued edit: the operation kind and the words it names, by word id. */
type WordRef = { wordId: string; occurrence: number };

type Intent =
  | { kind: "cut"; words: WordRef[]; texts: string[] }
  | { kind: "restore"; words: WordRef[]; texts: string[] }
  | { kind: "move"; words: WordRef[]; texts: string[]; dest: WordRef | null }
  | { kind: "insertGap"; after: WordRef; seconds: number; texts: string[] }
  | { kind: "split"; word: WordRef }
  | { kind: "undo" }
  | { kind: "redo" };

/** The newest acknowledged view, rebuilt for the pure sequence functions. */
type Snapshot = {
  view: SequenceViewWithWarning;
  state: SequenceState;
  /** Every transcript word, unique by word id. */
  words: SourceWord[];
  projection: ProjectedWord[];
};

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

function isSequenceView(value: unknown): value is SequenceViewWithWarning {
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
  if (view === null || !isSequenceView(view) || view.sequenceId === null || view.sourceId === null) return null;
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

/** The ordinal of the entry among all same-word entries, whatever their state. */
function wordRefAt(projection: readonly ProjectedWord[], index: number): WordRef | null {
  const entry = projection[index];
  if (!entry) return null;
  let occurrence = 0;
  for (let i = 0; i < index; i += 1) {
    const other = projection[i];
    if (other && other.wordId === entry.wordId) occurrence += 1;
  }
  return { wordId: entry.wordId, occurrence };
}

/** `alpha beta …` when more words follow, `alpha beta` otherwise. */
function quotedWords(texts: readonly string[]): string {
  const shown = texts.slice(0, 3).join(" ");
  return texts.length > 3 ? `${shown} …` : shown;
}

function sortedByStart(words: readonly SourceWord[]): SourceWord[] {
  return [...words].sort((a, b) => a.start - b.start || a.end - b.end);
}

function namedFailure(verb: string, texts: readonly string[], reason: string): string {
  return texts.length === 0
    ? `Could not ${verb}: ${reason}`
    : `Could not ${verb} "${quotedWords(texts)}": ${reason}`;
}

const STALE_REVISION_MESSAGE = "the edit is stale";
const GONE_FROM_VIEW_MESSAGE = "a word is no longer in the view";

/**
 * Owns the Edit view: the transcript document derived from the newest
 * acknowledged sequence, an intent queue that sends one operation at a time,
 * and the save state with Undo and Redo names.
 *
 * Intents name words, not targets: just before each send, the intent resolves
 * against the newest acknowledged view, so quick edits survive item id
 * changes. An intent whose words left the view is dropped with a named
 * message. A stale revision reloads the view and retries the same intent
 * once; a refusal drops the intent with the server message.
 */
export function useSequence(root: string | null): SequenceController {
  const [view, setView] = useState<SequenceViewWithWarning | null>(null);
  const [pending, setPending] = useState(0);
  const [saveState, setSaveState] = useState<SequenceSaveState>("idle");
  const [saveMessage, setSaveMessage] = useState<string | null>(null);

  const viewRef = useRef<SequenceViewWithWarning | null>(null);
  const queueRef = useRef<Intent[]>([]);
  const busyRef = useRef(false);
  const epochRef = useRef(0);
  const rootRef = useRef(root);

  /** Adopts a fetched view when no newer reload has started since. */
  const adopt = useCallback((next: unknown, epoch: number) => {
    if (epoch !== epochRef.current) return;
    if (!isSequenceView(next)) {
      viewRef.current = null;
      setView(null);
      return;
    }
    viewRef.current = next;
    setView(next);
  }, []);

  const snapshot = useMemo(() => snapshotOf(view), [view]);

  const document = useMemo(() => {
    if (snapshot === null || snapshot.view.transcriptVersion === null) return null;
    return toTranscriptDocument(snapshot.state, snapshot.projection).document;
  }, [snapshot]);

  const snapshotRef = useRef(snapshot);
  const documentRef = useRef(document);
  useEffect(() => {
    snapshotRef.current = snapshot;
    documentRef.current = document;
    rootRef.current = root;
  });

  // Loads the view for the current root; every project open also calls
  // reload(), which wins ties through the epoch.
  useEffect(() => {
    if (!root) return;
    const epoch = epochRef.current;
    let cancelled = false;
    void (async () => {
      try {
        const fresh = (await getSequence(root)) as SequenceViewWithWarning;
        if (cancelled || epoch !== epochRef.current) return;
        adopt(fresh, epoch);
        setSaveState("saved");
      } catch {
        if (cancelled || epoch !== epochRef.current) return;
        viewRef.current = null;
        setView(null);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [root, adopt]);

  /** Resolves one intent against the snapshot into an operation. */
  const resolveIntent = useCallback(
    (intent: Intent, snap: Snapshot): { op: Operation; verb: string; texts: string[] } | { drop: string } => {
      const words = sortedByStart(snap.words);
      const indexOf = new Map(words.map((word, index) => [word.id, index] as const));
      switch (intent.kind) {
        case "cut": {
          const keys: string[] = [];
          for (const ref of intent.words) {
            const entry = findRefAny(snap.projection, ref);
            if (!entry) return { drop: namedFailure("cut", intent.texts, GONE_FROM_VIEW_MESSAGE) };
            if (entry.state !== "kept") continue;
            keys.push(entry.key);
          }
          if (keys.length === 0) return { drop: "" };
          const targets = resolveCut(snap.state, snap.projection, snap.words, keys);
          if (!Array.isArray(targets) || targets.length === 0) {
            return { drop: namedFailure("cut", intent.texts, GONE_FROM_VIEW_MESSAGE) };
          }
          return { op: { kind: "cut", targets }, verb: "cut", texts: intent.texts };
        }
        case "restore": {
          const keys: string[] = [];
          for (const ref of intent.words) {
            const entry = findRefAny(snap.projection, ref);
            if (!entry) return { drop: namedFailure("restore", intent.texts, GONE_FROM_VIEW_MESSAGE) };
            if (entry.state !== "removed") continue;
            keys.push(entry.key);
          }
          if (keys.length === 0) return { drop: "" };
          const resolved = resolveRestoreKeys(snap.state, snap.projection, snap.words, keys);
          if (!("targets" in resolved) || resolved.targets.length === 0) {
            return { drop: namedFailure("restore", intent.texts, GONE_FROM_VIEW_MESSAGE) };
          }
          return { op: { kind: "restore", targets: resolved.targets }, verb: "restore", texts: intent.texts };
        }
        case "move": {
          const keys: string[] = [];
          for (const ref of intent.words) {
            const entry = findRefAny(snap.projection, ref);
            if (!entry) return { drop: namedFailure("move", intent.texts, GONE_FROM_VIEW_MESSAGE) };
            if (entry.state !== "kept") continue;
            keys.push(entry.key);
          }
          if (keys.length === 0) return { drop: "" };
          const targets = resolveMove(snap.state, snap.projection, snap.words, keys);
          if (!Array.isArray(targets) || targets.length === 0) {
            return { drop: namedFailure("move", intent.texts, GONE_FROM_VIEW_MESSAGE) };
          }
          let to: Point;
          if (intent.dest === null) {
            to = null;
          } else {
            const entry = findRefAny(snap.projection, intent.dest);
            if (!entry || entry.itemId === null) {
              return { drop: namedFailure("move", intent.texts, GONE_FROM_VIEW_MESSAGE) };
            }
            const item = snap.state.items.find((candidate) => candidate.id === entry.itemId);
            if (!item) {
              return { drop: namedFailure("move", intent.texts, GONE_FROM_VIEW_MESSAGE) };
            }
            if (entry.state === "kept" && item.kind === "clip") {
              const sourceIndex = indexOf.get(entry.wordId);
              if (sourceIndex === undefined) {
                return { drop: namedFailure("move", intent.texts, GONE_FROM_VIEW_MESSAGE) };
              }
              const at = boundaryBefore(words, sourceIndex, snap.state.sourceDurationSeconds);
              to =
                Math.round(at * 1_000_000) > Math.round(item.inSeconds * 1_000_000)
                  ? { itemId: item.id, atSeconds: at }
                  : { itemId: item.id };
            } else {
              to = { itemId: item.id };
            }
          }
          return { op: { kind: "move", targets, to }, verb: "move", texts: intent.texts };
        }
        case "insertGap": {
          const entry = findRefAny(snap.projection, intent.after);
          if (!entry) return { drop: namedFailure("insert silence", intent.texts, GONE_FROM_VIEW_MESSAGE) };
          const point = gapPointAfterWord(snap.state, snap.projection, entry.key);
          if (!point.ok) return { drop: namedFailure("insert silence", intent.texts, point.message) };
          return {
            op: { kind: "insertGap", at: point.point, seconds: intent.seconds },
            verb: "insert silence",
            texts: intent.texts,
          };
        }
        case "split": {
          const entry = findRefAny(snap.projection, intent.word);
          if (!entry) return { drop: namedFailure("split", [], GONE_FROM_VIEW_MESSAGE) };
          return {
            op: { kind: "setParagraphBreak", atSeconds: entry.start, on: true },
            verb: "split",
            texts: [],
          };
        }
        case "undo":
          return { op: { kind: "undo" }, verb: "undo", texts: [] };
        case "redo":
          return { op: { kind: "redo" }, verb: "redo", texts: [] };
      }
    },
    [],
  );

  /** Sends the queued intents one at a time, in order. */
  const pump = useCallback(async () => {
    if (busyRef.current) return;
    busyRef.current = true;
    const epoch = epochRef.current;
    try {
      while (queueRef.current.length > 0) {
        if (epoch !== epochRef.current) return;
        const intent = queueRef.current[0]!;
        const snap = snapshotOf(viewRef.current);
        if (snap === null) {
          queueRef.current.shift();
          setPending(queueRef.current.length);
          if (queueRef.current.length === 0) setSaveState("saved");
          continue;
        }
        const resolved = resolveIntent(intent, snap);
        if ("drop" in resolved) {
          queueRef.current.shift();
          setPending(queueRef.current.length);
          if (resolved.drop !== "") {
            setSaveState("error");
            setSaveMessage(resolved.drop);
          } else if (queueRef.current.length === 0) {
            setSaveState("saved");
          }
          continue;
        }
        setSaveState("saving");
        setSaveMessage(null);
        let outcome: Awaited<ReturnType<typeof postSequenceOperation>>;
        try {
          outcome = await postSequenceOperation({
            root: rootRef.current ?? "",
            opId: crypto.randomUUID(),
            sequenceId: snap.view.sequenceId ?? "",
            expectedRevision: snap.view.revision,
            op: resolved.op,
          });
        } catch {
          setSaveState("error");
          setSaveMessage(namedFailure(resolved.verb, resolved.texts, "the server could not be reached"));
          return;
        }
        if (epoch !== epochRef.current) return;
        if (outcome.ok) {
          queueRef.current.shift();
          setPending(queueRef.current.length);
          adopt(outcome.view as SequenceViewWithWarning, epoch);
          if (queueRef.current.length === 0) {
            setSaveState("saved");
            setSaveMessage(null);
          }
          continue;
        }
        if (outcome.status === 409) {
          let fresh: SequenceViewWithWarning | null = null;
          try {
            if (rootRef.current) fresh = (await getSequence(rootRef.current)) as SequenceViewWithWarning;
          } catch {
            fresh = null;
          }
          if (epoch !== epochRef.current) return;
        if (fresh === null || fresh.sequenceId === null) {
            queueRef.current.shift();
            setPending(queueRef.current.length);
            setSaveState("error");
            setSaveMessage(namedFailure(resolved.verb, resolved.texts, STALE_REVISION_MESSAGE));
            continue;
          }
          adopt(fresh, epoch);
          const retry = snapshotOf(fresh);
          if (retry === null) {
            queueRef.current.shift();
            setPending(queueRef.current.length);
            setSaveState("error");
            setSaveMessage(namedFailure(resolved.verb, resolved.texts, STALE_REVISION_MESSAGE));
            continue;
          }
          const again = resolveIntent(intent, retry);
          if ("drop" in again) {
            queueRef.current.shift();
            setPending(queueRef.current.length);
            setSaveState("error");
            setSaveMessage(again.drop === "" ? namedFailure(resolved.verb, resolved.texts, STALE_REVISION_MESSAGE) : again.drop);
            continue;
          }
          let second: Awaited<ReturnType<typeof postSequenceOperation>>;
          try {
            second = await postSequenceOperation({
              root: rootRef.current ?? "",
              opId: crypto.randomUUID(),
              sequenceId: retry.view.sequenceId ?? "",
              expectedRevision: retry.view.revision,
              op: again.op,
            });
          } catch {
            setSaveState("error");
            setSaveMessage(namedFailure(resolved.verb, resolved.texts, "the server could not be reached"));
            return;
          }
          if (epoch !== epochRef.current) return;
          if (second.ok) {
            queueRef.current.shift();
            setPending(queueRef.current.length);
            adopt(second.view as SequenceViewWithWarning, epoch);
            if (queueRef.current.length === 0) {
              setSaveState("saved");
              setSaveMessage(null);
            }
            continue;
          }
          queueRef.current.shift();
          setPending(queueRef.current.length);
          setSaveState("error");
          setSaveMessage(
            second.status === 422
              ? namedFailure(resolved.verb, resolved.texts, second.message)
              : namedFailure(resolved.verb, resolved.texts, STALE_REVISION_MESSAGE),
          );
          continue;
        }
        queueRef.current.shift();
        setPending(queueRef.current.length);
        setSaveState("error");
        setSaveMessage(namedFailure(resolved.verb, resolved.texts, outcome.message));
      }
    } finally {
      busyRef.current = false;
    }
  }, [adopt, resolveIntent]);

  const enqueue = useCallback(
    (intent: Intent) => {
      queueRef.current.push(intent);
      setPending(queueRef.current.length);
      setSaveState("saving");
      void pump();
    },
    [pump],
  );

/** The word refs in `[fromIndex, toIndex]`, whatever their kept or removed state. */
function collectRefs(snapshot: Snapshot, fromIndex: number, toIndex: number): WordRef[] {
  const words: WordRef[] = [];
  const seen = new Set<string>();
  for (let index = fromIndex; index <= toIndex; index += 1) {
    const ref = wordRefAt(snapshot.projection, index);
    if (!ref) continue;
    const id = `${ref.wordId}#${ref.occurrence}`;
    if (seen.has(id)) continue;
    seen.add(id);
    words.push(ref);
  }
  return words;
}

/** The display texts of the refs in view order. */
function textsFor(snapshot: Snapshot, words: readonly WordRef[]): string[] {
  const texts: string[] = [];
  for (const ref of words) {
    const entry = findRefAny(snapshot.projection, ref);
    if (entry) texts.push(entry.text);
  }
  return texts;
}

  const removeRange = useCallback(
    (fromIndex: number, toIndex: number) => {
      const snap = snapshotRef.current;
      if (snap === null) return;
      const words = collectRefs(snap, fromIndex, toIndex);
      if (words.length === 0) return;
      enqueue({ kind: "cut", words, texts: textsFor(snap, words) });
    },
    [enqueue],
  );

  const removeRanges = useCallback(
    (ranges: readonly IndexRange[]) => {
      const snap = snapshotRef.current;
      if (snap === null) return;
      const words: WordRef[] = [];
      const seen = new Set<string>();
      for (const { fromIndex, toIndex } of ranges) {
        for (const ref of collectRefs(snap, fromIndex, toIndex)) {
          const id = `${ref.wordId}#${ref.occurrence}`;
          if (seen.has(id)) continue;
          seen.add(id);
          words.push(ref);
        }
      }
      if (words.length === 0) return;
      enqueue({ kind: "cut", words, texts: textsFor(snap, words) });
    },
    [enqueue],
  );

  const restore = useCallback(
    (fromIndex: number, toIndex: number) => {
      const snap = snapshotRef.current;
      if (snap === null) return;
      const words = collectRefs(snap, fromIndex, toIndex);
      if (words.length === 0) return;
      enqueue({ kind: "restore", words, texts: textsFor(snap, words) });
    },
    [enqueue],
  );

  const insertSilence = useCallback(
    (afterWordId: string, seconds: number) => {
      if (!Number.isFinite(seconds) || seconds <= 0) return;
      const snap = snapshotRef.current;
      const doc = documentRef.current;
      if (snap === null || doc === null) return;
      const index = doc.words.findIndex((word) => word.id === afterWordId);
      const ref = index < 0 ? null : wordRefAt(snap.projection, index);
      if (!ref) return;
      enqueue({ kind: "insertGap", after: ref, seconds, texts: textsFor(snap, [ref]) });
    },
    [enqueue],
  );

  const splitSegment = useCallback(
    (beforeWordId: string) => {
      const snap = snapshotRef.current;
      const doc = documentRef.current;
      if (snap === null || doc === null) return;
      const index = doc.words.findIndex((word) => word.id === beforeWordId);
      const ref = index < 0 ? null : wordRefAt(snap.projection, index);
      if (!ref) return;
      enqueue({ kind: "split", word: ref });
    },
    [enqueue],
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
      const words = collectRefs(snap, fromIndex, toIndex);
      if (words.length === 0) return;
      const blockLength = toIndex - fromIndex + 1;
      const maxTarget = doc.words.length - blockLength;
      const target = Math.min(Math.max(targetIndex, 0), maxTarget);
      if (target === fromIndex) return;
      const destIndex = target <= fromIndex ? target : target + blockLength;
      const dest = destIndex < snap.projection.length ? wordRefAt(snap.projection, destIndex) : null;
      enqueue({ kind: "move", words, texts: textsFor(snap, words), dest });
    },
    [enqueue],
  );

  const undo = useCallback(() => {
    enqueue({ kind: "undo" });
  }, [enqueue]);

  const redo = useCallback(() => {
    enqueue({ kind: "redo" });
  }, [enqueue]);

  const reload = useCallback(
    async (nextRoot?: string) => {
      const target = nextRoot ?? rootRef.current;
      if (nextRoot !== undefined) rootRef.current = nextRoot;
      const epoch = epochRef.current + 1;
      epochRef.current = epoch;
      queueRef.current = [];
      setPending(0);
      if (!target) {
        viewRef.current = null;
        setView(null);
        setSaveMessage(null);
        setSaveState("idle");
        return;
      }
      try {
        const fresh = (await getSequence(target)) as SequenceViewWithWarning;
        if (epoch !== epochRef.current) return;
        adopt(fresh, epoch);
        setSaveMessage(null);
        setSaveState("saved");
      } catch {
        if (epoch !== epochRef.current) return;
        viewRef.current = null;
        setView(null);
      }
    },
    [adopt],
  );

  return {
    document,
    sequenceId: view?.sequenceId ?? null,
    revision: view?.revision ?? null,
    dirty: pending > 0,
    saveState,
    saveMessage,
    canUndo: view?.undo != null,
    canRedo: view?.redo != null,
    undoLabel: view?.undo?.label ?? null,
    redoLabel: view?.redo?.label ?? null,
    sourceWarning: view?.sourceWarning ?? null,
    removeRange,
    removeRanges,
    restore,
    insertSilence,
    splitSegment,
    moveRange,
    undo,
    redo,
    reload,
  };
}

/** The nth same-word entry in view order, whatever its state. */
function findRefAny(projection: readonly ProjectedWord[], ref: WordRef): ProjectedWord | undefined {
  let seen = -1;
  for (const entry of projection) {
    if (entry.wordId !== ref.wordId) continue;
    seen += 1;
    if (seen === ref.occurrence) return entry;
  }
  return undefined;
}
