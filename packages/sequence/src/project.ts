import { roundSeconds } from "./time";
import type { ProjectedWord, SequenceState, SourceWord } from "./types";

/** Seconds as whole microseconds. */
function micro(seconds: number): number {
  return Math.round(seconds * 1_000_000);
}

/** The first index of a sorted list whose entry passes `reached`, or its length. */
function firstIndex<T>(list: readonly T[], reached: (entry: T) => boolean): number {
  let low = 0;
  let high = list.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (reached(list[middle]!)) high = middle;
    else low = middle + 1;
  }
  return low;
}

/**
 * Projects the transcript view of a sequence state (spec D7, D9).
 *
 * Kept words follow the clip order, each clip in source time. A word whose
 * midpoint lies in `[in, out)` of a clip is a kept occurrence with the key
 * `<wordId>@<clipId>`. A word whose midpoint lies inside a removed range
 * shows struck through at that removed range's position in the view, with the
 * key `<wordId>@<removedId>`, in source order within the range. A generated
 * item appends its words at its position: only a word whose midpoint lies in
 * `[inSeconds, outSeconds)` appears, with the key `<wordId>@<itemId>` and
 * `origin: "generated"`; asset-local times are kept. A word in two
 * occurrences shows twice. The first word of the view and, for each paragraph
 * break, the first view occurrence of the kept word with the smallest start
 * at or after the break start a paragraph. The input array is not changed.
 */
export function project(
  state: SequenceState,
  words: readonly SourceWord[],
): ProjectedWord[] {
  const sorted = [...words].sort((a, b) => a.start - b.start);
  const keptIds = new Set<string>();
  const lastOccurrence = new Map<string, number>();
  const view: ProjectedWord[] = [];
  // The words by their doubled midpoint, so that each item reads only its own
  // words. `order` is the place of the word in `sorted`.
  const byMidpoint = sorted
    .map((word, order) => ({ order, midpoint: micro(word.start) + micro(word.end) }))
    .sort((a, b) => a.midpoint - b.midpoint);

  for (const item of state.items) {
    if (item.kind === "generated") {
      appendGenerated(view, item);
      continue;
    }
    if (item.kind !== "clip" && item.kind !== "removed") continue;
    // Membership in whole microseconds, doubled so a half-microsecond midpoint
    // stays exact: a word belongs to [in, out) when 2·in <= start + end < 2·out.
    const inDoubled = 2 * micro(item.inSeconds);
    const outDoubled = 2 * micro(item.outSeconds);
    const orders: number[] = [];
    for (
      let index = firstIndex(byMidpoint, (entry) => entry.midpoint >= inDoubled);
      index < byMidpoint.length && byMidpoint[index]!.midpoint < outDoubled;
      index += 1
    ) {
      orders.push(byMidpoint[index]!.order);
    }
    for (const order of orders.sort((a, b) => a - b)) {
      const word = sorted[order]!;
      view.push({
        key: `${word.id}@${item.id}`,
        wordId: word.id,
        text: word.text,
        start: roundSeconds(word.start),
        end: roundSeconds(word.end),
        state: item.kind === "clip" ? "kept" : "removed",
        itemId: item.id,
        paragraphStart: false,
        origin: "source",
      });
      if (item.kind === "clip") {
        keptIds.add(word.id);
        lastOccurrence.set(word.id, view.length - 1);
      }
    }
  }

  const keptInSource = collectKeptInSourceOrder(sorted, keptIds);
  const viewedIds = new Set(view.map((entry) => entry.wordId));
  const removedAtAnchor = new Map<number, SourceWord[]>();
  for (const word of sorted) {
    if (keptIds.has(word.id)) continue;
    if (viewedIds.has(word.id)) continue;
    const predecessor = latestBefore(keptInSource, word.start);
    const anchor = predecessor ? lastOccurrence.get(predecessor.id) ?? -1 : -1;
    const bucket = removedAtAnchor.get(anchor);
    if (bucket) bucket.push(word);
    else removedAtAnchor.set(anchor, [word]);
  }

  const result: ProjectedWord[] = [];
  for (const word of removedAtAnchor.get(-1) ?? []) {
    result.push(removedEntry(word));
  }
  for (let index = 0; index < view.length; index += 1) {
    const entry = view[index];
    if (!entry) continue;
    result.push(entry);
    for (const word of removedAtAnchor.get(index) ?? []) {
      result.push(removedEntry(word));
    }
  }

  markParagraphs(result, state.paragraphBreaks, keptInSource);
  return result;
}

