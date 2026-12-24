import {
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type Dispatch,
  type SetStateAction,
} from "react";
import type { ProjectDocument, TranscriptDocument } from "@verbal/core/browser";
import type { ProjectLanguage } from "@verbal/core/project-db";
import { searchTranscript } from "@verbal/core/browser";
import type { Acceptance, CleanupProposal } from "@verbal/cleanup";
import type { SequenceController, WordKey } from "../hooks/use-sequence";
import type { CleanupReviewController } from "../hooks/use-cleanup-review";
import { waitForQueueIdle } from "../hooks/use-sequence";
import type { PaneId } from "../hooks/use-studio";
import type { ErrorCopy } from "../lib/error-copy";
import { freezeMaster as freezeMasterApi, postSequenceOperation } from "../lib/api-client";
import { useJob } from "../hooks/use-job";
import { usePlayEdit } from "../hooks/use-play-edit";
import { useReviewCards } from "../hooks/use-review-cards";
import { ReviewCards } from "./ReviewCards";
import { PunchInPanel, type PunchInFix } from "./PunchInPanel";
import { PlayEditControl } from "./PlayEditControl";
import { PreviewVoicePanel } from "./PreviewVoicePanel";
import { PlaybackScreen } from "./PlaybackScreen";
import { TranscriptEditor, type WordSelection } from "./TranscriptEditor";
import { SelectionCard } from "./SelectionCard";
import { EditSummary } from "./EditSummary";
import { CleanupReview } from "./CleanupReview";
import { UndoHistory } from "./UndoHistory";

/**
 * Names one search match for the creator, carrying the generated label when
 * the match touches a punch-in word (spec D10).
 */
export function searchMatchLabel(
  transcript: TranscriptDocument | null,
  match: WordSelection,
  cursor: number,
  count: number,
): string {
  const words = transcript?.words ?? [];
  let generated = false;
  for (let index = match.fromIndex; index <= match.toIndex; index += 1) {
    if (words[index]?.origin === "generated") {
      generated = true;
      break;
    }
  }
  return `Match ${cursor + 1} of ${count}${generated ? " (generated)" : ""}`;
}
import { EmptyState } from "./EmptyState";
import { PaneAlert } from "./PaneAlert";

/** Cleanups of the playback stop timer, one per video element. */
const playbackCleanups = new WeakMap<HTMLVideoElement, () => void>();

export type PlaybackStopRefs = {
  stopAt: { current: number | null };
  timer: { current: ReturnType<typeof setTimeout> | null };
};

/** Clears the timer and listeners of one attempt's playback. */
export function clearPlaybackStop(video: HTMLVideoElement, refs: PlaybackStopRefs): void {
  playbackCleanups.get(video)?.();
  refs.stopAt.current = null;
}

/**
 * Stops playback after the attempt's length, or earlier on a pause or seek, so
 * a missed timeupdate cannot leave the player running past the range.
 */
export function armPlaybackStop(
  video: HTMLVideoElement,
  seconds: number,
  refs: PlaybackStopRefs,
  ignoreSeeksUntil = 0,
): void {
  clearPlaybackStop(video, refs);
  const clear = () => {
    if (refs.timer.current !== null) {
      clearTimeout(refs.timer.current);
      refs.timer.current = null;
    }
    refs.stopAt.current = null;
    video.removeEventListener("pause", clear);
    video.removeEventListener("seeking", clear);
    playbackCleanups.delete(video);
  };
  const stop = () => {
    video.pause();
    clear();
  };
  const seeking = () => {
    if (Date.now() < ignoreSeeksUntil) return;
    clear();
  };
  video.addEventListener("pause", clear);
  video.addEventListener("seeking", seeking);
  playbackCleanups.set(video, clear);
  refs.timer.current = setTimeout(stop, Math.max(0, seconds * 1000));
}

const SHORT_VIEWPORT = "(max-height: 800px), (max-width: 900px)";
const PLAYER_COLLAPSE_KEY = "verbal.player.collapsed";

/** True while the viewport is short or narrow enough to fold the player. */
function viewportIsShort(): boolean {
  return typeof window.matchMedia === "function" && window.matchMedia(SHORT_VIEWPORT).matches;
}

/** The default follows a resize; the user's own toggle overrides it. */
function subscribeShortViewport(listener: () => void): () => void {
  if (typeof window.matchMedia !== "function") {
    return () => undefined;
  }
  const query = window.matchMedia(SHORT_VIEWPORT);
  query.addEventListener("change", listener);
  return () => query.removeEventListener("change", listener);
}

