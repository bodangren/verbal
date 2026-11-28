import { EPSILON, roundSeconds } from "./time";
import {
  BOUNDARY_HANDLE_SECONDS,
  type Point,
  type ProjectedWord,
  type Refusal,
  type SequenceState,
  type SourceWord,
  type Target,
} from "./types";

/** One second holds this many integer microseconds (spec D10). */
const MICROSECONDS = 1_000_000;

/** Rounds seconds to whole microseconds. */
const toMicro = (seconds: number): number => Math.round(seconds * MICROSECONDS);

/** A selection that the selection resolvers refuse, with code and message. */
function refusal(message: string): Refusal {
  return { ok: false, code: "invalid-operation", message };
}

/** A copy of `words` sorted by start (stable). */
function sortedWords(words: readonly SourceWord[]): SourceWord[] {
  return [...words].sort((a, b) => a.start - b.start);
}

/**
 * One inseparable group of source-time neighbours (spec "Word boundaries for
 * overlapping words"): a contiguous run of sorted word indices. A word joins
 * the current group when no integer microsecond lies after the group's
 * largest midpoint and at or before the word's midpoint; otherwise it starts
 * a new group. Consecutive groups that still cannot be separated merge back.
 */
type WordGroup = {
  /** First sorted index of the group. */
  start: number;
  /** Last sorted index of the group. */
  end: number;
  /** Largest `(start_µs + end_µs)` of the group. */
  maxMid2: number;
  /** Smallest `(start_µs + end_µs)` of the group. */
  minMid2: number;
  /** Largest word end of the group, in whole microseconds. */
  maxEndUs: number;
  /** Smallest word start of the group, in whole microseconds. */
  minStartUs: number;
};

/** Two groups form one when no boundary can lie between them. */
function inseparable(left: WordGroup, right: WordGroup): boolean {
  return Math.floor(right.minMid2 / 2) <= Math.floor(left.maxMid2 / 2);
}

/** Builds the inseparable groups of `sorted` in start order. */
function buildGroups(sorted: readonly SourceWord[]): WordGroup[] {
  const groups: WordGroup[] = [];
  for (let index = 0; index < sorted.length; index += 1) {
    const word = sorted[index]!;
    const mid2 = toMicro(word.start) + toMicro(word.end);
    const endUs = toMicro(word.end);
    const startUs = toMicro(word.start);
    const top = groups[groups.length - 1];
    if (top && Math.floor(mid2 / 2) <= Math.floor(top.maxMid2 / 2)) {
      top.end = index;
      top.maxMid2 = Math.max(top.maxMid2, mid2);
      top.minMid2 = Math.min(top.minMid2, mid2);
      top.maxEndUs = Math.max(top.maxEndUs, endUs);
      top.minStartUs = Math.min(top.minStartUs, startUs);
    } else {
      groups.push({ start: index, end: index, maxMid2: mid2, minMid2: mid2, maxEndUs: endUs, minStartUs: startUs });
    }
    while (groups.length >= 2) {
      const next = groups[groups.length - 1]!;
      const prev = groups[groups.length - 2]!;
      if (!inseparable(prev, next)) break;
      groups.pop();
      prev.end = next.end;
      prev.maxMid2 = Math.max(prev.maxMid2, next.maxMid2);
      prev.minMid2 = Math.min(prev.minMid2, next.minMid2);
      prev.maxEndUs = Math.max(prev.maxEndUs, next.maxEndUs);
      prev.minStartUs = Math.min(prev.minStartUs, next.minStartUs);
    }
  }
  return groups;
}

/** The group that holds the sorted `index`. Every index belongs to one group. */
function groupOf(groups: readonly WordGroup[], index: number): number {
  for (let gi = 0; gi < groups.length; gi += 1) {
    if (index <= (groups[gi]?.end ?? -1)) return gi;
  }
  return groups.length - 1;
}

/** Adds every word of each touched group to the selection. */
function expandToGroups(groups: readonly WordGroup[], indices: ReadonlySet<number>): Set<number> {
  const expanded = new Set<number>();
  for (const group of groups) {
    let hit = false;
    for (let index = group.start; index <= group.end; index += 1) {
      if (indices.has(index)) {
        hit = true;
        break;
      }
    }
    if (hit) {
      for (let index = group.start; index <= group.end; index += 1) expanded.add(index);
    }
  }
  return expanded;
}

