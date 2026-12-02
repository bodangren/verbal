import { createHash } from "node:crypto";
import { CutListError, type CutList, type CutRange } from "@verbal/media";
import {
  compileSequence,
  compiledDuration,
  type Clip,
  type CompiledItem,
  type ItemId,
  type ProjectedWord,
  type SequenceState,
} from "@verbal/sequence";
import { canonicalJson } from "@verbal/storyboard/hash";

/** One kept word occurrence, anchored to sequence time. */
export type AnchorEntry = {
  /** The view key `<wordId>@<itemId>` of the occurrence. */
  id: string;
  /** Seconds in the frozen sequence, not the source. */
  start: number;
  end: number;
};

export type FrozenMaster = {
  removedWordIds: string[];
  cutList: CutList;
  anchorWords: AnchorEntry[];
  masterDurationSeconds: number;
  /** Identifies the exact cut; a storyboard anchored to a different one must re-anchor. */
  fingerprint: string;
  /** True when the compiled timeline has no silence and the clips stay in source order, so the legacy fingerprint can match. */
  legacyEligible: boolean;
};

const FINGERPRINT_VERSION = 3;
const PRECISION = 1_000_000;
const MICROSECONDS = 1_000_000;
const EPSILON = 1e-9;

function round(value: number): number {
  return Math.round(value * PRECISION) / PRECISION;
}

/** Rounds seconds to whole microseconds, as the compiler does (spec D10). */
function toMicroseconds(value: number): number {
  return Math.round(value * MICROSECONDS);
}

function isVideo(item: CompiledItem): item is Extract<CompiledItem, { kind: "video" }> {
  return item.kind === "video";
}

/** The kept source ranges, in output order. */
function keptRanges(items: readonly CompiledItem[]): CutRange[] {
  return items.filter(isVideo).map((item) => ({ start: item.startSeconds, end: item.endSeconds }));
}

/** Source seconds not kept, as the complement of the kept ranges over `[0, duration)`. */
function removedRanges(kept: readonly CutRange[], duration: number): CutRange[] {
  const sorted = [...kept].sort((a, b) => a.start - b.start || a.end - b.end);
  const merged: CutRange[] = [];
  for (const range of sorted) {
    const last = merged.at(-1);
    if (last !== undefined && range.start <= last.end + EPSILON) {
      last.end = Math.max(last.end, range.end);
    } else {
      merged.push({ start: range.start, end: range.end });
    }
  }

  const removed: CutRange[] = [];
  let cursor = 0;

  for (const range of merged) {
    if (range.start > cursor) {
      removed.push({ start: cursor, end: range.start });
    }
    cursor = Math.max(cursor, range.end);
  }

  if (cursor < duration) {
    removed.push({ start: cursor, end: duration });
  }

  return removed;
}

/** A clip and the sequence time where it starts. */
type ClipAnchor = {
  clip: Clip;
  offsetSeconds: number;
};

/**
 * Maps each clip to the sequence time where it starts.
 *
 * Only clips, generated items and gaps add sequence time; a removed marker
 * plays nothing and adds none. The offsets run in whole microseconds, so they
 * equal the cumulative length of the compiled items before the item.
 */
function clipOffsets(state: SequenceState): Map<ItemId, ClipAnchor> {
  const anchors = new Map<ItemId, ClipAnchor>();
  let offsetUs = 0;

  for (const item of state.items) {
    if (item.kind === "clip") {
      anchors.set(item.id, { clip: item, offsetSeconds: offsetUs / MICROSECONDS });
      offsetUs += toMicroseconds(item.outSeconds) - toMicroseconds(item.inSeconds);
      continue;
    }
    if (item.kind === "gap") {
      offsetUs += toMicroseconds(item.seconds);
      continue;
    }
  }

  return anchors;
}

/** The sequence start of each generated item, in whole microseconds. */
function generatedOffsets(state: SequenceState): Map<ItemId, number> {
  const offsets = new Map<ItemId, number>();
  let offsetUs = 0;
  for (const item of state.items) {
    if (item.kind === "generated") {
      offsets.set(item.id, offsetUs);
    }
    if (item.kind === "clip") {
      offsetUs += toMicroseconds(item.outSeconds) - toMicroseconds(item.inSeconds);
    } else if (item.kind === "generated") {
      offsetUs += toMicroseconds(item.outSeconds) - toMicroseconds(item.inSeconds);
    } else if (item.kind === "gap") {
      offsetUs += toMicroseconds(item.seconds);
    }
  }
  return offsets;
}

/**
 * Maps each kept word occurrence to sequence time by its view key.
 *
 * A word kept in two clips gives two anchors with two keys. The time is the
 * clip's sequence start plus the word offset inside the clip, clamped to the
 * clip. A generated word anchors to the generated item's sequence start plus
 * its asset-local offset inside the item. Removed words play no part.
 */
