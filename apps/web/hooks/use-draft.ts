import { useCallback, useRef, useState } from "react";
import type { JobRecord } from "@verbal/core/browser";
import { getSequence, openTakeDraft, retryTakeDraft, type TakeDraftState } from "../lib/api-client";

/** The machine reasons a failed draft result carries (spec "Schema version 4"). */
export type DraftFailureReason =
  | "normalize"
  | "register"
  | "transcribe"
  | "engine"
  | "detection"
  | "markers"
  | "apply"
  | "unknown";

const FAILURE_REASONS: readonly string[] = [
  "normalize",
  "register",
  "transcribe",
  "engine",
  "detection",
  "markers",
  "apply",
  "unknown",
];

/** The stored draft state the take list returns from `project.db`. */
export type StoredDraftState = TakeDraftState;

/** The result the draft job writes on the finished capture job. */
export type DraftResult =
  | { status: "drafted"; sourceId: string; firstRevision: number; lastRevision: number }
  | { status: "skipped"; sourceId: string; message: string }
  | { status: "superseded" }
  | {
      status: "failed";
      step: "uploaded" | "normalized" | "registered" | "transcribed" | null;
      message: string;
      reason: DraftFailureReason;
      retryable: boolean;
    };

/** What the take list shows after a draft job finishes. */
export type DraftTakeStatus = {
  state: "drafted" | "skipped" | "failed";
  sourceId: string | null;
  message: string | null;
  step: string | null;
  lastRevision: number | null;
  retryable: boolean;
  detection: boolean;
  ready: boolean;
};

export type UseDraftDeps = {
  root: string;
  pollJob: (id: string) => Promise<JobRecord>;
  setJob: (job: JobRecord) => void;
  onOpenEdit: (takeId: string) => void | Promise<void>;
};

/** Reads an untrusted job result without trusting its shape. */
export function readDraftResult(value: unknown): DraftResult | null {
  if (typeof value !== "object" || value === null) return null;
  const record = value as Record<string, unknown>;
  if (record.status === "drafted") {
    if (
      typeof record.sourceId !== "string" ||
      typeof record.firstRevision !== "number" ||
      typeof record.lastRevision !== "number"
    ) return null;
    return {
      status: "drafted",
      sourceId: record.sourceId,
      firstRevision: record.firstRevision,
      lastRevision: record.lastRevision,
    };
  }
  if (record.status === "skipped") {
    if (typeof record.sourceId !== "string" || typeof record.message !== "string") return null;
    return { status: "skipped", sourceId: record.sourceId, message: record.message };
  }
  if (record.status === "superseded") {
    return { status: "superseded" };
  }
  if (record.status === "failed") {
    const step = record.step;
    if (
      step !== null &&
      step !== "uploaded" &&
      step !== "normalized" &&
      step !== "registered" &&
      step !== "transcribed"
    ) return null;
    if (typeof record.message !== "string" || typeof record.retryable !== "boolean") return null;
    const reason = record.reason;
    if (typeof reason !== "string" || !FAILURE_REASONS.includes(reason)) return null;
    return {
      status: "failed",
      step,
      message: record.message,
      reason: reason as DraftFailureReason,
      retryable: record.retryable,
    };
  }
  return null;
}

/** Markers and detection failures need a hand edit or a language change. */
export function isRetryableReason(reason: DraftFailureReason | null): boolean {
  return reason !== null && reason !== "markers" && reason !== "detection";
}

/**
 * Turns a stored draft state into the take list status (spec "Schema version 4").
 *
 * Nothing about a draft lives only in browser state: a reload reads the step,
 * the sentence and its machine code from `project.db`.
 */