/**
 * The end boundary of group `gi`: the gap midpoint of the group's largest
 * end and the next group's smallest start, capped at the handle and the next
 * start, clamped after the group's largest midpoint and at or before the
 * next group's smallest midpoint. The last group ends at the source duration
 * or one handle past its largest end.
 */
function groupEndBoundary(groups: readonly WordGroup[], gi: number, durationSeconds: number): number {
  const group = groups[gi]!;
  const next = groups[gi + 1];
  if (!next) {
    return roundSeconds(Math.min(durationSeconds, group.maxEndUs / MICROSECONDS + BOUNDARY_HANDLE_SECONDS));
  }
  const gapMid = Math.round((group.maxEndUs + next.minStartUs) / 2);
  const candidate = Math.min(gapMid, group.maxEndUs + toMicro(BOUNDARY_HANDLE_SECONDS), next.minStartUs);
  const lower = Math.floor(group.maxMid2 / 2) + 1;
  const upper = Math.floor(next.minMid2 / 2);
  return Math.min(Math.max(candidate, lower), upper) / MICROSECONDS;
}

/** The source position of each word id in the sorted transcript. */
function sourceIndexById(sorted: readonly SourceWord[]): Map<string, number> {
  const indexOfWord = new Map<string, number>();
  sorted.forEach((word, index) => {
    if (!indexOfWord.has(word.id)) indexOfWord.set(word.id, index);
  });
  return indexOfWord;
}

/**
 * The boundary after `words[index]` (spec "Boundary rule" and "Word
 * boundaries for overlapping words"): the end boundary of the word's
 * inseparable group. On equal distance the earlier position wins. The caller
 * passes the words sorted by start.
 */
export function boundaryAfter(
  words: readonly SourceWord[],
  index: number,
  durationSeconds: number,
): number {
  const sorted = sortedWords(words);
  if (sorted.length === 0) return 0;
  const position = Math.min(Math.max(index, 0), sorted.length - 1);
  const groups = buildGroups(sorted);
  return groupEndBoundary(groups, groupOf(groups, position), durationSeconds);
}

/**
 * The boundary before `words[index]`: the end boundary of the previous
 * group, or one handle before the first group, never before the source
 * start. The caller passes the words sorted by start.
 */
export function boundaryBefore(
  words: readonly SourceWord[],
  index: number,
  durationSeconds: number,
): number {
  const sorted = sortedWords(words);
  if (sorted.length === 0) return 0;
  if (index <= 0) {
    const first = buildGroups(sorted)[0]!;
    return roundSeconds(Math.max(0, first.minStartUs / MICROSECONDS - BOUNDARY_HANDLE_SECONDS));
  }
  return boundaryAfter(sorted, index - 1, durationSeconds);
}

/**
 * Resolves selected kept keys of the view into cut targets (spec
 * "Selection"). Selecting any word of an inseparable group selects the whole
 * group. Each range runs from the boundary before the first selected word of
 * a clip to the boundary after its last, clamped to the clip. Targets come in
 * sequence order. A cut and a restore of the same words use the same source
 * range.
 */