function mapTimelineAnchors(
  projection: readonly ProjectedWord[],
  clips: ReadonlyMap<ItemId, ClipAnchor>,
  state: SequenceState,
  generatedAt: ReadonlyMap<ItemId, number>,
): AnchorEntry[] {
  const anchors: AnchorEntry[] = [];

  for (const entry of projection) {
    if (entry.state !== "kept" || entry.itemId === null) {
      continue;
    }
    const generated = state.items.find((item) => item.id === entry.itemId);
    if (generated !== undefined && generated.kind === "generated") {
      const baseUs = generatedAt.get(generated.id) ?? 0;
      const length = generated.outSeconds - generated.inSeconds;
      const fromStart = Math.min(length, Math.max(0, entry.start - generated.inSeconds));
      const fromEnd = Math.min(length, Math.max(0, entry.end - generated.inSeconds));
      anchors.push({
        id: entry.key,
        start: round(baseUs / MICROSECONDS + fromStart),
        end: round(baseUs / MICROSECONDS + fromEnd),
      });
      continue;
    }
    const at = clips.get(entry.itemId);
    if (at === undefined) {
      continue;
    }

    const { clip, offsetSeconds } = at;
    const length = clip.outSeconds - clip.inSeconds;
    const fromStart = Math.min(length, Math.max(0, entry.start - clip.inSeconds));
    const fromEnd = Math.min(length, Math.max(0, entry.end - clip.inSeconds));

    anchors.push({
      id: entry.key,
      start: round(offsetSeconds + fromStart),
      end: round(offsetSeconds + fromEnd),
    });
  }

  return anchors;
}

/** The word ids no clip keeps, each once, in view order. */
function removedWordIdsOf(projection: readonly ProjectedWord[]): string[] {
  const seen = new Set<string>();
  const removed: string[] = [];
  for (const entry of projection) {
    if (entry.state !== "removed" || seen.has(entry.wordId)) {
      continue;
    }
    seen.add(entry.wordId);
    removed.push(entry.wordId);
  }
  return removed;
}

/** True when no clip starts before the clip before it, so kept ranges stay in source order. */
function clipsInSourceOrder(state: SequenceState): boolean {
  let previousStart = Number.NEGATIVE_INFINITY;
  for (const item of state.items) {
    if (item.kind !== "clip") {
      continue;
    }
    if (item.inSeconds < previousStart) {
      return false;
    }
    previousStart = item.inSeconds;
  }
  return true;
}

export type FreezeSequenceInput = {
  /** The sequence state at the revision to freeze. */
  state: SequenceState;
  /** The projected view of that state, from `project(state, words)`. */
  projection: readonly ProjectedWord[];
};

/**
 * Freezes a sequence revision into a cut list and anchor index.
 *
 * The timeline comes from `compileSequence`, so no word time decides what is
 * kept. The anchor index maps each kept occurrence by its view key to
 * sequence time, so storyboard scenes anchor to the frozen order.
 */
export function freezeSequence(input: FreezeSequenceInput): FrozenMaster {
  const { state, projection } = input;
  if (!Number.isFinite(state.sourceDurationSeconds) || state.sourceDurationSeconds <= 0) {
    throw new CutListError("invalid-duration", "duration must be a positive number");
  }

  const items = compileSequence(state);
  const kept = keptRanges(items);
  const keptDurationSeconds = round(
    kept.reduce((total, range) => total + (range.end - range.start), 0),
  );
  const sourceDurationSeconds = round(state.sourceDurationSeconds);

  const cutList: CutList = {
    durationSeconds: sourceDurationSeconds,
    kept,
    removed: removedRanges(kept, sourceDurationSeconds),
    keptDurationSeconds,
  };

  const anchorWords = mapTimelineAnchors(projection, clipOffsets(state), state, generatedOffsets(state));
  const removedWordIds = removedWordIdsOf(projection);

  const legacyEligible =
    !items.some((item) => item.kind === "silence") &&
    !items.some((item) => item.kind === "generated") &&
    clipsInSourceOrder(state);

  const fingerprint = createHash("sha256")
    .update(canonicalJson({ v: FINGERPRINT_VERSION, items, anchors: anchorWords }))
    .digest("hex");

  return {
    removedWordIds,
    cutList,
    anchorWords,
    masterDurationSeconds: compiledDuration(items),
    fingerprint,
    legacyEligible,
  };
}

/**
 * The pre-v3 fingerprint: removals plus the kept source ranges. A stored
 * fingerprint from a project frozen before the compiled sequence still matches
 * this, so an unedited project does not re-anchor after the upgrade.
 */
export function legacyFingerprint(frozen: FrozenMaster): string {
  return createHash("sha256")
    .update(canonicalJson({ removedWordIds: frozen.removedWordIds, kept: frozen.cutList.kept }))
    .digest("hex");
}

/** True when a storyboard was anchored to a different cut than the one frozen now. */
export function requiresReanchor(frozen: FrozenMaster, fingerprint: string): boolean {
  if (fingerprint === frozen.fingerprint) {
    return false;
  }
  if (frozen.legacyEligible && fingerprint === legacyFingerprint(frozen)) {
    return false;
  }
  return true;
}
