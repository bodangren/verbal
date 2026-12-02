import type { TimelineItem } from "@verbal/media";
import type { SourceWord } from "@verbal/sequence";
import type { ScriptTokenMap } from "@verbal/takes";
import { cueWordOf, type AnchorUnresolvedReason } from "./anchor-resolve";
import type { WordPosition } from "./talk-ranges";

/**
 * Word cues for slide props (true_crime_demo_20261128).
 *
 * A prop item may name the transcript word it belongs to (`cueWordId`). The
 * export turns that word into `cueSeconds`: the time inside the scene at which
 * the word is spoken, so a template reveals the item on the word instead of on
 * an even schedule. Templates fall back to their own schedule without it.
 *
 * A prop may instead name a script beat and token. That cue resolves through
 * the same token map as a scene anchor. A cue that does not resolve is dropped
 * and reported; it never becomes an even schedule.
 */

/** Seconds from the start of a scene's slice to a source time it plays, or null when it does not play it. */
export function cueSecondsInSlice(items: readonly TimelineItem[], sourceSeconds: number): number | null {
  let played = 0;
  for (const item of items) {
    if (item.kind === "silence") {
      played += item.durationSeconds;
      continue;
    }
    if (item.kind === "generated") {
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

/** The second argument accepts raw source words or the output of `wordPositions`. */
export type CueWord = SourceWord | WordPosition;

/** Token maps and word starts needed to resolve beat cues. */
export type PropCueContext = {
  scriptRevision: string;
  tokenMaps: ReadonlyMap<string, ScriptTokenMap>;
  /** Beats whose attempt cannot be used for a cue, with the machine reason. */
  beatIssues?: ReadonlyMap<string, "beat-skipped" | "ambiguous-attempt">;
  wordStarts: ReadonlyMap<string, number>;
};

/** One cue that could not be placed, with the prop path and the machine reason. */
export type DroppedPropCue = {
  path: string;
  reason: AnchorUnresolvedReason | "cue-not-in-scene" | "unknown-cue-word";
};

export type PropCueResult = {
  props: Record<string, unknown>;
  dropped: DroppedPropCue[];
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function wordOf(word: CueWord): { id: string; start: number; removed: boolean } {
  if ("entry" in word) {
    return {
      id: word.entry.wordId,
      start: word.entry.start,
      removed: word.entry.state === "removed",
    };
  }
  const entry = word as SourceWord & { state?: string };
  return { id: entry.id, start: entry.start, removed: entry.state === "removed" };
}

/**
 * Returns the resolved props and the list of dropped cues. Other values are
 * copied unchanged and the input is never modified.
 */
export function resolvePropCuesWithReport(
  props: Record<string, unknown>,
  words: readonly CueWord[],
  items: readonly TimelineItem[],
  context?: PropCueContext,
): PropCueResult {
  const starts = new Map<string, number>();
  const removed = new Set<string>();
  for (const word of words) {
    const entry = wordOf(word);
    if (entry.removed) {
      removed.add(entry.id);
    } else {
      starts.set(entry.id, entry.start);
    }
  }
  const dropped: DroppedPropCue[] = [];
  const drop = Symbol("drop");

  const visit = (value: unknown, path: string): unknown => {
    if (Array.isArray(value)) {
      return value
        .map((child, index) => visit(child, `${path}[${index}]`))
        .filter((child) => child !== drop);
    }
    if (!isRecord(value)) {
      return value;
    }
    const copy: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(value)) {
      const visited = visit(child, path === "" ? key : `${path}.${key}`);
      if (visited === drop) {
        if (
          isRecord(child) &&
          (typeof child.cueWordId === "string" || typeof child.cueBeatId === "string")
        ) {
          copy[`${key}Suppressed`] = true;
        }
      } else {
        copy[key] = visited;
      }
    }

    let wordId: string | undefined;
    let reason: DroppedPropCue["reason"] | undefined;
    if (typeof value.cueWordId === "string") {
      wordId = value.cueWordId;
      if (removed.has(wordId)) {
        reason = "words-removed";
      } else if (!starts.has(wordId)) {
        reason = "unknown-cue-word";
      }
    } else if (typeof value.cueBeatId === "string") {
      const cue = {
        cueBeatId: value.cueBeatId,
        ...(typeof value.cueTokenIndex === "number"
          ? { cueTokenIndex: value.cueTokenIndex }
          : {}),
        cueScriptRevision:
          typeof value.cueScriptRevision === "string" ? value.cueScriptRevision : "",
      };
      const resolution = context === undefined
        ? { ok: false as const, reason: "stale-cue" as const }
        : cueWordOf(cue, context.scriptRevision, context.tokenMaps, context.beatIssues);
      if (!resolution.ok) {
        reason = resolution.reason;
      } else {
        wordId = resolution.wordId;
        if (removed.has(wordId)) {
          reason = "words-removed";
        } else if (!starts.has(wordId)) {
          const cueStart = context?.wordStarts.get(wordId);
          if (cueStart === undefined) {
            wordId = undefined;
            reason = "token-missing";
          } else {
            starts.set(wordId, cueStart);
          }
        }
      }
    }

    if (reason !== undefined) {
      dropped.push({ path, reason });
      return drop;
    }
    if (wordId === undefined) {
      return copy;
    }
    const start = starts.get(wordId);
    const cue = start === undefined ? null : cueSecondsInSlice(items, start);
    if (cue === null) {
      dropped.push({ path, reason: "cue-not-in-scene" });
      return drop;
    }
    copy.cueSeconds = Math.round(cue * 1000) / 1000;
    return copy;
  };

  const result = visit(props, "");
  return {
    props: result === drop ? { cueSuppressed: true } : (result as Record<string, unknown>),
    dropped,
  };
}

/** Word ids named by props, both by `cueWordId` and by a resolved beat cue. */
export function cueWordIdsOf(
  props: Record<string, unknown>,
  context?: PropCueContext,
): string[] {
  const found = new Set<string>();
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) {
      value.forEach(visit);
      return;
    }
    if (!isRecord(value)) {
      return;
    }
    if (typeof value.cueWordId === "string") {
      found.add(value.cueWordId);
    }
    if (typeof value.cueBeatId === "string" && context !== undefined) {
      const resolution = cueWordOf(
        {
          cueBeatId: value.cueBeatId,
          ...(typeof value.cueTokenIndex === "number"
            ? { cueTokenIndex: value.cueTokenIndex }
            : {}),
          cueScriptRevision:
            typeof value.cueScriptRevision === "string" ? value.cueScriptRevision : "",
        },
        context.scriptRevision,
        context.tokenMaps,
        context.beatIssues,
      );
      if (resolution.ok) {
        found.add(resolution.wordId);
      }
    }
    Object.values(value).forEach(visit);
  };
  visit(props);
  return [...found];
}

/** Returns a copy of `props` where every resolved cue also carries `cueSeconds`. */
export function resolvePropCues(
  props: Record<string, unknown>,
  words: readonly CueWord[],
  items: readonly TimelineItem[],
  context?: PropCueContext,
): Record<string, unknown> {
  return resolvePropCuesWithReport(props, words, items, context).props;
}
