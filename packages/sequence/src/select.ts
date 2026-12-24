import { EPSILON, roundSeconds } from "./time";
import {
  BOUNDARY_HANDLE_SECONDS,
  type Point,
  type ProjectedWord,
  type Refusal,
  type SequenceItem,
  type SequenceState,
  type SourceWord,
  type Target,
} from "./types";
import { isNormalized } from "./words";

/** One second holds this many integer microseconds (spec D10). */
const MICROSECONDS = 1_000_000;

/** The boundary handle in whole microseconds. */
const HANDLE_US = Math.round(BOUNDARY_HANDLE_SECONDS * MICROSECONDS);

/** The message of every resolver that needs a normalised transcript. */
const NOT_NORMALISED = "The transcript words are not normalised.";

/** Rounds seconds to whole microseconds. */
const toMicro = (seconds: number): number => Math.round(seconds * MICROSECONDS);

/** A selection that the selection resolvers refuse, with code and message. */
function refusal(message: string): Refusal {
  return { ok: false, code: "invalid-operation", message };
}

/** A copy of `words` sorted by start, then end, in whole microseconds. */
function sortedWords(words: readonly SourceWord[]): SourceWord[] {
  return [...words].sort(
    (a, b) => toMicro(a.start) - toMicro(b.start) || toMicro(a.end) - toMicro(b.end),
  );
}

/** Twice a word's midpoint in whole microseconds, so the .5 case stays exact. */
const midSum = (word: SourceWord): number => toMicro(word.start) + toMicro(word.end);

/** The source position of each word id in the sorted transcript. */
function sourceIndexById(sorted: readonly SourceWord[]): Map<string, number> {
  const indexOfWord = new Map<string, number>();
  sorted.forEach((word, index) => {
    if (!indexOfWord.has(word.id)) indexOfWord.set(word.id, index);
  });
  return indexOfWord;
}

/**
 * The end boundary of the sorted word at `index`, in start order (spec
 * "Boundary rule" and "Word boundaries for overlapping words"). Between two
 * words it is the gap midpoint under the handle cap, in whole microseconds,
 * clamped into `[floor(midpoint of the word) + 1, floor(midpoint of the next
 * word)]`: later than the first midpoint and at most the second. On equal
 * distance the earlier position wins. The caller passes normalised words, so
 * the clamp range is never empty.
 */
function boundaryAfterSorted(
  sorted: readonly SourceWord[],
  index: number,
  durationSeconds: number,
): number {
  const position = Math.min(Math.max(index, 0), sorted.length - 1);
  const word = sorted[position]!;
  const next = sorted[position + 1];
  if (next === undefined) {
    return roundSeconds(
      Math.min(durationSeconds, (toMicro(word.end) + HANDLE_US) / MICROSECONDS),
    );
  }
  // A half-microsecond gap midpoint rounds down: the earlier position wins.
  const gapMid = Math.floor((toMicro(word.end) + toMicro(next.start)) / 2);
  const candidate = Math.min(gapMid, toMicro(word.end) + HANDLE_US, toMicro(next.start));
  const lower = Math.floor(midSum(word) / 2) + 1;
  const upper = Math.floor(midSum(next) / 2);
  return Math.min(Math.max(candidate, lower), upper) / MICROSECONDS;
}

/** The boundary before the sorted word at `index`, clamped to the source start. */
function boundaryBeforeSorted(
  sorted: readonly SourceWord[],
  index: number,
  durationSeconds: number,
): number {
  if (index <= 0) {
    const first = sorted[0]!;
    return roundSeconds(
      Math.max(0, toMicro(first.start) / MICROSECONDS - BOUNDARY_HANDLE_SECONDS),
    );
  }
  return boundaryAfterSorted(sorted, index - 1, durationSeconds);
}

/**
 * The boundary after `words[index]` (spec "Boundary rule" and "Word
 * boundaries for overlapping words"), with `index` clamped into range. The
 * caller passes the words sorted by start. Returns 0 for an empty transcript.
 */
export function boundaryAfter(
  words: readonly SourceWord[],
  index: number,
  durationSeconds: number,
): number {
  const sorted = sortedWords(words);
  if (sorted.length === 0) return 0;
  return boundaryAfterSorted(sorted, index, durationSeconds);
}

/**
 * The boundary before `words[index]`: the boundary after the previous word,
 * or one handle before the first word, never before the source start. The
 * caller passes the words sorted by start. Returns 0 for an empty transcript.
 */