/** Appends the generated words of one item, in asset order, at its position. */
function appendGenerated(view: ProjectedWord[], item: { id: string; inSeconds: number; outSeconds: number; words: SourceWord[] }): void {
  const inDoubled = 2 * micro(item.inSeconds);
  const outDoubled = 2 * micro(item.outSeconds);
  const ordered = [...item.words].sort((a, b) => a.start - b.start || a.end - b.end);
  for (const word of ordered) {
    const midpointDoubled = micro(word.start) + micro(word.end);
    if (midpointDoubled < inDoubled || midpointDoubled >= outDoubled) continue;
    view.push({
      key: `${word.id}@${item.id}`,
      wordId: word.id,
      text: word.text,
      start: roundSeconds(word.start),
      end: roundSeconds(word.end),
      state: "kept",
      itemId: item.id,
      paragraphStart: false,
      origin: "generated",
    });
  }
}

/** The kept words of `sorted`, each id once, in source order. */
function collectKeptInSourceOrder(
  sorted: readonly SourceWord[],
  keptIds: ReadonlySet<string>,
): SourceWord[] {
  const seen = new Set<string>();
  const kept: SourceWord[] = [];
  for (const word of sorted) {
    if (!keptIds.has(word.id) || seen.has(word.id)) continue;
    seen.add(word.id);
    kept.push(word);
  }
  return kept;
}

/** The latest kept word that starts before `startTime`, or null. */
function latestBefore(kept: readonly SourceWord[], startTime: number): SourceWord | null {
  let low = 0;
  let high = kept.length - 1;
  let found: SourceWord | null = null;
  while (low <= high) {
    const middle = (low + high) >> 1;
    const candidate = kept[middle];
    if (!candidate) break;
    if (candidate.start < startTime) {
      found = candidate;
      low = middle + 1;
    } else {
      high = middle - 1;
    }
  }
  return found;
}

/** One removed word of a state that covers none of its ranges. */
function removedEntry(word: SourceWord): ProjectedWord {
  return {
    key: `${word.id}@removed`,
    wordId: word.id,
    text: word.text,
    start: roundSeconds(word.start),
    end: roundSeconds(word.end),
    state: "removed",
    itemId: null,
    paragraphStart: false,
    origin: "source",
  };
}

/** True for a source word occurrence: legacy entries without an origin count as source. */
function isSource(entry: ProjectedWord): boolean {
  return entry.origin === undefined || entry.origin === "source";
}

/**
 * Marks the first word of the view. For each break it marks the first view
 * occurrence of the kept word with the smallest start at or after the break,
 * taken in source order, so a move does not move the mark to another word.
 * Generated words are never paragraph starts: the mark stays on the source
 * word before the item, or on the first source word of the view.
 */
function markParagraphs(
  view: ProjectedWord[],
  paragraphBreaks: readonly number[],
  keptInSource: readonly SourceWord[],
): void {
  const first = view.find(isSource);
  if (first) first.paragraphStart = true;
  if (paragraphBreaks.length === 0) return;
  const firstKept = new Map<string, ProjectedWord>();
  for (const entry of view) {
    if (entry.state === "kept" && !firstKept.has(entry.wordId)) firstKept.set(entry.wordId, entry);
  }
  for (const breakTime of paragraphBreaks) {
    const word = keptInSource[firstIndex(keptInSource, (candidate) => candidate.start >= breakTime)];
    if (!word) continue;
    const occurrence = firstKept.get(word.id);
    if (occurrence) occurrence.paragraphStart = true;
  }
}