export function statusFromStored(stored: StoredDraftState): DraftTakeStatus | null {
  const reason =
    stored.code !== null && FAILURE_REASONS.includes(stored.code)
      ? (stored.code as DraftFailureReason)
      : null;
  if (stored.step === "drafted") {
    return {
      state: "drafted",
      sourceId: stored.sourceId,
      message: null,
      step: null,
      lastRevision: null,
      retryable: false,
      detection: false,
      ready: true,
    };
  }
  if (stored.step === "skipped") {
    return {
      state: "skipped",
      sourceId: stored.sourceId,
      message: stored.error,
      step: null,
      lastRevision: null,
      retryable: false,
      detection: false,
      ready: false,
    };
  }
  if (stored.error === null) {
    return null;
  }
  return {
    state: "failed",
    sourceId: stored.sourceId,
    message: stored.error,
    step: stored.step,
    lastRevision: null,
    retryable: isRetryableReason(reason),
    detection: reason === "detection",
    ready: false,
  };
}

async function activeSourceOf(root: string): Promise<string | null> {
  try {
    return (await getSequence(root)).sourceId ?? null;
  } catch {
    return null;
  }
}

/**
 * Owns the Studio half of a draft job: the take list states, the polite
 * announcement, the choice to open Edit and the retry of a failed take.
 */
export function useDraft(deps: UseDraftDeps) {
  const { root, pollJob, setJob, onOpenEdit } = deps;
  const [statuses, setStatuses] = useState<Record<string, DraftTakeStatus>>({});
  const [announcement, setAnnouncement] = useState("");
  const originRef = useRef<{ root: string; sourceId: string | null } | null>(null);

  /** Records the project and source selection the take started from. */
  const rememberOrigin = useCallback(async () => {
    originRef.current = { root, sourceId: await activeSourceOf(root) };
  }, [root]);

  const handleResult = useCallback(
    async (takeId: string, finished: JobRecord) => {
      const result = readDraftResult(finished.result);
      if (result === null || result.status === "superseded") return;

      if (result.status === "drafted") {
        const origin = originRef.current;
        let unchanged = false;
        if (origin !== null && origin.root === root) {
          unchanged = origin.sourceId === (await activeSourceOf(root));
        }
        setStatuses((current) => ({
          ...current,
          [takeId]: {
            state: "drafted",
            sourceId: result.sourceId,
            message: null,
            step: null,
            lastRevision: result.lastRevision,
            retryable: false,
            detection: false,
            ready: !unchanged,
          },
        }));
        setAnnouncement("Draft ready.");
        if (unchanged) {
          await openTakeDraft(root, takeId);
          await onOpenEdit(takeId);
        }
        return;
      }

      if (result.status === "skipped") {
        setStatuses((current) => ({
          ...current,
          [takeId]: {
            state: "skipped",
            sourceId: result.sourceId,
            message: result.message,
            step: null,
            lastRevision: null,
            retryable: false,
            detection: false,
            ready: false,
          },
        }));
        setAnnouncement(`Draft skipped. ${result.message}`);
        return;
      }

      setStatuses((current) => ({
        ...current,
        [takeId]: {
          state: "failed",
          sourceId: null,
          message: result.message,
          step: result.step,
          lastRevision: null,
          retryable: result.retryable,
          detection: result.reason === "detection",
          ready: false,
        },
      }));
      const at = result.step === null ? "" : ` at ${result.step}`;
      setAnnouncement(`Draft failed${at}. ${result.message}`);
    },
    [root, onOpenEdit],
  );

  const retry = useCallback(
    async (takeId: string) => {
      const job = await retryTakeDraft(root, takeId);
      setJob(job);
      const finished = await pollJob(job.id);
      await handleResult(takeId, finished);
    },
    [root, pollJob, setJob, handleResult],
  );

  /** Merges the stored draft states of a fresh take list; live results win. */
  const syncStored = useCallback(
    (takes: readonly { id: string; draft?: StoredDraftState }[]) => {
      setStatuses((current) => {
        const next = { ...current };
        for (const take of takes) {
          if (next[take.id] !== undefined || take.draft === undefined) continue;
          const status = statusFromStored(take.draft);
          if (status !== null) next[take.id] = status;
        }
        return next;
      });
    },
    [],
  );

  const openDraft = useCallback(
    async (takeId: string) => {
      await openTakeDraft(root, takeId);
      await onOpenEdit(takeId);
    },
    [root, onOpenEdit],
  );

  return {
    statuses,
    announcement,
    rememberOrigin,
    handleResult,
    retry,
    openDraft,
    syncStored,
  };
}
