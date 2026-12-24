import type { JobRegistry } from "@verbal/core";
import { ExportError, type TimelineItem } from "@verbal/media";
import { frameBoundaries } from "@verbal/sequence";

export type JobReport = (fraction: number, message?: string) => void;

/** One rounded item with the frame range it covers. */
export type FrameItem = {
  item: TimelineItem;
  startFrame: number;
  endFrame: number;
};

/** The source's own length and frame rate, for the last-frame rule. */
export type SourceFrame = {
  durationSeconds?: number;
  /** The source's frame rate, not the output rate. */
  fps?: number;
};

/**
 * Moves a video start back onto the source's last real frame (spec S6-13).
 *
 * A source of `durationSeconds` holds frames before its end; a trim that starts
 * at or after the source's last frame time can begin after that frame and
 * encode nothing, so FFmpeg fails. The last frame time uses the SOURCE frame
 * rate, so a 25 fps source exported at 30 fps keeps a real frame. The rounded
 * frame count stays the same, and the item then overlaps a real frame. Without
 * a source frame rate the output rate is the fallback.
 */
function sourceFrameStart(
  startSeconds: number,
  source: SourceFrame | undefined,
  outputFps: number,
): number {
  const durationSeconds = source?.durationSeconds;
  if (
    durationSeconds === undefined ||
    !Number.isFinite(durationSeconds) ||
    durationSeconds <= 0
  ) {
    return startSeconds;
  }
  const sourceFps =
    source?.fps !== undefined && Number.isFinite(source.fps) && source.fps > 0
      ? source.fps
      : outputFps;
  const lastFrameStart = Math.max(0, durationSeconds - 1 / sourceFps);
  return Math.min(startSeconds, lastFrameStart);
}

/**
 * Rounds a timeline to whole frames and keeps each item's frame range.
 *
 * This is the one rounding step of an export (spec D10): the cumulative
 * boundaries come from `frameBoundaries`, so the total error stays below one
 * frame for any item count. An item whose boundaries round to the same frame
 * plays nothing and is dropped. A video item keeps its source start, unless
 * that start lies past the source's last frame; it then moves back onto that
 * frame at the source's own rate (spec S6-13). `source` is optional, so a
 * caller without a source keeps the plain rounding.
 */
export function frameRoundTimeline(
  items: readonly TimelineItem[],
  fps: number,
  source?: SourceFrame,
): FrameItem[] {
  const bounds = frameBoundaries(items, fps);
  const rounded: FrameItem[] = [];

  items.forEach((item, index) => {
    const bound = bounds[index];
    if (bound === undefined) return;
    const frames = bound.endFrame - bound.startFrame;
    if (frames < 1) return;
    const durationSeconds = frames / fps;
    if (item.kind === "generated") {
      rounded.push({
        item: { ...item, durationSeconds },
        startFrame: bound.startFrame,
        endFrame: bound.endFrame,
      });
      return;
    }
    const startSeconds =
      item.kind === "video"
        ? sourceFrameStart(item.startSeconds, source, fps)
        : 0;
    rounded.push({
      item:
        item.kind === "video"
          ? {
              kind: "video",
              startSeconds,
              endSeconds: startSeconds + durationSeconds,
            }
          : { kind: "silence", durationSeconds },
      startFrame: bound.startFrame,
      endFrame: bound.endFrame,
    });
  });

  return rounded;
}

/**
 * Rounds the duration of each item to whole frames (spec D10).
 *
 * The cumulative sequence-time boundaries round to the nearest frame, and an
 * item's duration is the distance between its two rounded boundaries. The
 * total error stays below one frame for any number of items. `frameRoundTimeline`
 * keeps the frame ranges for callers that split the timeline into scenes.
 * `frameBoundaries` refuses an fps that is not finite and above zero.
 */
export function frameRoundItems(
  items: readonly TimelineItem[],
  fps: number,
  source?: SourceFrame,
): TimelineItem[] {
  return frameRoundTimeline(items, fps, source).map((entry) => entry.item);
}

/** The part of a step export that renders the steps; the sound pass follows. */
const RENDER_SHARE = 0.6;
/** Where the final join starts; the rest is the join and the publish. */
const JOIN_START = 0.9;

/** The job progress after `done` of `count` steps are rendered. */
export function renderFraction(done: number, count: number): number {
  return (done / count) * RENDER_SHARE;
}

/** Reports the sound pass of `joinSteps`, then the start of the final join. */
export function reportJoin(report: JobReport): (done: number, count: number) => void {
  return (done, count) => {
    if (done === count) {
      report(JOIN_START, "Concatenating segments");
      return;
    }
    report(
      RENDER_SHARE + (done / count) * (JOIN_START - RENDER_SHARE),
      `Preparing the sound of step ${done + 1} of ${count}`,
    );
  };
}

/**
 * Runs a unit of work against a job's lifecycle.
 *
 * Progress writes are serialised through a promise chain, so the job can never
 * be completed before its last progress update lands. A cancellation is
 * reported as `cancelled`, not `failed`.
 */
export async function runExportJob(
  registry: JobRegistry,
  jobId: string,
  work: (report: JobReport, signal: AbortSignal) => Promise<unknown>,
): Promise<void> {
  const signal = registry.signalOf(jobId);
  if (signal === undefined) {
    throw new Error(`job ${jobId} has no abort signal`);
  }
  let pending: Promise<unknown> = Promise.resolve();

  const report: JobReport = (fraction, message) => {
    pending = pending
      .then(() => registry.progress(jobId, fraction, message))
      .catch(() => undefined);
  };

  try {
    await registry.start(jobId);
    const result = await work(report, signal);
    await pending;
    if (signal.aborted) return;
    await registry.complete(jobId, result ?? null);
  } catch (error) {
    await pending;

    if (error instanceof ExportError && error.code === "cancelled") {
      await registry.cancel(jobId).catch(() => undefined);
      return;
    }

    const message = error instanceof Error ? error.message : String(error);
    await registry.fail(jobId, message).catch(() => undefined);
  }
}
