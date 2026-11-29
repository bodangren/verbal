import { useCallback, useEffect, useRef, useState } from "react";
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
  | "script"
  | "apply"
  | "unknown";

const FAILURE_REASONS: readonly string[] = [
  "normalize",
  "register",
  "transcribe",
  "engine",
  "detection",
  "markers",
  "script",
  "apply",
  "unknown",
];

/** The stored draft state the take list returns from `project.db`. */
export type StoredDraftState = TakeDraftState & { running?: boolean };

/** The result the draft job writes on the finished capture job. */
export type DraftResult =
  | {
      status: "drafted";
      sourceId: string;
      firstRevision: number;
      lastRevision: number;
      message?: string;
    }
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
  state: "drafted" | "skipped" | "failed" | "drafting";
  sourceId: string | null;
  message: string | null;
  step: string | null;
  lastRevision: number | null;
  retryable: boolean;
  detection: boolean;
  manual: boolean;
  ready: boolean;
  pending: boolean;
  origin: "live" | "stored";
};

/** A polite announcement with a sequence number so repeats are spoken again. */
export type DraftAnnouncement = { text: string; seq: number };

export type UseDraftDeps = {
  rootRef: { current: string };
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
      typeof record.lastRevision !== "number" ||
      (record.message !== undefined && typeof record.message !== "string")
    ) return null;
    return {
      status: "drafted",
      sourceId: record.sourceId,
      firstRevision: record.firstRevision,
      lastRevision: record.lastRevision,
      message: typeof record.message === "string" ? record.message : undefined,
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

/** Markers, script and detection failures need a hand edit or a language change. */
export function isRetryableReason(reason: DraftFailureReason | null): boolean {
  return reason !== null && reason !== "markers" && reason !== "detection" && reason !== "script";
}

async function activeSourceOf(root: string): Promise<string | null> {
  try {
    return (await getSequence(root)).sourceId ?? null;
  } catch {
    return null;
  }
}

/** Moves focus to the active Edit control when the Studio gives way to Edit. */
function focusEditView(): void {
  if (typeof document === "undefined") return;
  document.querySelector<HTMLElement>('[aria-current="page"]')?.focus();
}

/**
 * Turns a stored draft state into the take list status (spec "Schema version 4").
 *
 * Nothing about a draft lives only in browser state: a reload reads the step,
 * the sentence and its machine code from `project.db`.
 */
export function statusFromStored(stored: StoredDraftState): DraftTakeStatus {
  const reason =
    stored.code !== null && FAILURE_REASONS.includes(stored.code)
      ? (stored.code as DraftFailureReason)
      : null;
  const base = {
    sourceId: stored.sourceId,
    lastRevision: null,
    ready: false,
    origin: "stored" as const,
  };
  if (stored.step === "drafted") {
    return { ...base, state: "drafted", message: null, step: null, retryable: false,
      detection: false, manual: false, pending: false, ready: true };
  }
  if (stored.step === "skipped") {
    return { ...base, state: "skipped", message: stored.error, step: null, retryable: false,
      detection: false, manual: false, pending: false };
  }
  if (stored.running === true) {
    return { ...base, state: "drafting", message: null, step: stored.step, retryable: false,
      detection: false, manual: false, pending: true };
  }
  if (stored.error !== null) {
    const manual = stored.sourceId !== null || !isRetryableReason(reason) ||
      stored.step === "registered" || stored.step === "transcribed";
    return { ...base, state: "failed", message: stored.error, step: stored.step,
      retryable: isRetryableReason(reason), detection: reason === "detection", manual,
      pending: false };
  }
  return { ...base, state: "failed", message: "The draft stopped. Retry the take.",
    step: stored.step, retryable: true, detection: false,
    manual: stored.sourceId !== null, pending: false };
}

/**
 * Owns the Studio half of a draft job: the take list states, the polite
 * announcement, the choice to open Edit and the retry of a failed take.
 */
export function useDraft(deps: UseDraftDeps) {
  const { rootRef, pollJob, setJob, onOpenEdit } = deps;
  const [statuses, setStatuses] = useState<Record<string, DraftTakeStatus>>({});
  const [announcement, setAnnouncement] = useState<DraftAnnouncement>({ text: "", seq: 0 });
  const originRef = useRef<{ root: string; sourceId: string | null } | null>(null);
  const pendingRef = useRef<Record<string, boolean>>({});
  const statusesRef = useRef(statuses);
  useEffect(() => {
    statusesRef.current = statuses;
  }, [statuses]);

  const emit = useCallback((text: string) => {
    setAnnouncement((current) => ({ text, seq: current.seq + 1 }));
  }, []);

  const clearAnnouncement = useCallback(() => {
    setAnnouncement((current) => ({ text: "", seq: current.seq + 1 }));
  }, []);

  /** Opens a take's source in Edit. Every caller goes through this function. */
  const openDraft = useCallback(
    async (takeId: string) => {
      await openTakeDraft(rootRef.current, takeId);
      await onOpenEdit(takeId);
      focusEditView();
    },
    [rootRef, onOpenEdit],
  );

  /** Records the project and source selection the take started from. */
  const rememberOrigin = useCallback(async () => {
    const root = rootRef.current;
    originRef.current = { root, sourceId: await activeSourceOf(root) };
  }, [rootRef]);

  const handleResult = useCallback(
    async (takeId: string, finished: JobRecord): Promise<DraftResult | null> => {
      const result = readDraftResult(finished.result);
      if (result === null || result.status === "superseded") return result;

      if (result.status === "drafted") {
        const origin = originRef.current;
        let unchanged = false;
        if (origin !== null && origin.root === rootRef.current) {
          unchanged = origin.sourceId === (await activeSourceOf(rootRef.current));
        }
        setStatuses((current) => ({
          ...current,
          [takeId]: {
            state: "drafted",
            sourceId: result.sourceId,
            message: result.message ?? null,
            step: null,
            lastRevision: result.lastRevision,
            retryable: false,
            detection: false,
            manual: false,
            ready: !unchanged || (origin !== null && origin.root !== rootRef.current),
            pending: false,
            origin: "live",
          },
        }));
        emit(result.message === undefined ? "Draft ready." : `Draft ready. ${result.message}`);
        if (unchanged && origin !== null && origin.root === rootRef.current) {
          await openDraft(takeId);
        }
        return result;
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
            manual: false,
            ready: false,
            pending: false,
            origin: "live",
          },
        }));
        emit(`Draft skipped. ${result.message}`);
        return result;
      }

      const manual = !result.retryable || result.step === "registered" || result.step === "transcribed";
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
          manual,
          ready: false,
          pending: false,
          origin: "live",
        },
      }));
      emit(`Draft failed. ${result.message}`);
      return result;
    },
    [rootRef, emit, openDraft],
  );

  const retry = useCallback(
    async (takeId: string) => {
      if (pendingRef.current[takeId] === true) return;
      const current = statusesRef.current[takeId];
      if (current !== undefined && !current.retryable && !current.detection) return;
      pendingRef.current[takeId] = true;
      setStatuses((current) => {
        const previous = current[takeId] ?? statusFromStored({
          step: "uploaded",
          error: null,
          code: null,
          sourceId: null,
        });
        return { ...current, [takeId]: { ...previous, origin: "live", pending: true } };
      });
      try {
        await rememberOrigin();
        const job = await retryTakeDraft(rootRef.current, takeId);
        setJob(job);
        const finished = await pollJob(job.id);
        if (finished.status !== "done") {
          const message = finished.error ?? "The retry did not finish.";
          setStatuses((current) => {
            const previous = current[takeId];
            return {
              ...current,
              [takeId]: {
                state: "failed",
                sourceId: previous?.sourceId ?? null,
                message,
                step: previous?.step ?? null,
                lastRevision: null,
                retryable: previous?.retryable ?? true,
                detection: false,
                manual: previous?.manual ?? false,
                ready: false,
                pending: false,
                origin: "live",
              },
            };
          });
          emit(`Draft failed. ${message}`);
          return;
        }
        await handleResult(takeId, finished);
      } finally {
        pendingRef.current[takeId] = false;
      }
    },
    [rootRef, rememberOrigin, setJob, pollJob, handleResult, emit],
  );

  /** Merges stored states; a live status is never replaced by a stored one. */
  const syncStored = useCallback(
    (takes: readonly { id: string; draft?: StoredDraftState }[]) => {
      setStatuses((current) => {
        const next = { ...current };
        for (const take of takes) {
          if (take.draft === undefined) continue;
          const previous = next[take.id];
          if (previous !== undefined && previous.origin !== "stored") continue;
          next[take.id] = statusFromStored(take.draft);
        }
        return next;
      });
    },
    [],
  );

  return {
    statuses,
    announcement,
    clearAnnouncement,
    rememberOrigin,
    handleResult,
    retry,
    openDraft,
    syncStored,
  };
}
