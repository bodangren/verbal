import { useCallback, useRef, useState } from "react";
import { playbackFileUrl, startPlayback } from "../lib/api-client";
import { useJob, useJobActions } from "./use-job";

export type PlayEditStatus =
  | { stage: "idle" }
  | { stage: "rendering"; playbackId: string; jobId: string; progress: number; revision: number }
  | { stage: "ready"; playbackId: string; url: string; revision: number }
  | { stage: "stale"; playbackId: string; url: string; revision: number }
  | { stage: "error"; message: string; detail: string | null; itemId: string | null };

export type UsePlayEditInput = {
  root: string;
  sequenceId: string | null;
  revision: number | null;
};

/**
 * Plays the edited revision in context.
 *
 * A click starts a play-edit render (or answers the cached file) through the
 * shared job progress, then plays the rendered file. A revision change marks
 * the shown file stale and returns the player to the source. A failed render
 * shows one sentence with the raw error as the detail; a missing matched
 * asset shows the D10 sentence instead of playing.
 */
export function usePlayEdit({ root, sequenceId, revision }: UsePlayEditInput): {
  status: PlayEditStatus;
  /** True when the player should show the rendered edit. */
  playingEdit: boolean;
  start: () => Promise<void>;
  backToSource: () => void;
} {
  const [status, setStatus] = useState<PlayEditStatus>({ stage: "idle" });
  const { job: sharedJob } = useJob();
  const { pollJob } = useJobActions();
  const runRef = useRef(0);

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
    const begun = await startPlayback({ root, sequenceId, revision });
    if (runRef.current !== run) {
      return;
    }
    if (!begun.ok) {
      setStatus({
        stage: "error",
        message: begun.message,
        detail: null,
        itemId: "itemId" in begun && typeof begun.itemId === "string" ? begun.itemId : null,
      });
      return;
    }
    if (!begun.started) {
      setStatus({
        stage: "ready",
        playbackId: begun.playbackId,
        url: playbackFileUrl(root, begun.playbackId),
        revision,
      });
      return;
    }
    setStatus({ stage: "rendering", playbackId: begun.playbackId, jobId: begun.jobId, progress: 0, revision });
    const finished = await pollJob(begun.jobId);
    if (runRef.current !== run) {
      return;
    }
    if (finished.status === "done") {
      setStatus({
        stage: "ready",
        playbackId: begun.playbackId,
        url: playbackFileUrl(root, begun.playbackId),
        revision,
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
    });
  }, [root, sequenceId, revision, pollJob]);

  // The progress comes from the shared job value while the ids match; a
  // revision change marks the shown file stale. Both derive during render,
  // so no effect needs to set state.
  let current = status;
  if (current.stage === "rendering" && sharedJob?.id === current.jobId) {
    current = { ...current, progress: sharedJob.progress };
  }
  if (current.stage === "ready" && current.revision !== revision) {
    current = { stage: "stale", playbackId: current.playbackId, url: current.url, revision: current.revision };
  }

  return {
    status: current,
    playingEdit: current.stage === "ready",
    start,
    backToSource,
  };
}