export function boundaryBefore(
  words: readonly SourceWord[],
  index: number,
  durationSeconds: number,
): number {
  const sorted = sortedWords(words);
  if (sorted.length === 0) return 0;
  return boundaryBeforeSorted(sorted, index, durationSeconds);
}

/** One item range, clamped to whole microseconds. */
type ItemRange = { itemId: string; from: number; to: number };

/** Clamps `[from, to]` to the item bounds, or null when nothing remains. */
function clampToItem(
  item: { id: string; inSeconds: number; outSeconds: number },
  from: number,
  to: number,
): ItemRange | null {
  const fromSeconds = roundSeconds(Math.max(item.inSeconds, from));
  const toSeconds = roundSeconds(Math.min(item.outSeconds, to));
  return fromSeconds < toSeconds ? { itemId: item.id, from: fromSeconds, to: toSeconds } : null;
}

/** Merges the touching ranges of one item, in range order. */
function mergeItemRanges(ranges: ItemRange[]): ItemRange[] {
  const merged: ItemRange[] = [];
  for (const range of [...ranges].sort((a, b) => a.from - b.from)) {
    const last = merged[merged.length - 1];
    if (last && toMicro(range.from) <= toMicro(last.to)) {
      last.to = Math.max(last.to, range.to);
    } else {
      merged.push({ ...range });
    }
  }
  return merged;
}

/**
 * Resolves selected kept keys of the view into cut targets (spec
 * "Selection"). Each selected key becomes one target: the source range from
 * the boundary before its word to the boundary after it, clamped to each clip
 * that holds its occurrence; only empty results are dropped. A selected
 * generated word becomes an asset-local range of its generated item, so Hear
 * and Cut can select it. Refuses with a clear message when no target remains.
 * Targets come in sequence order. A cut and a restore of the same words use
 * the same source range.
 */
export function resolveCut(
  state: SequenceState,
  projection: readonly ProjectedWord[],
  words: readonly SourceWord[],
  keys: readonly string[],
): Target[] | Refusal {
  if (!isNormalized(words)) return refusal(NOT_NORMALISED);
  if (keys.length === 0) return refusal("Select at least one kept word.");
  const sorted = sortedWords(words);
  const indexOfWord = sourceIndexById(sorted);
  const byKey = new Map(projection.map((entry) => [entry.key, entry]));
  const seen = new Set<string>();
  const ranges: ItemRange[] = [];

  for (const key of keys) {
    if (seen.has(key)) continue;
    seen.add(key);
    const entry = byKey.get(key);
    if (!entry) return refusal("That selection is not in the view.");
    if (entry.state !== "kept" || entry.itemId === null) {
      return refusal("Restore removed words instead of cutting them.");
    }
    const item = state.items.find((candidate) => candidate.id === entry.itemId);
    if (!item) {
      return refusal("That clip is not in the sequence.");
    }
    if (item.kind === "generated") {
      const clamped = clampToItem(
        item,
        Math.max(item.inSeconds, entry.start),
        Math.min(item.outSeconds, entry.end),
      );
      if (clamped && clamped.from < clamped.to) ranges.push(clamped);
      continue;
    }
    if (item.kind !== "clip") {
      return refusal("That clip is not in the sequence.");
    }
    const sourceIndex = indexOfWord.get(entry.wordId);
    if (sourceIndex === undefined) return refusal("That selection is not in the transcript.");
    const clamped = clampToItem(
      item,
      boundaryBeforeSorted(sorted, sourceIndex, state.sourceDurationSeconds),
      boundaryAfterSorted(sorted, sourceIndex, state.sourceDurationSeconds),
    );
    if (clamped) ranges.push(clamped);
  }

  const targets: Target[] = [];
  for (const item of state.items) {
    if (item.kind !== "clip" && item.kind !== "generated") continue;
    for (const range of mergeItemRanges(ranges.filter((candidate) => candidate.itemId === item.id))) {
      targets.push({ itemId: range.itemId, inSeconds: range.from, outSeconds: range.to });
    }
  }

  if (targets.length === 0) return refusal("The selection gives an empty range.");
  return targets;
}

type Occurrence = { itemId: string; viewIndex: number; sourceIndex: number };

/**
 * A generated clip moves only as a whole: when every selected key is a kept
 * word of one generated item, resolve to that whole item. A mixed selection
 * falls through to the normal path, which refuses it.
 */
