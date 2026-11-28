import type { TimelineItem } from "@verbal/media";
import type { SourceWord } from "@verbal/sequence";

/**
 * Word cues for slide props (true_crime_demo_20261128).
 *
 * A prop item may name the transcript word it belongs to (`cueWordId`). The
 * export turns that word into `cueSeconds`: the time inside the scene at which
 * the word is spoken, so a template reveals the item on the word instead of on
 * an even schedule. Templates fall back to their own schedule without it.
 */

/** Seconds from the start of a scene's slice to a source time it plays, or null when it does not play it. */
export function cueSecondsInSlice(items: readonly TimelineItem[], sourceSeconds: number): number | null {
  let played = 0;
  for (const item of items) {
    if (item.kind === "silence") {
      played += item.durationSeconds;
      continue;
    }
    if (sourceSeconds >= item.startSeconds && sourceSeconds < item.endSeconds) {
      return played + (sourceSeconds - item.startSeconds);
    }
    played += item.endSeconds - item.startSeconds;
  }
  return null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Returns a copy of `props` where every object with a known, played
 * `cueWordId` also carries `cueSeconds`. Other values are copied unchanged.
 */
export function resolvePropCues(
  props: Record<string, unknown>,
  words: readonly SourceWord[],
  items: readonly TimelineItem[],
): Record<string, unknown> {
  const starts = new Map(words.map((word) => [word.id, word.start]));

  const visit = (value: unknown): unknown => {
    if (Array.isArray(value)) {
      return value.map(visit);
    }
    if (!isRecord(value)) {
      return value;
    }
    const copy: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(value)) {
      copy[key] = visit(child);
    }
    const start = typeof value.cueWordId === "string" ? starts.get(value.cueWordId) : undefined;
    const cue = start === undefined ? null : cueSecondsInSlice(items, start);
    if (cue !== null) {
      copy.cueSeconds = Math.round(cue * 1000) / 1000;
    }
    return copy;
  };

  return visit(props) as Record<string, unknown>;
}