export function resolveCut(
  state: SequenceState,
  projection: readonly ProjectedWord[],
  words: readonly SourceWord[],
  keys: readonly string[],
): Target[] | Refusal {
  if (keys.length === 0) return refusal("Select at least one kept word.");
  const sorted = sortedWords(words);
  const groups = buildGroups(sorted);
  const indexOfWord = sourceIndexById(sorted);
  const byKey = new Map(projection.map((entry) => [entry.key, entry]));
  const selectedByItem = new Map<string, Set<number>>();
  const selected = new Set<number>();
  const seen = new Set<string>();

  for (const key of keys) {
    if (seen.has(key)) continue;
    seen.add(key);
    const entry = byKey.get(key);
    if (!entry) return refusal("That selection is not in the view.");
    if (entry.state !== "kept" || entry.itemId === null) {
      return refusal("Restore removed words instead of cutting them.");
    }
    if (state.items.find((item) => item.id === entry.itemId)?.kind !== "clip") {
      return refusal("That clip is not in the sequence.");
    }
    const sourceIndex = indexOfWord.get(entry.wordId);
    if (sourceIndex === undefined) return refusal("That selection is not in the transcript.");
    selected.add(sourceIndex);
    const bucket = selectedByItem.get(entry.itemId);
    if (bucket) bucket.add(sourceIndex);
    else selectedByItem.set(entry.itemId, new Set([sourceIndex]));
  }

  // Selecting any word of an inseparable group selects the whole group, but
  // only inside the selected occurrences: another occurrence of the same word
  // in another item stays untouched.
  const expanded = expandToGroups(groups, selected);
  const indicesByItem = new Map<string, number[]>();
  for (const entry of projection) {
    if (entry.state !== "kept" || entry.itemId === null) continue;
    if (!selectedByItem.has(entry.itemId)) continue;
    const sourceIndex = indexOfWord.get(entry.wordId);
    if (sourceIndex === undefined || !expanded.has(sourceIndex)) continue;
    const bucket = indicesByItem.get(entry.itemId);
    if (bucket) bucket.push(sourceIndex);
    else indicesByItem.set(entry.itemId, [sourceIndex]);
  }

  const targets: Target[] = [];
  for (const item of state.items) {
    if (item.kind !== "clip") continue;
    const indices = indicesByItem.get(item.id);
    if (!indices) continue;
    indices.sort((a, b) => a - b);
    let runStart = 0;
    while (runStart < indices.length) {
      let runEnd = runStart;
      while (runEnd + 1 < indices.length) {
        const current = indices[runEnd];
        const following = indices[runEnd + 1];
        if (current === undefined || following !== current + 1) break;
        runEnd += 1;
      }
      const firstIndex = indices[runStart] ?? 0;
      const lastIndex = indices[runEnd] ?? 0;
      const inSeconds = roundSeconds(
        Math.max(
          item.inSeconds,
          boundaryBefore(sorted, firstIndex, state.sourceDurationSeconds),
        ),
      );
      const outSeconds = roundSeconds(
        Math.min(
          item.outSeconds,
          boundaryAfter(sorted, lastIndex, state.sourceDurationSeconds),
        ),
      );
      if (inSeconds < outSeconds) targets.push({ itemId: item.id, inSeconds, outSeconds });
      runStart = runEnd + 1;
    }
  }

  return targets;
}

type Occurrence = { itemId: string; viewIndex: number; sourceIndex: number };

/**
 * Resolves selected kept keys of the view into move targets (spec
 * "Selection"). Selecting any word of an inseparable group selects the whole
 * group. A move needs one contiguous span: the selection may leave no kept
 * word unselected between its first and last occurrence in view order. The
 * targets cover the whole span in sequence order so `apply` accepts them:
 * the first clip runs from the boundary before its selected words to its
 * clip end, the last clip runs from its clip start to the boundary after its
 * selected words, every clip between them moves whole as its full range, and
 * every gap or removed range between them moves as `{itemId}`. Refuses an
 * empty selection, an unknown or removed key, a hole, and a clip that is not
 * in the sequence.
 */