function wholeGeneratedTarget(
  state: SequenceState,
  projection: readonly ProjectedWord[],
  keys: readonly string[],
): Target[] | Refusal | null {
  const byKey = new Map(projection.map((entry) => [entry.key, entry]));
  let itemId: string | null = null;
  for (const key of keys) {
    const entry = byKey.get(key);
    if (!entry || entry.state !== "kept" || entry.itemId === null) return null;
    const item = state.items.find((candidate) => candidate.id === entry.itemId);
    if (!item || item.kind !== "generated") return null;
    if (itemId === null) itemId = item.id;
    else if (itemId !== item.id) return refusal("Move a generated clip as a whole.");
  }
  if (itemId === null) return null;
  return [{ itemId }];
}

/**
 * Resolves selected kept keys of the view into move targets (spec
 * "Selection"). A move needs one contiguous span: the selection may leave no
 * kept word unselected between its first and last occurrence in view order.
 * The targets cover the whole span in sequence order so `apply` accepts
 * them: the first clip runs from the boundary before its selected words to
 * its clip end, the last clip runs from its clip start to the boundary after
 * its selected words, every clip between them moves whole as its full range,
 * and every gap or removed range between them moves as `{itemId}`. Refuses
 * an empty selection, an unknown or removed key, a hole, and a clip that is
 * not in the sequence.
 */
