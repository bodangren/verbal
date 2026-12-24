import {
  createContext,
  createElement,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import type { JobRecord } from "@verbal/core/browser";
import { getJob } from "../lib/api-client";

/** A setter for the current job, plus the functional form `guard` uses. */
export type SetJob = (
  value: JobRecord | null | ((current: JobRecord | null) => JobRecord | null),
) => void;

/** The current job and whether it still runs. Subscribes on read. */
export type JobValue = {
  job: JobRecord | null;
  runningJob: boolean;
  /** True when the server gave no answer about the running job for a long time. */
  noAnswer: boolean;
};

export type PollOptions = {
  /**
   * Keeps the watch of a running job through an outage of any length. Only for
   * a caller whose panel shows that Verbal does not answer. Each other watch
   * gives up, so that its caller can show an error.
   */
  keepWaiting?: boolean;
};

/** The stable actions that never re-render their caller. */
export type JobActions = {
  setJob: SetJob;
  pollJob: (id: string, options?: PollOptions) => Promise<JobRecord>;
};

const POLL_MS = 500;
/** The longest pause between two reads while the server does not answer. */
const MAX_RETRY_MS = 5_000;
/**
 * After this long without an answer a watch gives up. A watch with
 * `keepWaiting` says so instead and goes on, when it knows the job as running.
 */
const AWAY_LIMIT_MS = 120_000;

function isActive(job: JobRecord | null): boolean {
  return job !== null && (job.status === "queued" || job.status === "running");
}

/** The HTTP status of a failed request; undefined when no answer arrived. */
function statusOf(cause: unknown): number | undefined {
  const status = (cause as { status?: unknown } | null)?.status;
  return typeof status === "number" ? status : undefined;
}

const JobValueContext = createContext<JobValue | null>(null);
const JobActionsContext = createContext<JobActions | null>(null);

/**
 * Owns the current job outside `Home`, so a 500 ms poll tick re-renders only
 * the components that read the job, never the page.
 *
 * The value and the actions sit in two contexts: `useJob` subscribes to the
 * value, while `useJobActions` stays stable across poll ticks. The page reads
 * only the actions, so it never re-renders when a job updates.
 */
export function JobProvider({ children }: { children: ReactNode }) {
  const [job, setJobState] = useState<JobRecord | null>(null);
  /** The job that the server gave no answer about for a long time. */
  const [silentId, setSilentId] = useState<string | null>(null);
  /** The job as the components see it, for a watch that runs across renders. */
  const shared = useRef<JobRecord | null>(null);
  useEffect(() => {
    shared.current = job;
  }, [job]);

  /** Ends the pause of each watch when the provider unmounts. */
  const stop = useRef(new AbortController());
  useEffect(() => {
    if (stop.current.signal.aborted) stop.current = new AbortController();
    const controller = stop.current;
    return () => controller.abort();
  }, []);

  /**
   * Reads a job until it ends, however long it runs.
   *
   * A request without an answer (`fetch` then throws a TypeError), with a 200
   * body that cannot be read, or with a 5xx, is tried again with a growing
   * pause. Another error throws at once. After an unmount the watch never
   * answers, so no later step of its caller runs.
   */
  const pollJob = useCallback(async (id: string, options: PollOptions = {}): Promise<JobRecord> => {
    const { signal } = stop.current;
    const ended = new Promise<never>(() => undefined);
    const pause = (milliseconds: number) =>
      new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(timer);
          signal.removeEventListener("abort", done);
          resolve();
        };
        const timer = setTimeout(done, milliseconds);
        signal.addEventListener("abort", done);
      });

    let retry = POLL_MS;
    let awaySince: number | null = null;
    let last: JobRecord | null = null;
    for (;;) {
      if (signal.aborted) return ended;
      let record: JobRecord;
      try {
        record = await getJob(id);
        // A 200 answer with a body that cannot be read is no answer.
        if (typeof record.status !== "string") {
          throw new TypeError("The answer of the server could not be read.");
        }
      } catch (cause) {
        if (signal.aborted) return ended;
        const status = statusOf(cause);
        const away = cause instanceof TypeError || (status !== undefined && status >= 500);
        if (!away) {
          // The server does not know the job, so it cannot be running.
          if (status === 404) setJobState((current) => (current?.id === id ? null : current));
          setSilentId((current) => (current === id ? null : current));
          throw cause;
        }
        awaySince ??= Date.now();
        if (Date.now() - awaySince >= AWAY_LIMIT_MS) {
          // The shared job is newer than the last read of this watch.
          const known = shared.current?.id === id ? shared.current : last;
          if (options.keepWaiting !== true || !isActive(known)) throw cause;
          setSilentId(id);
        }
        await pause(retry);
        retry = Math.min(retry * 2, MAX_RETRY_MS);
        continue;
      }
      if (signal.aborted) return ended;
      awaySince = null;
      retry = POLL_MS;
      last = record;
      setSilentId((current) => (current === id ? null : current));
      // Two watches can read one job: an old answer must not start it again.
      setJobState((current) =>
        current?.id === id && !isActive(current) && isActive(record) ? current : record,
      );
      if (!isActive(record)) {
        return record;
      }
      await pause(POLL_MS);
    }
  }, []);

  const value = useMemo<JobValue>(
    () => ({
      job,
      runningJob: isActive(job),
      noAnswer: isActive(job) && job?.id === silentId,
    }),
    [job, silentId],
  );

  const actions = useMemo<JobActions>(() => ({ setJob: setJobState, pollJob }), [pollJob]);

  return createElement(
    JobValueContext.Provider,
    { value },
    createElement(JobActionsContext.Provider, { value: actions }, children),
  );
}

/** Reads the current job; a poll tick re-renders only this component. */
export function useJob(): JobValue {
  const value = useContext(JobValueContext);
  if (value === null) {
    throw new Error("useJob must be used within a JobProvider");
  }
  return value;
}

/** Reads the stable job actions without subscribing to the job value. */
export function useJobActions(): JobActions {
  const actions = useContext(JobActionsContext);
  if (actions === null) {
    throw new Error("useJobActions must be used within a JobProvider");
  }
  return actions;
}