export function resolveMove(
  state: SequenceState,
  projection: readonly ProjectedWord[],
  words: readonly SourceWord[],
  keys: readonly string[],
): Target[] | Refusal {
  if (keys.length === 0) return refusal("Select at least one kept word.");
  const sorted = sortedWords(words);
  const groups = buildGroups(sorted);
  const indexOfWord = sourceIndexById(sorted);
  const byKey = new Map(projection.map((entry) => [entry.key, entry]));
  const viewIndexByKey = new Map(projection.map((entry, index) => [entry.key, index]));
  const selected = new Set<number>();
  const selectedItems = new Set<string>();
  const seen = new Set<string>();

  for (const key of keys) {
    if (seen.has(key)) continue;
    seen.add(key);
    const entry = byKey.get(key);
    if (!entry) return refusal("That selection is not in the view.");
    if (entry.state !== "kept" || entry.itemId === null) {
      return refusal("Restore removed words instead of moving them.");
    }
    if (state.items.find((item) => item.id === entry.itemId)?.kind !== "clip") {
      return refusal("That clip is not in the sequence.");
    }
    const sourceIndex = indexOfWord.get(entry.wordId);
    if (sourceIndex === undefined) return refusal("That selection is not in the transcript.");
    selected.add(sourceIndex);
    selectedItems.add(entry.itemId);
  }

  // Selecting any word of an inseparable group selects the whole group, but
  // only inside the selected occurrences: another occurrence of the same word
  // in another item stays untouched.
  const expanded = expandToGroups(groups, selected);
  const byItem = new Map<string, Occurrence[]>();
  for (const entry of projection) {
    if (entry.state !== "kept" || entry.itemId === null) continue;
    if (!selectedItems.has(entry.itemId)) continue;
    const sourceIndex = indexOfWord.get(entry.wordId);
    if (sourceIndex === undefined || !expanded.has(sourceIndex)) continue;
    const viewIndex = viewIndexByKey.get(entry.key);
    if (viewIndex === undefined) return refusal("That selection is not in the view.");
    const occurrence = { itemId: entry.itemId, viewIndex, sourceIndex };
    const bucket = byItem.get(entry.itemId);
    if (bucket) bucket.push(occurrence);
    else byItem.set(entry.itemId, [occurrence]);
  }

  for (const itemId of byItem.keys()) {
    const index = state.items.findIndex((item) => item.id === itemId);
    if (index < 0 || state.items[index]?.kind !== "clip") {
      return refusal("That clip is not in the sequence.");
    }
  }

  const ordered = [...byItem.values()].flat().sort((a, b) => a.viewIndex - b.viewIndex);
  for (let position = 1; position < ordered.length; position += 1) {
    const previous = ordered[position - 1];
    const current = ordered[position];
    if (!previous || !current) continue;
    for (let index = previous.viewIndex + 1; index < current.viewIndex; index += 1) {
      if (projection[index]?.state === "kept") {
        return refusal(
          "Move needs a continuous selection: unselected words sit between the selected words.",
        );
      }
    }
  }

  const firstOccurrence = ordered[0];
  const lastOccurrence = ordered[ordered.length - 1];
  if (!firstOccurrence || !lastOccurrence) return refusal("Select at least one kept word.");
  const firstIndex = state.items.findIndex((item) => item.id === firstOccurrence.itemId);
  const lastIndex = state.items.findIndex((item) => item.id === lastOccurrence.itemId);
  if (firstIndex < 0 || lastIndex < firstIndex) {
    return refusal("That clip is not in the sequence.");
  }

  const targets: Target[] = [];
  const duration = state.sourceDurationSeconds;
  for (let index = firstIndex; index <= lastIndex; index += 1) {
    const item = state.items[index];
    if (!item) continue;
    if (item.kind !== "clip") {
      targets.push({ itemId: item.id });
      continue;
    }
    const indices = (byItem.get(item.id) ?? [])
      .map((occurrence) => occurrence.sourceIndex)
      .sort((a, b) => a - b);
    const lowest = indices[0];
    const highest = indices[indices.length - 1];
    let inSeconds: number;
    let outSeconds: number;
    if (index === firstIndex && index === lastIndex) {
      if (lowest === undefined || highest === undefined) {
        return refusal("That clip is not in the sequence.");
      }
      inSeconds = roundSeconds(
        Math.max(item.inSeconds, boundaryBefore(sorted, lowest, duration)),
      );
      outSeconds = roundSeconds(
        Math.min(item.outSeconds, boundaryAfter(sorted, highest, duration)),
      );
    } else if (index === firstIndex) {
      if (lowest === undefined) return refusal("That clip is not in the sequence.");
      inSeconds = roundSeconds(
        Math.max(item.inSeconds, boundaryBefore(sorted, lowest, duration)),
      );
      outSeconds = item.outSeconds;
    } else if (index === lastIndex) {
      if (highest === undefined) return refusal("That clip is not in the sequence.");
      inSeconds = item.inSeconds;
      outSeconds = roundSeconds(
        Math.min(item.outSeconds, boundaryAfter(sorted, highest, duration)),
      );
    } else {
      inSeconds = item.inSeconds;
      outSeconds = item.outSeconds;
    }
    if (inSeconds >= outSeconds) return refusal("The selection gives an empty range.");
    targets.push({ itemId: item.id, inSeconds, outSeconds });
  }

  const covered = new Set(targets.map((target) => target.itemId));
  for (const itemId of byItem.keys()) {
    if (!covered.has(itemId)) return refusal("That clip is not in the sequence.");
  }
  return targets;
}

/**
 * Resolves selected removed keys of the view into restore targets (spec
 * "Selection"). Selecting any word of an inseparable group selects the whole
 * group. Every key must name a removed word of the current view, as
 * `<wordId>@<removedId>`. Keys group by removed range; within one range, runs
 * of selected words that are next to each other in source order give one
 * target each, from the boundary before the first to the boundary after the
 * last, clamped to the removed range. A removed word between two selected
 * words that is not selected stays removed.
 */
