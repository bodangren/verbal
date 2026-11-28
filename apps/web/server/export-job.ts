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

/**
 * Moves a video start back onto the source's last real frame (spec S6-13).
 *
 * A source of `durationSeconds` holds frames before its end; a trim that starts
 * at or after `durationSeconds - 1/fps` can begin after the last frame and
 * encode nothing, so FFmpeg fails. The rounded frame count stays the same, and
 * the item then overlaps a real frame.
 */
function sourceFrameStart(
  startSeconds: number,
  sourceDurationSeconds: number | undefined,
  fps: number,
): number {
  if (
    sourceDurationSeconds === undefined ||
    !Number.isFinite(sourceDurationSeconds) ||
    sourceDurationSeconds <= 0
  ) {
    return startSeconds;
  }
  const lastFrameStart = Math.max(0, sourceDurationSeconds - 1 / fps);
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
 * frame (spec S6-13). `sourceDurationSeconds` is optional, so a caller without
 * a source keeps the plain rounding.
 */
export function frameRoundTimeline(
  items: readonly TimelineItem[],
  fps: number,
  sourceDurationSeconds?: number,
): FrameItem[] {
  const bounds = frameBoundaries(items, fps);
  const rounded: FrameItem[] = [];

  items.forEach((item, index) => {
    const bound = bounds[index];
    if (bound === undefined) return;
    const frames = bound.endFrame - bound.startFrame;
    if (frames < 1) return;
    const durationSeconds = frames / fps;
    const startSeconds =
      item.kind === "video"
        ? sourceFrameStart(item.startSeconds, sourceDurationSeconds, fps)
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
  sourceDurationSeconds?: number,
): TimelineItem[] {
  return frameRoundTimeline(items, fps, sourceDurationSeconds).map((entry) => entry.item);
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
