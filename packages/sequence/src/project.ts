import { roundSeconds } from "./time";
import type { ProjectedWord, SequenceState, SourceWord } from "./types";

/**
 * Projects the transcript view of a sequence state (spec D7).
 *
 * Kept words follow the clip order, each clip in source time. A word whose
 * midpoint lies in `[in, out)` of a clip is a kept occurrence with the key
 * `<wordId>@<clipId>`. A word that no clip keeps becomes one removed word
 * with the key `<wordId>@removed`, placed directly after the kept word that
 * precedes it in source time, or at the start of the view. The first word of
 * the view and the first kept word at or after each paragraph break start a
 * paragraph. The input array is not changed.
 */
export function project(
  state: SequenceState,
  words: readonly SourceWord[],
): ProjectedWord[] {
  const sorted = [...words].sort((a, b) => a.start - b.start);
  const keptIds = new Set<string>();
  const lastOccurrence = new Map<string, number>();
  const view: ProjectedWord[] = [];

  for (const item of state.items) {
    if (item.kind !== "clip") continue;
    for (const word of sorted) {
      const midpoint = (word.start + word.end) / 2;
      if (midpoint < item.inSeconds || midpoint >= item.outSeconds) continue;
      view.push({
        key: `${word.id}@${item.id}`,
        wordId: word.id,
        text: word.text,
        start: roundSeconds(word.start),
        end: roundSeconds(word.end),
        state: "kept",
        itemId: item.id,
        paragraphStart: false,
      });
      keptIds.add(word.id);
      lastOccurrence.set(word.id, view.length - 1);
    }
  }

  const keptInSource = collectKeptInSourceOrder(sorted, keptIds);
  const removedAtAnchor = new Map<number, SourceWord[]>();
  for (const word of sorted) {
    if (keptIds.has(word.id)) continue;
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

  markParagraphs(result, state.paragraphBreaks);
  return result;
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

/** One removed word in the view. */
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
  };
}

/** Marks the first word of the view and the first kept word after each break. */
function markParagraphs(view: ProjectedWord[], paragraphBreaks: readonly number[]): void {
  const first = view[0];
  if (first) first.paragraphStart = true;
  for (const breakTime of paragraphBreaks) {
    for (const entry of view) {
      if (entry.state !== "kept") continue;
      if (entry.start >= breakTime) {
        entry.paragraphStart = true;
        break;
      }
    }
  }
}