const playerCollapseListeners = new Set<() => void>();
/** Used only when storage is unavailable, so the toggle still works. */
let playerCollapseFallback: boolean | null = null;

/** The user's explicit toggle: the stored value, or null when none is set. */
function readPlayerCollapseOverride(): boolean | null {
  try {
    const stored = window.localStorage.getItem(PLAYER_COLLAPSE_KEY);
    if (stored === "true") {
      return true;
    }
    if (stored === "false") {
      return false;
    }
    return null;
  } catch {
    return playerCollapseFallback;
  }
}

function subscribePlayerCollapse(listener: () => void): () => void {
  playerCollapseListeners.add(listener);
  return () => {
    playerCollapseListeners.delete(listener);
  };
}

function writePlayerCollapseOverride(next: boolean): void {
  try {
    window.localStorage.setItem(PLAYER_COLLAPSE_KEY, String(next));
  } catch {
    playerCollapseFallback = next;
  }
  for (const listener of [...playerCollapseListeners]) {
    listener();
  }
}

export type EditWorkspaceProps = {
  /** True only while Edit is the active mode; hides the pane, not the state. */
  active: boolean;
  root: string;
  project: ProjectDocument | null;
  transcript: TranscriptDocument | null;
  /** The stored spoken language, which fills the preview voice language. */
  projectLanguage?: ProjectLanguage | null;
  /** The word selection, owned by the page so a transcript reload clears it. */
  selection: WordSelection | null;
  setSelection: Dispatch<SetStateAction<WordSelection | null>>;
  editing: SequenceController;
  proposals: readonly CleanupProposal[];
  acceptance: Acceptance;
  setProposals: Dispatch<SetStateAction<CleanupProposal[]>>;
  setAcceptance: (acceptance: Acceptance) => void;
  /** The review bound to the acknowledged view. Omitted in isolated fixtures. */
  cleanup?: CleanupReviewController;
  setMessage: (message: string | null) => void;
  guard: (run: () => Promise<void>, pane?: PaneId) => Promise<void>;  paneError: { pane: PaneId; copy: ErrorCopy } | null;
  onDismissPaneError: () => void;
  onTranscribe: () => void;
  onGoToIngest: () => void;
};

/**
 * The Edit workspace: playback, the editable transcript with search and the
 * structural edit toolbar, and the cleanup inspector. It owns the selection,
 * search, silence, and player state, which only Edit reads.
 */
/**
 * Publishes the sticky footer toolbar's real height as `--edit-toolbar-height`,
 * so the scroller's bottom scroll padding always clears it, whatever the row
 * count at the current width. It sets a CSS variable, not React state.
 */
export function useToolbarHeightVariable(active: boolean, hasTranscript: boolean): void {
  useEffect(() => {
    if (!active || !hasTranscript || typeof ResizeObserver === "undefined") {
      return;
    }
    const toolbar = document.querySelector<HTMLElement>(".toolbar--footer");
    if (toolbar === null) {
      return;
    }
    const root = document.documentElement;
    const apply = () => {
      root.style.setProperty("--edit-toolbar-height", `${toolbar.offsetHeight + 8}px`);
    };
    apply();
    const observer = new ResizeObserver(apply);
    observer.observe(toolbar);
    return () => {
      observer.disconnect();
      root.style.removeProperty("--edit-toolbar-height");
    };
  }, [active, hasTranscript]);
}