export function resolveMove(
  state: SequenceState,
  projection: readonly ProjectedWord[],
  words: readonly SourceWord[],
  keys: readonly string[],
): Target[] | Refusal {
  if (!isNormalized(words)) return refusal(NOT_NORMALISED);
  if (keys.length === 0) return refusal("Select at least one kept word.");
  const wholeGenerated = wholeGeneratedTarget(state, projection, keys);
  if (wholeGenerated !== null) return wholeGenerated;
  const sorted = sortedWords(words);
  const indexOfWord = sourceIndexById(sorted);
  const byKey = new Map(projection.map((entry) => [entry.key, entry]));
  const viewIndexByKey = new Map(projection.map((entry, index) => [entry.key, index]));
  const seen = new Set<string>();
  const byItem = new Map<string, Occurrence[]>();
  const inOccurrence = new Set<number>();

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
    const viewIndex = viewIndexByKey.get(key);
    if (viewIndex === undefined) return refusal("That selection is not in the view.");
    const sourceIndex = indexOfWord.get(entry.wordId);
    if (sourceIndex === undefined) return refusal("That selection is not in the transcript.");
    inOccurrence.add(viewIndex);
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
      if (projection[index]?.state === "kept" && !inOccurrence.has(index)) {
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
        Math.max(item.inSeconds, boundaryBeforeSorted(sorted, lowest, duration)),
      );
      outSeconds = roundSeconds(
        Math.min(item.outSeconds, boundaryAfterSorted(sorted, highest, duration)),
      );
    } else if (index === firstIndex) {
      if (lowest === undefined) return refusal("That clip is not in the sequence.");
      inSeconds = roundSeconds(
        Math.max(item.inSeconds, boundaryBeforeSorted(sorted, lowest, duration)),
      );
      outSeconds = item.outSeconds;
    } else if (index === lastIndex) {
      if (highest === undefined) return refusal("That clip is not in the sequence.");
      inSeconds = item.inSeconds;
      outSeconds = roundSeconds(
        Math.min(item.outSeconds, boundaryAfterSorted(sorted, highest, duration)),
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
 * "Selection"). Each selected key becomes one target: the source range from
 * the boundary before its word to the boundary after it, clamped to the
 * removed range that holds its occurrence; only empty results are dropped.
 * Refuses with a clear message when no target remains. A removed word between
 * two selected words that is not selected stays removed.
 */
export function resolveRestoreKeys(
  state: SequenceState,
  projection: readonly ProjectedWord[],
  words: readonly SourceWord[],
  keys: readonly string[],
): { targets: Target[] } | Refusal {
  if (!isNormalized(words)) return refusal(NOT_NORMALISED);
  if (keys.length === 0) return refusal("Select at least one removed word.");
  const sorted = sortedWords(words);
  const indexOfWord = sourceIndexById(sorted);
  const byKey = new Map(projection.map((entry) => [entry.key, entry]));
  const seen = new Set<string>();
  const ranges: ItemRange[] = [];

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
    const clamped = clampToItem(
      item,
      boundaryBeforeSorted(sorted, sourceIndex, state.sourceDurationSeconds),
      boundaryAfterSorted(sorted, sourceIndex, state.sourceDurationSeconds),
    );
    if (clamped) ranges.push(clamped);
  }

  const targets: Target[] = [];
  for (const item of state.items) {
    if (item.kind !== "removed") continue;
    for (const range of mergeItemRanges(ranges.filter((candidate) => candidate.itemId === item.id))) {
      targets.push({ itemId: range.itemId, inSeconds: range.from, outSeconds: range.to });
    }
  }

  if (targets.length === 0) {
    return refusal("The selection gives an empty range.");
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
  if (item === undefined) {
    return refusal(`The clip ${entry.itemId} is not in the transcript view.`);
  }
  if (item.kind === "generated") {
    const next = state.items[index + 1];
    return { ok: true, point: next === undefined ? null : { itemId: next.id } };
  }
  if (item.kind !== "clip") {
    return refusal(`The clip ${entry.itemId} is not in the sequence.`);
  }

  const end = roundSeconds(entry.end);
  if (end > item.inSeconds + EPSILON && end < item.outSeconds - EPSILON) {
    return { ok: true, point: { itemId: item.id, atSeconds: end } };
  }
  const next = state.items[index + 1];
  return { ok: true, point: next === undefined ? null : { itemId: next.id } };
}

/**
 * The point of a move to before the word of `dest`, or the end of the sequence
 * for `null`. Inside its clip it is the boundary before the word. A word at
 * the start of its clip, a removed word and a generated word give the point
 * before their item. Returns null when the word or its item is not in the view.
 */
export function moveDestination(
  snap: { state: SequenceState; projection: readonly ProjectedWord[] },
  dest: string | null,
  words: readonly SourceWord[],
): { to: Point } | null {
  if (dest === null) return { to: null };
  const entry = snap.projection.find((word) => word.key === dest);
  if (!entry || entry.itemId === null) return null;
  const item = snap.state.items.find((candidate) => candidate.id === entry.itemId);
  if (!item) return null;
  if (entry.state === "kept" && item.kind === "clip") {
    const sorted = sortedWords(words);
    const sourceIndex = sorted.findIndex((word) => word.id === entry.wordId);
    if (sourceIndex < 0) return null;
    const at = boundaryBeforeSorted(sorted, sourceIndex, snap.state.sourceDurationSeconds);
    return {
      to:
        toMicro(at) > toMicro(item.inSeconds)
          ? { itemId: item.id, atSeconds: at }
          : { itemId: item.id },
    };
  }
  return { to: { itemId: item.id } };
}

/** The input shared by the client and the server for one cleanup cut (spec F2). */
export type RecordedCutInput = {
  /** Recorded occurrences of the view, in display order, removed ones included. */
  recorded: ProjectedWord[];
  /** The full display index of each recorded occurrence, in the same order. */
  displayIndices: number[];
  /** One source word per recorded word id, sorted by source start then end. */
  words: SourceWord[];
  /** The greatest clip or removed end, ignoring generated and gap length. */
  sourceDurationSeconds: number;
};

/**
 * Builds the recorded-only input for Cleanup (spec F2). Generated occurrences
 * are dropped from the detection order and from the index map, so a proposal
 * index names the same word on both sides. Removed occurrences keep their
 * index but are refused as cut targets by `resolveCut`.
 */
export function recordedCutInput(
  items: readonly SequenceItem[],
  projection: readonly ProjectedWord[],
): RecordedCutInput {
  const recorded: ProjectedWord[] = [];
  const displayIndices: number[] = [];
  projection.forEach((entry, index) => {
    if (entry.origin === "generated") return;
    recorded.push(entry);
    displayIndices.push(index);
  });

  const firstByWordId = new Map<string, SourceWord>();
  for (const entry of recorded) {
    if (!firstByWordId.has(entry.wordId)) {
      firstByWordId.set(entry.wordId, {
        id: entry.wordId,
        text: entry.text,
        start: entry.start,
        end: entry.end,
      });
    }
  }
  const words = [...firstByWordId.values()].sort(
    (a, b) => toMicro(a.start) - toMicro(b.start) || toMicro(a.end) - toMicro(b.end),
  );

  let sourceDurationSeconds = 0;
  for (const item of items) {
    if (item.kind !== "clip" && item.kind !== "removed") continue;
    sourceDurationSeconds = Math.max(sourceDurationSeconds, item.outSeconds);
  }

  return { recorded, displayIndices, words, sourceDurationSeconds };
}
