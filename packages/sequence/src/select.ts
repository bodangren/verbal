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

/** A selection that the selection resolvers refuse, with code and message. */
function refusal(message: string): Refusal {
  return { ok: false, code: "invalid-operation", message };
}

/** A copy of `words` sorted by start (stable). */
function sortedWords(words: readonly SourceWord[]): SourceWord[] {
  return [...words].sort((a, b) => a.start - b.start);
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
 * The boundary after `words[index]` (spec "Boundary rule").
 *
 * The boundary is the midpoint of the gap to the next source word. It never
 * lies more than `BOUNDARY_HANDLE_SECONDS` after the word end, and never
 * after the next word start. On equal distance the earlier position wins.
 * The last word ends at the source duration or one handle past its end.
 * The caller passes the words sorted by start.
 */
export function boundaryAfter(
  words: readonly SourceWord[],
  index: number,
  durationSeconds: number,
): number {
  const sorted = sortedWords(words);
  const first = sorted[0];
  if (!first) return 0;
  const position = Math.min(Math.max(index, 0), sorted.length - 1);
  const word = sorted[position] ?? first;
  const next = sorted[position + 1];
  if (!next) return roundSeconds(Math.min(durationSeconds, word.end + BOUNDARY_HANDLE_SECONDS));
  const midpoint = (word.end + next.start) / 2;
  return roundSeconds(Math.min(midpoint, word.end + BOUNDARY_HANDLE_SECONDS, next.start));
}

/**
 * The boundary before `words[index]`: the boundary after the previous source
 * word, or one handle before the first word, never before the source start.
 * The caller passes the words sorted by start.
 */
export function boundaryBefore(
  words: readonly SourceWord[],
  index: number,
  durationSeconds: number,
): number {
  const sorted = sortedWords(words);
  const first = sorted[0];
  if (!first) return 0;
  if (index <= 0) return roundSeconds(Math.max(0, first.start - BOUNDARY_HANDLE_SECONDS));
  return boundaryAfter(sorted, index - 1, durationSeconds);
}

/**
 * Resolves selected kept keys of the view into cut targets (spec
 * "Selection"). Each range runs from the boundary before the first selected
 * word of a clip to the boundary after its last, on source-time neighbours,
 * clamped to the clip. Targets come in sequence order. A cut and a restore
 * of the same words use the same source range.
 */
export function resolveCut(
  state: SequenceState,
  projection: readonly ProjectedWord[],
  words: readonly SourceWord[],
  keys: readonly string[],
): Target[] | Refusal {
  if (keys.length === 0) return refusal("Select at least one kept word.");
  const sorted = sortedWords(words);
  const indexOfWord = sourceIndexById(sorted);
  const byKey = new Map(projection.map((entry) => [entry.key, entry]));
  const indicesByItem = new Map<string, number[]>();
  const seen = new Set<string>();

  for (const key of keys) {
    if (seen.has(key)) continue;
    seen.add(key);
    const entry = byKey.get(key);
    if (!entry) return refusal("That selection is not in the view.");
    if (entry.state !== "kept" || entry.itemId === null) {
      return refusal("Restore removed words instead of cutting them.");
    }
    const sourceIndex = indexOfWord.get(entry.wordId);
    if (sourceIndex === undefined) return refusal("That selection is not in the transcript.");
    const bucket = indicesByItem.get(entry.itemId);
    if (bucket) bucket.push(sourceIndex);
    else indicesByItem.set(entry.itemId, [sourceIndex]);
  }

  const targets: Target[] = [];
  const coveredItems = new Set<string>();
  for (const item of state.items) {
    if (item.kind !== "clip") continue;
    const indices = indicesByItem.get(item.id);
    if (!indices) continue;
    coveredItems.add(item.id);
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

  if (coveredItems.size !== indicesByItem.size) {
    return refusal("That clip is not in the sequence.");
  }
  return targets;
}

/**
 * Resolves the same selected kept keys as {@link resolveCut}. The caller
 * adds the `to` point to make a move operation.
 */
export function resolveMove(
  state: SequenceState,
  projection: readonly ProjectedWord[],
  words: readonly SourceWord[],
  keys: readonly string[],
): Target[] | Refusal {
  return resolveCut(state, projection, words, keys);
}

/**
 * The source range of a restore of `wordIds` (spec "Selection"): from the
 * boundary before the first selected word to the boundary after the last, in
 * source order, with the same rule a cut uses.
 */
export function resolveRestore(
  words: readonly SourceWord[],
  wordIds: readonly string[],
  durationSeconds: number,
): { inSeconds: number; outSeconds: number } | Refusal {
  if (wordIds.length === 0) return refusal("Select at least one word.");
  const sorted = sortedWords(words);
  const indexOfWord = sourceIndexById(sorted);
  const indices: number[] = [];
  for (const wordId of wordIds) {
    const index = indexOfWord.get(wordId);
    if (index === undefined) return refusal("That word is not in the transcript.");
    indices.push(index);
  }
  indices.sort((a, b) => a - b);
  const first = indices[0];
  const last = indices[indices.length - 1];
  if (first === undefined || last === undefined) return refusal("Select at least one word.");
  const inSeconds = boundaryBefore(sorted, first, durationSeconds);
  const outSeconds = boundaryAfter(sorted, last, durationSeconds);
  if (inSeconds >= outSeconds) return refusal("The selection gives an empty range.");
  return { inSeconds, outSeconds };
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
