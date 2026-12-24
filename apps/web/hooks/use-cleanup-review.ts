import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  DEFAULT_ACCEPTANCE,
  checkedRows,
  type Acceptance,
  type AudioFix,
  type CleanupProposal,
} from "@verbal/cleanup";
import { resolveCut } from "@verbal/sequence";
import { getCleanup } from "../lib/api-client";
import type { CleanupRowView } from "../components/CleanupReview";
import { waitForQueueIdle, joinTexts, type SequenceController } from "./use-sequence";
import {
  initialRecovery,
  recoveryBusy,
  stepRecovery,
  type RecoveryEvent,
  type ReviewKey,
  type Tuple,
} from "./cleanup-recovery";

/** The display range and source start of one reviewed row. */
export type CleanupRowRange = {
  fromIndex: number;
  toIndex: number;
  startSeconds: number;
};

/** What the Edit workspace needs to render and act on the bound review. */
export type CleanupReviewController = {
  proposals: CleanupProposal[];
  audioFixes: AudioFix[];
  rows: CleanupRowView[];
  rowRange: (id: string) => CleanupRowRange | null;
  acceptance: Acceptance;
  setAcceptance: (next: Acceptance) => void;
  removeCount: number;
  /** `onRefused` runs when the removal does not happen. */
  onRemove: (onRefused?: () => void) => void;
  busy: boolean;
  refreshFailed: boolean;
  /** True while no settled answer for the acknowledged view exists yet. */
  pending: boolean;
  onRetry: () => void;
};

function sameTuple(a: Tuple, b: Tuple): boolean {
  return (
    a.sequenceId === b.sequenceId &&
    a.revision === b.revision &&
    a.transcriptVersion === b.transcriptVersion
  );
}

/**
 * Owns the cleanup review bound to one acknowledged view (spec F3). The
 * recovery bookkeeping is one state machine (cleanup-recovery.ts); this hook
 * only feeds it events and runs its commands.
 */