export function EditWorkspace({
  active,
  root,
  project,
  transcript,
  projectLanguage = null,
  selection,
  setSelection,
  editing,
  proposals,
  acceptance,
  setAcceptance,
  setMessage,
  cleanup,
  guard,
  paneError,
  onDismissPaneError,
  onTranscribe,
  onGoToIngest,
}: EditWorkspaceProps) {
  const { job } = useJob();
  const [silenceSeconds, setSilenceSeconds] = useState(1);
  const [query, setQuery] = useState("");
  const [matchCursor, setMatchCursor] = useState(0);
  const defaultPlayerCollapsed = useSyncExternalStore(
    subscribeShortViewport,
    viewportIsShort,
    () => false,
  );
  const playerCollapsedOverride = useSyncExternalStore(
    subscribePlayerCollapse,
    readPlayerCollapseOverride,
    () => null,
  );
  const playerCollapsed = playerCollapsedOverride ?? defaultPlayerCollapsed;
  const [activeWordId, setActiveWordId] = useState<string | null>(null);
  const [dismissedWarning, setDismissedWarning] = useState<string | null>(null);
  const [freezeResult, setFreezeResult] = useState<string | null>(null);
  // A freeze result belongs to one root, like the caret owner below.
  const [freezeOwner, setFreezeOwner] = useState(root);
  if (freezeOwner !== root) {
    setFreezeOwner(root);
    setFreezeResult(null);
  }
  const rootRef = useRef(root);
  useEffect(() => {
    rootRef.current = root;
  }, [root]);
  const [fixRequest, setFixRequest] = useState<{
    card: { takeId: string; scriptRevision: string; beatId: string };
    fix: PunchInFix;
  } | null>(null);
  /** A punch-in from the transcript selection; no card is bound to it. */
  const [punchRequest, setPunchRequest] = useState<PunchInFix & { id: string } | null>(null);
  const stopAtRef = useRef<number | null>(null);
  const playTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** The newest acknowledged controller, for work that starts after render. */
  const editingRef = useRef(editing);
  useEffect(() => {
    editingRef.current = editing;
  }, [editing]);
  const reviewCards = useReviewCards({
    root,
    revision: editing.revision,
    sequenceId: editing.sequenceId,
    queueIdle: () => !editing.dirty,
    applyPrepared: editing.applyPrepared,
    onRevised: () => editing.reload(root),
  });
  /**
   * Plays the edited revision in context: a render of the sequence through
   * the plain-export path, then the rendered file in the player. A revision
   * change marks the shown file stale and returns the player to the source.
   */
  const playEdit = usePlayEdit({
    root,
    sequenceId: editing.sequenceId,
    revision: editing.revision,
    transcriptVersion: editing.transcriptVersion,
  });
  const editUrl = playEdit.status.stage === "ready" ? playEdit.status.url : null;
  const missingEditItemId = playEdit.status.stage === "error" ? playEdit.status.itemId : null;
  /** A source-time seek requested while the edit plays; applied after the return to the source. */
  const pendingSeekRef = useRef<number | null>(null);
  /** A source attempt range requested while the edit plays; played after the return to the source. */
  const pendingRangeRef = useRef<{ start: number; end: number } | null>(null);
  /**
   * The keys of the selected words, taken from the view on screen when the
   * selection was made. Edits act on these keys, so a queued edit does not
   * shift them. The screen shows them as indices of the newest view.
   */
  const selectedKeysRef = useRef<WordKey[] | null>(null);
  const playerRef = useRef<HTMLVideoElement | null>(null);
  const transcriptCardRef = useRef<HTMLDivElement | null>(null);
  useToolbarHeightVariable(active, transcript !== null);
  const focusTokenRef = useRef(0);
  const [focusRequest, setFocusRequest] = useState<{ index: number; token: number } | undefined>(
    undefined,
  );
  const [displayedCaret, setDisplayedCaret] = useState(0);
  const editorKey = `${root}:${editing.sequenceId ?? ""}`;
  const caretOwner = active ? editorKey : "";
  const [trackedCaretOwner, setTrackedCaretOwner] = useState(caretOwner);
  if (trackedCaretOwner !== caretOwner) {
    setTrackedCaretOwner(caretOwner);
    setDisplayedCaret(0);
  }

  const hasMedia = project?.media !== undefined;
  const liveWords =
    transcript === null ? 0 : transcript.words.length - transcript.removedWordIds.length;

  useEffect(() => () => {
    const video = playerRef.current;
    if (video !== null) clearPlaybackStop(video, { stopAt: stopAtRef, timer: playTimerRef });
  }, []);

  /** Plays one attempt's source range in the Edit player and stops at its end. */
  function playRange(start: number, end: number): void {
    // An attempt range is in source time, so it never plays inside the edit.
    if (playEdit.playingEdit) {
      pendingRangeRef.current = { start, end };
      playEdit.backToSource();
      return;
    }
    const video = playerRef.current;
    if (video === null) return;
    const refs = { stopAt: stopAtRef, timer: playTimerRef };
    clearPlaybackStop(video, refs);
    video.currentTime = start;
    video.ontimeupdate = () => {
      if (stopAtRef.current !== null && video.currentTime >= stopAtRef.current) {
        video.pause();
      }
    };
    void video.play();
    armPlaybackStop(video, end - start, refs, Date.now() + 100);
    stopAtRef.current = end;
  }

  const matches = useMemo(
    () => (transcript === null ? [] : searchTranscript(transcript, query)),
    [transcript, query],
  );

  const selectionHasRemoved =
    selection !== null &&
    transcript !== null &&
    transcript.words
      .slice(selection.fromIndex, selection.toIndex + 1)
      .some((word) => transcript.removedWordIds.includes(word.id));

  const transcribing =
    job !== null &&
    job.kind === "transcribe" &&
    (job.status === "queued" || job.status === "running");

  /**
   * Sets the selection and records its word keys from the view on screen.
   * Every selection change goes through here.
   */
  function chooseSelection(next: WordSelection | null) {
    selectedKeysRef.current =
      next === null ? null : editing.keysAt(next.fromIndex, next.toIndex);
    setSelection(next);
  }

  /** The keys of the selection, or null when no word is selected. */
  function selectedKeys(): WordKey[] | null {
    if (selection === null || selectedKeysRef.current === null) {
      return null;
    }
    return selectedKeysRef.current.length > 0 ? selectedKeysRef.current : null;
  }

  /**
   * After each acknowledged change, the selection shows where its keys are.
   * The keys do not change, so queued edits act on the same words.
   */
  useEffect(() => {
    const keys = selectedKeysRef.current;
    if (keys === null || keys.length === 0 || selection === null) {
      return;
    }
    const range = editing.indexRangeOf(keys);
    if (range === null) {
      selectedKeysRef.current = null;
      setSelection(null);
      return;
    }
    if (range.fromIndex !== selection.fromIndex || range.toIndex !== selection.toIndex) {
      setSelection(range);
    }
    // Runs when the displayed transcript changes; the keys carry the selection.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [transcript]);

  function insertSilenceAtSelection() {
    return guard(async () => {
      const keys = selectedKeys();
      if (keys === null) {
        return;
      }

      editing.insertSilenceAt(keys[0] as WordKey, silenceSeconds, {
        onAck: () => setMessage(`Inserted ${silenceSeconds}s of silence`),
      });
    });
  }

  function splitAtSelection() {
    return guard(async () => {
      const keys = selectedKeys();
      if (keys === null) {
        return;
      }

      editing.splitAt(keys[0] as WordKey, {
        onAck: () => setMessage("Started a new segment"),
      });
    });
  }

  /** Moves the selected block by one block length. The selection follows the block. */
  function moveSelection(direction: 1 | -1) {
    return guard(async () => {
      const keys = selectedKeys();
      if (keys === null) {
        return;
      }

      editing.moveKeys(keys, direction);
    });
  }

  /**
   * Moves focus to the transcript listbox after the update. A toolbar button
   * disables itself once its selection is gone, and a disabled button drops focus.
   */
  function focusTranscript() {
    queueMicrotask(() => {
      transcriptCardRef.current?.querySelector<HTMLElement>('[role="listbox"]')?.focus();
    });
  }

  /** Asks the editor to place the caret on a word, once, with a fresh token. */
  function requestCaretAt(index: number) {
    if (index < 0) {
      return;
    }
    focusTokenRef.current += 1;
    setFocusRequest({ index, token: focusTokenRef.current });
  }

  /**
   * The word to put the caret on after removing `[fromIndex, toIndex]`: the
   * next kept word after the range, or the previous kept word when none follows.
   */
  function nextKeptIndexAfter(fromIndex: number, toIndex: number): number {
    if (transcript === null) {
      return -1;
    }
    const removed = new Set(transcript.removedWordIds);
    for (let index = fromIndex; index <= toIndex; index += 1) {
      const word = transcript.words[index];
      if (word !== undefined) {
        removed.add(word.id);
      }
    }
    for (let index = toIndex + 1; index < transcript.words.length; index += 1) {
      const word = transcript.words[index];
      if (word !== undefined && !removed.has(word.id)) {
        return index;
      }
    }
    for (let index = fromIndex - 1; index >= 0; index -= 1) {
      const word = transcript.words[index];
      if (word !== undefined && !removed.has(word.id)) {
        return index;
      }
    }
    return -1;
  }

  /** The first removed word in a range, or -1 when the range is all kept. */
  function firstRemovedIndex(fromIndex: number, toIndex: number): number {
    if (transcript === null) {
      return -1;
    }
    const removed = new Set(transcript.removedWordIds);
    for (let index = fromIndex; index <= toIndex; index += 1) {
      const word = transcript.words[index];
      if (word !== undefined && removed.has(word.id)) {
        return index;
      }
    }
    return -1;
  }

  /**
   * The first kept word in a range, or -1. The cut may not have acknowledged
   * yet when Restore runs, so its words still read as kept; removal never
   * reorders, so this is the same position the removed word will hold.
   */
  function firstKeptIndex(fromIndex: number, toIndex: number): number {
    if (transcript === null) {
      return -1;
    }
    const removed = new Set(transcript.removedWordIds);
    for (let index = fromIndex; index <= toIndex; index += 1) {
      const word = transcript.words[index];
      if (word !== undefined && !removed.has(word.id)) {
        return index;
      }
    }
    return -1;
  }

  function deleteSelection() {
    const keys = selectedKeys();
    if (selection === null || transcript === null || keys === null) {
      return;
    }

    const removedSet = new Set(transcript.removedWordIds);
    const removedCount = transcript.words
      .slice(selection.fromIndex, selection.toIndex + 1)
      .filter((word) => !removedSet.has(word.id)).length;

    const focusIndex = nextKeptIndexAfter(selection.fromIndex, selection.toIndex);
    editing.removeKeys(keys, {
      onAck: () =>
        setMessage(`Removed ${removedCount} ${removedCount === 1 ? "word" : "words"}`),
    });
    chooseSelection(null);
    focusTranscript();
    requestCaretAt(focusIndex);
  }

  function restoreRange(fromIndex: number, toIndex: number) {
    if (transcript === null) {
      return;
    }

    const removedSet = new Set(transcript.removedWordIds);
    const restoredCount = transcript.words
      .slice(fromIndex, toIndex + 1)
      .filter((word) => removedSet.has(word.id)).length;

    const isSelection =
      selection !== null && selection.fromIndex === fromIndex && selection.toIndex === toIndex;
    const keys =
      isSelection && selectedKeysRef.current !== null
        ? selectedKeysRef.current
        : editing.keysAt(fromIndex, toIndex);
    editing.restoreKeys(keys, {
      onAck: () => {
        if (restoredCount > 0) {
          setMessage(`Restored ${restoredCount} ${restoredCount === 1 ? "word" : "words"}`);
        }
      },
    });
    focusTranscript();
  }

  function restoreSelection() {
    if (selection === null) {
      return;
    }

    const removedFirst = firstRemovedIndex(selection.fromIndex, selection.toIndex);
    const focusIndex =
      removedFirst >= 0 ? removedFirst : firstKeptIndex(selection.fromIndex, selection.toIndex);
    restoreRange(selection.fromIndex, selection.toIndex);
    requestCaretAt(focusIndex);
  }

  /** The punch-in targets of the current selection, in the card path's shape. */
  const selectionTargets =
    selection === null
      ? null
      : editing.selectionTargets(selection.fromIndex, selection.toIndex);

  /** Opens the punch-in panel for a recorded-word selection, or refuses a generated one. */
  function openSelectionPunchIn() {
    if (selectionTargets === null) {
      return;
    }
    if (selectionTargets.hasGenerated) {
      setMessage("Punch in recorded speech only. Undo the earlier punch-in instead.");
      return;
    }
    setPunchRequest({
      id: crypto.randomUUID(),
      targets: selectionTargets.targets,
      text: selectionTargets.text,
    });
  }

  /** Selects the mapped words of one review row and seeks to its first word. */
  function selectCleanupRow(id: string) {
    const range = cleanup?.rowRange(id);
    if (range === undefined || range === null) return;
    chooseSelection({ fromIndex: range.fromIndex, toIndex: range.toIndex });
    if (playEdit.playingEdit) {
      playEdit.backToSource();
      pendingSeekRef.current = range.startSeconds;
      return;
    }
    if (playerRef.current !== null) playerRef.current.currentTime = range.startSeconds;
  }

  function freezeMaster() {
    return guard(async () => {
      setFreezeResult(null);
      const frozenRoot = root;
      const { master } = await freezeMasterApi(root);
      if (rootRef.current !== frozenRoot) return;
      const result =
        `Frozen master: ${master.masterDurationSeconds.toFixed(2)}s · ` +
        `${master.anchorWords.length} anchors · ${master.fingerprint.slice(0, 8)}`;
      setFreezeResult(result);
      setMessage(result);
    });
  }

  function announceMatch(cursor: number, ranges: readonly WordSelection[]) {
    const match = ranges[cursor];
    setMessage(
      match === undefined
        ? "No matches"
        : searchMatchLabel(transcript, match, cursor, ranges.length),
    );
  }

  function stepMatch(direction: 1 | -1) {
    if (matches.length === 0) {
      return;
    }

    const next = (matchCursor + direction + matches.length) % matches.length;
    setMatchCursor(next);
    announceMatch(next, matches);

    const match = matches[next];
    if (match !== undefined) {
      chooseSelection({ fromIndex: match.fromIndex, toIndex: match.toIndex });
    }
  }

  // Stay mounted in every mode so the selection and search survive a mode
  // switch, exactly as they did when they lived in Home. Only the pane hides.
  if (!active) {
    return null;
  }

  return (
    <>
      <section className="stage" aria-label="edit workspace">
        <div className="stage__scroll stage__scroll--edit">
          <header className="stage__head">
            <div>
              <h2>Edit</h2>
              <p className="stage__sub">Edit the video by editing its transcript.</p>
            </div>
            {transcript !== null && (
              <span className="pill">
                {liveWords.toLocaleString()} {liveWords === 1 ? "word" : "words"}
              </span>
            )}
          </header>

          {paneError?.pane === "edit" && (
            <PaneAlert
              message={paneError.copy.message}
              detail={paneError.copy.detail}
              onDismiss={onDismissPaneError}
            />
          )}

          {editing.sourceWarning !== null && editing.sourceWarning !== dismissedWarning && (
            <PaneAlert
              message={editing.sourceWarning}
              onDismiss={() => setDismissedWarning(editing.sourceWarning)}
            />
          )}

          {project === null ? (
            <EmptyState
              title="No Project Open"
              body="Open a project in Ingest to edit its transcript."
              action={{ label: "Go to Ingest", onClick: onGoToIngest }}
            />
          ) : !hasMedia ? (
            <EmptyState
              title="No Media Yet"
              body="Import a recording or file in Ingest, then transcribe it."
              action={{ label: "Go to Ingest", onClick: onGoToIngest }}
            />
          ) : (
            <>
              <div className="card card--flush" role="region" aria-label="Playback">
                <PlaybackScreen
                  key={playEdit.playingEdit ? "edit" : "source"}
                  transcript={transcript}
                  mediaUrl={
                    playEdit.playingEdit && editUrl !== null
                      ? editUrl
                      : `/api/media/file?root=${encodeURIComponent(root)}`
                  }
                  missingGeneratedItemId={missingEditItemId}
                  showTranscript={false}
                  onActiveWordChange={setActiveWordId}
                  onVideoReady={(video) => {
                    playerRef.current = video;
                    if (video !== null && pendingSeekRef.current !== null) {
                      video.currentTime = pendingSeekRef.current;
                      pendingSeekRef.current = null;
                    }
                    const range = pendingRangeRef.current;
                    if (video !== null && range !== null) {
                      pendingRangeRef.current = null;
                      playRange(range.start, range.end);
                    }
                  }}
                  waveformUrl={
                    playEdit.playingEdit
                      ? undefined
                      : `/api/media/waveform?root=${encodeURIComponent(root)}`
                  }
                  collapsed={playerCollapsed}
                  onToggleCollapsed={() => writePlayerCollapseOverride(!playerCollapsed)}
                  leadingControl={
                    <PlayEditControl
                      status={playEdit.status}
                      playingEdit={playEdit.playingEdit}
                      canPlay={editing.sequenceId !== null && editing.revision !== null}
                      onStart={() => {
                        void playEdit.start();
                      }}
                      onBackToSource={playEdit.backToSource}
                    />
                  }
                />
              </div>

              {transcript === null ? (
                editing.loading ? (
                  <EmptyState
                    title="Loading Transcript"
                    body="The transcript of this project is loading."
                  />
                ) : (
                  <EmptyState
                    title="No Transcript Yet"
                    body="Play and scrub the take now. Transcribe it here to edit the words."
                    action={{
                      label: transcribing ? "Transcribing…" : "Transcribe",
                      onClick: () => {
                        if (!transcribing) {
                          onTranscribe();
                        }
                      },
                    }}
                  />
                )
              ) : (
                <div
                  className="card"
                  role="region"
                  aria-label="Transcript editor"
                  ref={transcriptCardRef}
                >
                  <div className="card__head">
                    <h3>Transcript</h3>
                    <div className="toolbar">
                      <label className="search">
                        <span className="sr-only">Find in Transcript</span>
                        <input
                          autoComplete="off"
                          value={query}
                          onChange={(event) => {
                            const value = event.target.value;
                            setQuery(value);
                            setMatchCursor(0);
                            const nextMatches =
                              transcript === null ? [] : searchTranscript(transcript, value);
                            const first = nextMatches[0];
                            chooseSelection(
                              first === undefined
                                ? null
                                : { fromIndex: first.fromIndex, toIndex: first.toIndex },
                            );
                            if (value.trim() !== "") {
                              announceMatch(0, nextMatches);
                            }
                          }}
                          onKeyDown={(event) => {
                            if (event.key !== "Enter") {
                              return;
                            }
                            event.preventDefault();
                            stepMatch(event.shiftKey ? -1 : 1);
                          }}
                          placeholder="Find in Transcript…"
                        />
                      </label>
                      {query.trim() !== "" && (
                        <>
                          <span className="muted">
                            {matches.length === 0
                              ? "No matches"
                              : `${matchCursor + 1} of ${matches.length}`}
                          </span>
                          <button
                            type="button"
                            className="button button--ghost"
                            onClick={() => stepMatch(-1)}
                            disabled={matches.length === 0}
                            aria-label="Previous match"
                          >
                            ↑
                          </button>
                          <button
                            type="button"
                            className="button button--ghost"
                            onClick={() => stepMatch(1)}
                            disabled={matches.length === 0}
                            aria-label="Next match"
                          >
                            ↓
                          </button>
                        </>
                      )}
                    </div>
                  </div>

                  <TranscriptEditor
                    key={editorKey}
                    transcript={transcript}
                    selectedRange={selection}
                    onCaretChange={setDisplayedCaret}
                    matchedRanges={matches}
                    activeWordId={playEdit.playingEdit ? null : activeWordId}
                    onWordClick={(_wordId, index) => {
                      chooseSelection({ fromIndex: index, toIndex: index });

                      // The single transcript is also the transport: clicking a
                      // word seeks the player, exactly as the read-only copy did.
                      // Source times never address the edit, so a click while
                      // the edit plays returns to the source first and the
                      // pending seek lands once the source remounts.
                      const word = transcript?.words[index];
                      if (word === undefined) {
                        return;
                      }
                      if (playEdit.playingEdit) {
                        playEdit.backToSource();
                        pendingSeekRef.current = word.start;
                        return;
                      }
                      if (playerRef.current !== null) {
                        playerRef.current.currentTime = word.start;
                      }
                    }}
                    onSelectionChange={chooseSelection}
                    onSelectionClear={() => chooseSelection(null)}
                    onDeleteSelection={deleteSelection}
                    onRestore={restoreRange}
                    focusRequest={focusRequest}
                  />

                  <div className="toolbar toolbar--wrap toolbar--footer">
                    <label className="field field--inline">
                      Silence (s)
                      <input
                        autoComplete="off"
                        type="number"
                        min="0.1"
                        step="0.1"
                        value={silenceSeconds}
                        onChange={(event) => setSilenceSeconds(Number(event.target.value))}
                      />
                    </label>
                    <button
                      type="button"
                      className="button button--ghost"
                      onClick={insertSilenceAtSelection}
                      disabled={selection === null}
                    >
                      Insert Silence
                    </button>
                    <button
                      type="button"
                      className="button button--ghost"
                      onClick={splitAtSelection}
                      disabled={selection === null}
                    >
                      Split
                    </button>
                    <button
                      type="button"
                      className="button button--ghost"
                      onClick={() => moveSelection(-1)}
                      disabled={selection === null}
                    >
                      Move Back
                    </button>
                    <button
                      type="button"
                      className="button button--ghost"
                      onClick={() => moveSelection(1)}
                      disabled={selection === null}
                    >
                      Move Forward
                    </button>
                    <button
                      type="button"
                      className="button button--ghost"
                      onClick={deleteSelection}
                      disabled={selection === null}
                    >
                      Delete
                    </button>
                    <button
                      type="button"
                      className="button button--ghost"
                      onClick={restoreSelection}
                      disabled={!selectionHasRemoved}
                      title="Space"
                    >
                      Restore
                    </button>
                    <button
                      type="button"
                      className="button button--ghost"
                      onClick={openSelectionPunchIn}
                      disabled={
                        selectionTargets === null ||
                        (selectionTargets.targets.length === 0 && !selectionTargets.hasGenerated)
                      }
                      title="Replace the selected words with your cloned voice"
                    >
                      Punch in
                    </button>
                  </div>
                </div>
              )}
            </>
          )}
        </div>
      </section>

      <aside className="inspector" aria-label="Inspector">
        {transcript !== null && (
          <SelectionCard
            projection={editing.projection}
            selection={selection}
            caretIndex={displayedCaret}
          />
        )}
        {transcript !== null && <EditSummary summary={editing.editSummary} />}
        <section className="inspector__section" aria-label="Review cards">
          <h3>Review</h3>
          <ReviewCards
            cards={reviewCards.cards}
            takeId={reviewCards.takeId}
            hasDraft={reviewCards.hasDraft}
            announcement={reviewCards.announcement}
            onKeep={(card) => void guard(async () => { await reviewCards.keep(card); })}
            onSwap={(card, option) => void guard(async () => { await reviewCards.swap(card, option); })}
            onCut={(card, targets) => void guard(async () => { await reviewCards.cut(card, targets); })}
            onFix={(card) => {
              if (card.fix.kind !== "ready") return;
              setFixRequest({
                card: { ...card.id },
                fix: { targets: card.fix.targets, text: card.fix.text },
              });
            }}
            onPlay={playRange}
          />
          {fixRequest !== null &&
            reviewCards.language !== null &&
            reviewCards.transcriptVersion !== null &&
            editing.sequenceId !== null &&
            editing.revision !== null && (
              <PunchInPanel
                key={`${fixRequest.card.takeId}:${fixRequest.card.beatId}`}
                root={root}
                language={reviewCards.language}
                card={fixRequest.card}
                fix={fixRequest.fix}
                sequenceId={editing.sequenceId}
                expectedRevision={editing.revision}
                transcriptVersion={reviewCards.transcriptVersion}
                onInsert={(op) => {
                  const card = reviewCards.cards.find(
                    (entry) =>
                      entry.id.takeId === fixRequest.card.takeId &&
                      entry.id.scriptRevision === fixRequest.card.scriptRevision &&
                      entry.id.beatId === fixRequest.card.beatId,
                  );
                  if (card === undefined) {
                    return Promise.resolve({
                      ok: false as const,
                      status: 422 as const,
                      code: "invalid-operation" as const,
                      message: "The card changed. Check the card again.",
                    });
                  }
                  return reviewCards.punchIn(card, op);
                }}
                onClose={() => setFixRequest(null)}
                onInserted={() => {
                  setFixRequest(null);
                  editing.reload(root);
                }}
              />
            )}
            {punchRequest !== null &&
              editing.sequenceId !== null &&
              editing.revision !== null &&
              editing.transcriptVersion !== null && (
                <PunchInPanel
                  key={`selection-${punchRequest.id}`}
                  root={root}
                  language={
                    projectLanguage === "th" || projectLanguage === "en" ? projectLanguage : null
                  }
                  fix={punchRequest}
                  sequenceId={editing.sequenceId}
                  expectedRevision={editing.revision}
                  transcriptVersion={editing.transcriptVersion}
                  onInsert={(op) =>
                    (async () => {
                      // Like the card path, wait for a queued edit first so
                      // the Insert cannot race it into a revision refusal.
                      await waitForQueueIdle(() => !editingRef.current.dirty);
                      const live = editingRef.current;
                      if (live.sequenceId === null || live.revision === null) {
                        return {
                          ok: false as const,
                          status: 422 as const,
                          code: "invalid-operation" as const,
                          message: "The draft changed. Reload and try again.",
                        };
                      }
                      return postSequenceOperation({
                        root,
                        opId: crypto.randomUUID(),
                        sequenceId: live.sequenceId,
                        expectedRevision: live.revision,
                        op,
                      });
                    })()
                  }
                  onClose={() => setPunchRequest(null)}
                  onInserted={() => {
                    setPunchRequest(null);
                    chooseSelection(null);
                    editing.reload(root);
                  }}
                />
              )}
        </section>
        <UndoHistory
          history={editing.history}
          canUndo={editing.canUndo}
          canRedo={editing.canRedo}
          undoLabel={editing.undoLabel}
          redoLabel={editing.redoLabel}
          onUndo={() => {
            setMessage(null);
            editing.undo();
            focusTranscript();
          }}
          onRedo={() => {
            setMessage(null);
            editing.redo();
            focusTranscript();
          }}
          onJump={(seq) => {
            setMessage(null);
            editing.jumpTo(seq);
            focusTranscript();
          }}
        />
        <section className="inspector__section" aria-label="Preview voice">
          <h3>Preview Voice</h3>
          <PreviewVoicePanel root={root} projectLanguage={projectLanguage} />
        </section>
        <section className="inspector__section" aria-label="Cleanup">
          <h3>Cleanup</h3>
          {transcript === null ? (
            <p className="muted">Nothing to clean yet.</p>
          ) : (
            <CleanupReview
              proposals={proposals}
              rows={cleanup?.rows ?? []}
              audioFixes={cleanup?.audioFixes ?? []}
              acceptance={acceptance}
              onAcceptanceChange={setAcceptance}
              removeCount={cleanup?.removeCount ?? 0}
              onRemove={cleanup?.onRemove ?? (() => undefined)}
              onSelectRow={selectCleanupRow}
              busy={cleanup?.busy}
              refreshFailed={cleanup?.refreshFailed}
              pending={cleanup?.pending ?? true}
              onRetry={cleanup?.onRetry}
            />
          )}
        </section>
        <details className="advanced">
          <summary>Advanced</summary>
          <p id="advanced-freeze-description" className="advanced__description">
            Saves a snapshot of the current cut list in this project.
          </p>
          <button
            type="button"
            className="button"
            onClick={freezeMaster}
            aria-describedby="advanced-freeze-description"
          >
            Freeze Master
          </button>
          {freezeResult !== null && <p className="advanced__result">{freezeResult}</p>}
        </details>
      </aside>
    </>
  );
}
