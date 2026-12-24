import { useCallback, useLayoutEffect, useRef, useState } from "react";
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

/**
 * The project and active source a draft job started from. The job keeps its
 * own copy, so a later job or project change cannot move it.
 */
export type DraftOrigin = {
  root: string;
  sourceId: string | null;
  /** True when the active source could not be read at the start. */
  failed: boolean;
};

export type UseDraftDeps = {
  rootRef: { current: string };
  pollJob: (id: string) => Promise<JobRecord>;
  setJob: (job: JobRecord) => void;
  onOpenEdit: (takeId: string, root: string) => void | Promise<void>;
};

const NO_CUTS_MESSAGE = "The take needs no cuts.";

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

type ActiveSource = { ok: true; sourceId: string | null } | { ok: false };

/**
 * Reads the project's active source. A failed read is not "no active source":
 * callers treat it as a change and do not navigate automatically.
 */
async function activeSourceOf(root: string): Promise<ActiveSource> {
  try {
    return { ok: true, sourceId: (await getSequence(root)).sourceId ?? null };
  } catch {
    return { ok: false };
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
    // A draft applies only at revision 0, so (0, 0) means no cuts; one cut is (1, 1).
    const noCuts = stored.firstRevision === 0 && stored.lastRevision === 0;
    return {
      ...base,
      state: "drafted",
      message: noCuts ? NO_CUTS_MESSAGE : null,
      step: null,
      retryable: false,
      detection: false,
      manual: false,
      pending: false,
      ready: true,
    };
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
  const latestOriginRef = useRef<DraftOrigin | null>(null);
  const originsRef = useRef<Record<string, DraftOrigin>>({});
  const pendingRef = useRef<Record<string, boolean>>({});
  const statusesRef = useRef(statuses);
  // In the commit itself: "Retry draft" shows with the failure, and its click reads this.
  useLayoutEffect(() => {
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
      const root = rootRef.current;
      await openTakeDraft(root, takeId);
      if (rootRef.current !== root) return;
      await onOpenEdit(takeId, root);
      focusEditView();
    },
    [rootRef, onOpenEdit],
  );

  const readOrigin = useCallback(async (root: string): Promise<DraftOrigin> => {
    const active = await activeSourceOf(root);
    return active.ok
      ? { root, sourceId: active.sourceId, failed: false }
      : { root, sourceId: null, failed: true };
  }, []);

  /**
   * Records the project and source selection the take started from. A later
   * job gets its own origin, so two overlapping jobs never share one.
   */
  const rememberOrigin = useCallback(async (): Promise<DraftOrigin> => {
    const origin = await readOrigin(rootRef.current);
    latestOriginRef.current = origin;
    return origin;
  }, [rootRef, readOrigin]);

  /** Captures a retry's own origin before the request leaves the browser. */
  const captureOrigin = useCallback(
    async (takeId: string, root: string): Promise<DraftOrigin> => {
      const origin = await readOrigin(root);
      originsRef.current[takeId] = origin;
      return origin;
    },
    [readOrigin],
  );

  const handleResult = useCallback(
    async (
      takeId: string,
      finished: JobRecord,
      explicitOrigin?: DraftOrigin | null,
    ): Promise<DraftResult | null> => {
      const result = readDraftResult(finished.result);
      if (result === null || result.status === "superseded") return result;

      if (result.status === "drafted") {
        const origin =
          explicitOrigin ?? originsRef.current[takeId] ?? latestOriginRef.current;
        let unchanged = false;
        if (origin !== null && !origin.failed && origin.root === rootRef.current) {
          const active = await activeSourceOf(origin.root);
          unchanged =
            active.ok &&
            origin.root === rootRef.current &&
            active.sourceId === origin.sourceId;
        }

        // Activation is conditional on the server, in one transaction. A
        // conflict means the source moved, so Edit is offered instead.
        let navigated = false;
        if (unchanged && origin !== null) {
          try {
            await openTakeDraft(origin.root, takeId, origin.sourceId);
            navigated = rootRef.current === origin.root;
          } catch {
            navigated = false;
          }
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
            ready: !navigated,
            pending: false,
            origin: "live",
          },
        }));
        emit(result.message === undefined ? "Draft ready." : `Draft ready. ${result.message}`);
        if (navigated && origin !== null) {
          await onOpenEdit(takeId, origin.root);
          focusEditView();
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
    [rootRef, emit, onOpenEdit],
  );

  const retry = useCallback(
    async (takeId: string) => {
      if (pendingRef.current[takeId] === true) return;
      const previous = statusesRef.current[takeId];
      if (previous !== undefined && !previous.retryable && !previous.detection) return;
      const jobRoot = rootRef.current;
      if (jobRoot === "") return;
      const fallback = previous ?? statusFromStored({
        step: "uploaded",
        error: null,
        code: null,
        sourceId: null,
      });
      pendingRef.current[takeId] = true;
      setStatuses((current) => {
        const base = current[takeId] ?? fallback;
        return { ...current, [takeId]: { ...base, origin: "live", pending: true } };
      });

      let origin: DraftOrigin | null = null;
      let finished: JobRecord;
      try {
        // The retry keeps the root it started from, even if the project
        // changes while the origin is read.
        origin = await captureOrigin(takeId, jobRoot);
        const job = await retryTakeDraft(jobRoot, takeId);
        setJob(job);
        finished = await pollJob(job.id);
      } catch (error) {
        const message =
          error instanceof Error && error.message !== ""
            ? error.message
            : fallback.message ?? "The retry did not start.";
        setStatuses((current) => ({
          ...current,
          [takeId]: {
            ...fallback,
            state: "failed",
            message,
            ready: false,
            pending: false,
          },
        }));
        emit(`Draft failed. ${message}`);
        return;
      } finally {
        pendingRef.current[takeId] = false;
      }

      if (finished.status !== "done") {
        const message = finished.error ?? "The retry did not finish.";
        setStatuses((current) => ({
          ...current,
          [takeId]: {
            ...fallback,
            state: "failed",
            message,
            lastRevision: null,
            ready: false,
            pending: false,
          },
        }));
        emit(`Draft failed. ${message}`);
        return;
      }
      await handleResult(takeId, finished, origin);
    },
    [rootRef, captureOrigin, setJob, pollJob, handleResult, emit],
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