export function useCleanupReview(
  root: string | null,
  editing: SequenceController,
  setMessage: (message: string | null) => void,
): CleanupReviewController {
  const [choices, setAcceptance] = useState<Acceptance>(DEFAULT_ACCEPTANCE);
  const [fetchToken, setFetchToken] = useState(0);
  const requestRef = useRef(0);
  const editingRef = useRef(editing);
  useEffect(() => {
    editingRef.current = editing;
  }, [editing]);

  const tuple = useMemo<Tuple | null>(() => {
    if (
      root === null ||
      editing.sequenceId === null ||
      editing.revision === null ||
      editing.transcriptVersion === null
    ) {
      return null;
    }
    return {
      sequenceId: editing.sequenceId,
      revision: editing.revision,
      transcriptVersion: editing.transcriptVersion,
    };
  }, [root, editing.sequenceId, editing.revision, editing.transcriptVersion]);

  const requestKey = useMemo<ReviewKey>(() => ({ root, tuple, fetchToken }), [root, tuple, fetchToken]);

  const [initial] = useState(() => initialRecovery(requestKey));
  const machineRef = useRef(initial);
  const [machine, setMachine] = useState(initial);

  const clearChoices = useCallback(() => {
    setAcceptance((current) => ({ ...current, ids: [] }));
  }, []);

  const dispatch = useCallback((first: RecoveryEvent) => {
    const run = (event: RecoveryEvent): void => {
      const { state, commands } = stepRecovery(machineRef.current, event);
      if (state !== machineRef.current) {
        machineRef.current = state;
        setMachine(state);
      }
      for (const command of commands) {
        if (command.type === "waitQueue") {
          void waitForQueueIdle(() => !editingRef.current.dirty).then(() =>
            run({ type: "queueIdle", sessionId: command.sessionId }),
          );
        } else if (command.type === "startReload") {
          void editingRef.current.reloadForCleanup(command.root).then(
            (outcome) => run({ type: "reloadSettled", reloadId: command.reloadId, outcome }),
            () => run({ type: "reloadSettled", reloadId: command.reloadId, outcome: "failed" }),
          );
        } else if (command.type === "fetch") {
          setFetchToken((token) => token + 1);
        } else {
          setAcceptance((current) => ({ ...current, ids: [] }));
        }
      }
    };
    run(first);
  }, []);

  useEffect(() => {
    dispatch({ type: "key", key: requestKey });
    const target = requestKey.root;
    const bound = requestKey.tuple;
    if (target === null || bound === null) {
      requestRef.current += 1;
      return;
    }
    const request = ++requestRef.current;
    let active = true;
    dispatch({ type: "getOpened", key: requestKey });
    void getCleanup(target)
      .then((next) => {
        if (!active || request !== requestRef.current) return;
        dispatch(
          sameTuple(next, bound)
            ? { type: "getMatched", key: requestKey, view: next }
            : { type: "getMismatched", key: requestKey },
        );
      })
      .catch((error: unknown) => {
        if (!active || request !== requestRef.current) return;
        const message = error instanceof Error ? error.message : "";
        dispatch(
          /no transcript/i.test(message)
            ? { type: "getAbsent", key: requestKey }
            : { type: "getFailed", key: requestKey },
        );
      });
    return () => {
      active = false;
    };
  }, [requestKey, dispatch]);

  const answer = machine.answer;
  const current = answer !== null && answer.key === requestKey ? answer.view : null;
  const acceptance = useMemo(
    () => current === null ? { ...choices, ids: [] } : choices,
    [current, choices],
  );
  const proposals = useMemo(() => current?.proposals ?? [], [current]);
  const audioFixes = useMemo(() => current?.audioFixes ?? [], [current]);
  const input = editing.cleanupInput;

  const rows = useMemo<CleanupRowView[]>(() => {
    if (current === null || input === null) return [];
    return current.proposals.flatMap((proposal) => {
      const members = [];
      for (let index = proposal.fromIndex; index <= proposal.toIndex; index += 1) {
        const entry = input.recorded[index];
        if (entry === undefined || entry.state !== "kept") return [];
        members.push(entry);
      }
      const first = members[0];
      if (first === undefined) return [];
      const before = input.recorded[proposal.fromIndex - 1]?.text ?? "";
      const after = input.recorded[proposal.toIndex + 1]?.text ?? "";
      return [
        {
          id: proposal.id,
          before,
          words: joinTexts(members.map((entry) => entry.text)),
          after,
          atSeconds: first.start,
        },
      ];
    });
  }, [current, input]);

  const rowRange = useCallback(
    (id: string): CleanupRowRange | null => {
      const proposal = current?.proposals.find((entry) => entry.id === id);
      if (proposal === undefined || input === null) return null;
      let fromIndex = Number.POSITIVE_INFINITY;
      let toIndex = -1;
      let startSeconds = 0;
      for (let index = proposal.fromIndex; index <= proposal.toIndex; index += 1) {
        const entry = input.recorded[index];
        if (entry === undefined || entry.state !== "kept") return null;
        const displayIndex = input.displayIndices[index];
        if (displayIndex === undefined) return null;
        fromIndex = Math.min(fromIndex, displayIndex);
        toIndex = Math.max(toIndex, displayIndex);
        if (index === proposal.fromIndex) startSeconds = entry.start;
      }
      return { fromIndex, toIndex, startSeconds };
    },
    [current, input],
  );

  const checked = useMemo(() => checkedRows(proposals, acceptance), [proposals, acceptance]);

  const removeCount = useMemo(() => {
    if (input === null) return 0;
    const keys = new Set<string>();
    for (const proposal of checked) {
      for (let index = proposal.fromIndex; index <= proposal.toIndex; index += 1) {
        const entry = input.recorded[index];
        if (entry !== undefined && entry.state === "kept") keys.add(entry.key);
      }
    }
    return keys.size;
  }, [checked, input]);

  const onRemove = useCallback((onRefused?: () => void) => {
    if (current === null || input === null || checked.length === 0) {
      onRefused?.();
      return;
    }
    const keys: string[] = [];
    for (const proposal of checked) {
      for (let index = proposal.fromIndex; index <= proposal.toIndex; index += 1) {
        const entry = input.recorded[index];
        if (entry !== undefined && entry.state === "kept") keys.push(entry.key);
      }
    }
    const targets = resolveCut(input.state, input.recorded, input.words, keys);
    if (!Array.isArray(targets)) {
      onRefused?.();
      setMessage(targets.message);
      return;
    }
    const proposalIds = checked.map((proposal) => proposal.id);
    const word = removeCount === 1 ? "word" : "words";
    editing.applyPrepared(
      {
        kind: "cut",
        targets,
        cleanup: { transcriptVersion: current.transcriptVersion, proposalIds },
      },
      "Could not remove the cleanup words",
      {
        bound:
          editing.sequenceId !== null && editing.revision !== null
            ? { sequenceId: editing.sequenceId, revision: editing.revision }
            : undefined,
        onAck: () => {
          clearChoices();
          setMessage(`Removed ${removeCount} ${word}`);
        },
        onFail: () => {
          onRefused?.();
          setMessage(null);
          dispatch({ type: "editRefused" });
        },
      },
    );
  }, [current, input, checked, removeCount, editing, clearChoices, setMessage, dispatch]);

  return {
    proposals,
    audioFixes,
    rows,
    rowRange,
    acceptance,
    setAcceptance,
    removeCount,
    onRemove,
    busy: editing.dirty || recoveryBusy(machine, requestKey),
    refreshFailed: machine.failedKey === requestKey,
    pending: current === null,
    onRetry: () => dispatch({ type: "retry" }),
  };
}