export function resolveRestoreKeys(
  state: SequenceState,
  projection: readonly ProjectedWord[],
  words: readonly SourceWord[],
  keys: readonly string[],
): { targets: Target[] } | Refusal {
  if (keys.length === 0) return refusal("Select at least one removed word.");
  const sorted = sortedWords(words);
  const groups = buildGroups(sorted);
  const indexOfWord = sourceIndexById(sorted);
  const byKey = new Map(projection.map((entry) => [entry.key, entry]));
  const selected = new Set<number>();
  const selectedItems = new Set<string>();
  const seen = new Set<string>();

  for (const key of keys) {
    if (seen.has(key)) continue;
    seen.add(key);
    const entry = byKey.get(key);
    if (!entry) return refusal(`The word ${key} is not in the transcript view.`);
    if (entry.state !== "removed" || entry.itemId === null) {
      return refusal(`The word ${key} is kept; restore only removed words.`);
    }
    const item = state.items.find((candidate) => candidate.id === entry.itemId);
    if (!item || item.kind !== "removed") {
      return refusal(`The word ${key} is kept; restore only removed words.`);
    }
    const sourceIndex = indexOfWord.get(entry.wordId);
    if (sourceIndex === undefined) return refusal("That selection is not in the transcript.");
    selected.add(sourceIndex);
    selectedItems.add(item.id);
  }

  // Selecting any word of an inseparable group selects the whole group, but
  // only inside the selected removed ranges: another occurrence of the same
  // word in another range stays removed.
  const expanded = expandToGroups(groups, selected);
  const indicesByItem = new Map<string, number[]>();
  for (const entry of projection) {
    if (entry.state !== "removed" || entry.itemId === null) continue;
    if (!selectedItems.has(entry.itemId)) continue;
    const item = state.items.find((candidate) => candidate.id === entry.itemId);
    if (!item || item.kind !== "removed") continue;
    const sourceIndex = indexOfWord.get(entry.wordId);
    if (sourceIndex === undefined || !expanded.has(sourceIndex)) continue;
    const bucket = indicesByItem.get(item.id);
    if (bucket) bucket.push(sourceIndex);
    else indicesByItem.set(item.id, [sourceIndex]);
  }

  const targets: Target[] = [];
  for (const item of state.items) {
    if (item.kind !== "removed") continue;
    const indices = indicesByItem.get(item.id);
    if (!indices) continue;
    indices.sort((a, b) => a - b);
    let runStart = 0;
    while (runStart < indices.length) {
      let runEnd = runStart;
      while (runEnd + 1 < indices.length && indices[runEnd + 1] === (indices[runEnd] ?? 0) + 1) runEnd += 1;
      const firstIndex = indices[runStart] ?? 0;
      const lastIndex = indices[runEnd] ?? 0;
      const inSeconds = roundSeconds(
        Math.max(
          item.inSeconds,
          boundaryBefore(sorted, firstIndex, state.sourceDurationSeconds),
        ),
      );
      const outSeconds = roundSeconds(
        Math.min(
          item.outSeconds,
          boundaryAfter(sorted, lastIndex, state.sourceDurationSeconds),
        ),
      );
      if (inSeconds >= outSeconds) return refusal("The selection gives an empty range.");
      targets.push({ itemId: item.id, inSeconds, outSeconds });
      runStart = runEnd + 1;
    }
  }

  if (targets.length === 0) {
    return refusal("That removed range is not in the sequence.");
  }
  return { targets };
}

/**
 * The insert-gap point at the end of a kept word occurrence ("insert silence
 * after this word"). Inside its clip it is the word's end time. When the word
 * ends at or after the clip end, it is the point before the next item of the
 * sequence (a gap or a clip), or the end of the sequence (`null`). Refuses an
 * unknown key, a removed word, or a word whose clip is not in `state`.
 */
export function gapPointAfterWord(
  state: SequenceState,
  projection: readonly ProjectedWord[],
  key: string,
): { ok: true; point: Point } | Refusal {
  const entry = projection.find((word) => word.key === key);
  if (entry === undefined) return refusal(`The word ${key} is not in the transcript view.`);
  if (entry.state !== "kept" || entry.itemId === null) {
    return refusal("Silence can follow only a kept word.");
  }

  const index = state.items.findIndex((item) => item.id === entry.itemId);
  const item = state.items[index];
  if (item === undefined || item.kind !== "clip") {
    return refusal(`The clip ${entry.itemId} is not in the sequence.`);
  }

  const end = roundSeconds(entry.end);
  if (end > item.inSeconds + EPSILON && end < item.outSeconds - EPSILON) {
    return { ok: true, point: { itemId: item.id, atSeconds: end } };
  }
  const next = state.items[index + 1];
  return { ok: true, point: next === undefined ? null : { itemId: next.id } };
}
