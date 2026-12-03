import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { playbackFileUrl, startPlayback } from "../lib/api-client";
import { useJob, useJobActions } from "./use-job";

export type PlayEditStatus =
  | { stage: "idle" }
  | { stage: "rendering"; playbackId: string; jobId: string; progress: number; revision: number; scope: string; generation: number }
  | { stage: "ready"; playbackId: string; url: string; revision: number; scope: string; generation: number }
  | { stage: "stale"; playbackId: string; url: string; revision: number; scope: string; generation: number }
  | { stage: "error"; message: string; detail: string | null; itemId: string | null; scope: string; revision: number; generation: number };

export type UsePlayEditInput = {
  root: string;
  sequenceId: string | null;
  revision: number | null;
  /** Null or absent when the transcript version is unknown; scoping needs it. */
  transcriptVersion?: number | null;
};

const RENDER_FAILED_MESSAGE = "The edit could not be rendered. Try again.";

/** The detail of a rejected render request: the raw error, or nothing usable. */
function renderDetail(cause: unknown): string | null {
  if (cause instanceof Error && cause.message !== "") return cause.message;
  if (typeof cause === "string" && cause !== "") return cause;
  return null;
}

/**
 * Plays the edited revision in context.
 *
 * A click starts a play-edit render (or answers the cached file) through the
 * shared job progress, then plays the rendered file. The shown file belongs
 * to one root, sequence and transcript version: a change there drops it,
 * while a revision change in place marks it stale. A failed render
 * shows one sentence with the raw error as the detail; a missing matched
 * asset shows the D10 sentence instead of playing.
 */
export function usePlayEdit({ root, sequenceId, revision, transcriptVersion = null }: UsePlayEditInput): {
  status: PlayEditStatus;
  /** True when the player should show the rendered edit. */
  playingEdit: boolean;
  start: () => Promise<void>;
  backToSource: () => void;
} {
  const [status, setStatus] = useState<PlayEditStatus>({ stage: "idle" });
  const { job: sharedJob } = useJob();
  const { pollJob } = useJobActions();
  /** The root, sequence and transcript version the shown file belongs to. */
  const scope = `${root}\n${sequenceId ?? ""}\n${transcriptVersion ?? ""}`;
  const runRef = useRef(0);
  const [request, setRequest] = useState({ scope, generation: 0 });
  // A scope change invalidates the stored result and every in-flight run, so
  // a return to the first project shows nothing without a new Play edit. The
  // adjustment runs during render, before any continuation can apply below.
  if (request.scope !== scope) {
    setRequest({ scope, generation: request.generation + 1 });
    setStatus({ stage: "idle" });
  }
  /** The committed scope, revision and scope generation, read by continuations. */
  const liveRef = useRef({ scope, revision, generation: 0 });
  // A layout effect commits the ref synchronously with the render, so a
  // continuation that runs after the commit but before passive effects still
  // sees the current scope and revision.
  useLayoutEffect(() => {
    liveRef.current = { scope, revision, generation: request.generation };
  });

  const backToSource = useCallback(() => {
    runRef.current += 1;
    setStatus({ stage: "idle" });
  }, []);

  const start = useCallback(async () => {
    if (sequenceId === null || revision === null) {
      return;
    }
    const run = runRef.current + 1;
    runRef.current = run;
    const startedScope = scope;
    const startedRevision = revision;
    const startedGeneration = request.generation;
    /** True when the run is stale: superseded, or the scope or revision moved on. */
    const stale = () => {
      if (runRef.current !== run) return true;
      const live = liveRef.current;
      return (
        live.scope !== startedScope ||
        live.revision !== startedRevision ||
        live.generation !== startedGeneration
      );
    };
    let begun: Awaited<ReturnType<typeof startPlayback>>;
    try {
      begun = await startPlayback({ root, sequenceId, revision });
    } catch (cause) {
      if (stale()) {
        return;
      }
      setStatus({
        stage: "error",
        message: RENDER_FAILED_MESSAGE,
        detail: renderDetail(cause),
        itemId: null,
        scope: startedScope,
        revision: startedRevision,
        generation: startedGeneration,
      });
      return;
    }
    if (stale()) {
      return;
    }
    if (!begun.ok) {
      setStatus({
        stage: "error",
        message: begun.message,
        detail: null,
        itemId: "itemId" in begun && typeof begun.itemId === "string" ? begun.itemId : null,
        scope: startedScope,
        revision: startedRevision,
        generation: startedGeneration,
      });
      return;
    }
    if (!begun.started) {
      setStatus({
        stage: "ready",
        playbackId: begun.playbackId,
        url: playbackFileUrl(root, begun.playbackId),
        revision,
        scope: startedScope,
        generation: startedGeneration,
      });
      return;
    }
    setStatus({ stage: "rendering", playbackId: begun.playbackId, jobId: begun.jobId, progress: 0, revision, scope: startedScope, generation: startedGeneration });
    let finished: Awaited<ReturnType<typeof pollJob>>;
    try {
      finished = await pollJob(begun.jobId);
    } catch (cause) {
      if (stale()) {
        return;
      }
      setStatus({
        stage: "error",
        message: RENDER_FAILED_MESSAGE,
        detail: renderDetail(cause),
        itemId: null,
        scope: startedScope,
        revision: startedRevision,
        generation: startedGeneration,
      });
      return;
    }
    if (stale()) {
      return;
    }
    if (finished.status === "done") {
      setStatus({
        stage: "ready",
        playbackId: begun.playbackId,
        url: playbackFileUrl(root, begun.playbackId),
        revision,
        scope: startedScope,
        generation: startedGeneration,
      });
      return;
    }
    if (finished.status === "cancelled") {
      setStatus({ stage: "idle" });
      return;
    }
    setStatus({
      stage: "error",
      message: "The edit could not be rendered. Try again.",
      detail: typeof finished.error === "string" ? finished.error : "",
      itemId: null,
      scope: startedScope,
      revision: startedRevision,
      generation: startedGeneration,
    });
  }, [root, sequenceId, revision, scope, request.generation, pollJob]);

  // The progress comes from the shared job value while the ids match. A
  // scope change drops the stored file, while a revision change in place
  // marks it stale. A rendering result for an old revision is dropped instead
  // of shown. An error or a ready file from another generation, scope or
  // revision is never displayed. All derive during render.
  let current = status;
  if (current.stage === "rendering" || current.stage === "ready" || current.stage === "stale") {
    if (current.scope !== scope || current.generation !== request.generation) {
      current = { stage: "idle" };
    } else if (current.stage === "rendering" && current.revision !== revision) {
      current = { stage: "idle" };
    } else if (current.stage === "rendering" && sharedJob !== null && sharedJob !== undefined && sharedJob.id === current.jobId) {
      current = { ...current, progress: sharedJob.progress };
    } else if (current.stage === "ready" && current.revision !== revision) {
      current = {
        stage: "stale",
        playbackId: current.playbackId,
        url: current.url,
        revision: current.revision,
        scope: current.scope,
        generation: current.generation,
      };
    }
  } else if (current.stage === "error") {
    if (
      current.scope !== scope ||
      current.revision !== revision ||
      current.generation !== request.generation
    ) {
      current = { stage: "idle" };
    }
  }

  return {
    status: current,
    playingEdit: current.stage === "ready",
    start,
    backToSource,
  };
}
