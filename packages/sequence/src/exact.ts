// A word-level edit changes only what the caller named. A generated clip moves
// as a whole and speech providers can give overlapping word times, so the
// operation that a selection resolves to can be wider than the selection, or
// act at another boundary. This check finds that before anything is written.
import { apply } from "./apply";
import { project } from "./project";
import type { EditOperation, ProjectedWord, SequenceState, SourceWord } from "./types";

/** What the caller named, as keys of the view. */
export type NamedWords =
  | { kind: "cut" | "restore"; keys: readonly string[] }
  | { kind: "move"; keys: readonly string[]; before: string | null }
  | { kind: "gap"; after: string }
  | { kind: "paragraph"; at: string };

const keptIds = (view: readonly ProjectedWord[]): string[] =>
  view.filter((word) => word.state === "kept").map((word) => word.wordId);

const sameOrder = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && a.every((id, index) => id === b[index]);

/** The word ids of the keys. An unknown key names nothing. */
function idsOf(view: readonly ProjectedWord[], keys: readonly string[]): Set<string> {
  const named = new Set(keys);
  return new Set(view.filter((word) => named.has(word.key)).map((word) => word.wordId));
}

/** The kept words in the order that a move of the named words has to give. */
function movedOrder(
  view: readonly ProjectedWord[],
  keys: readonly string[],
  before: string | null,
): string[] {
  const moved = idsOf(view, keys);
  const rest = keptIds(view).filter((id) => !moved.has(id));
  const place = before === null ? -1 : view.findIndex((word) => word.key === before);
  const following =
    place < 0
      ? undefined
      : view.slice(place).find((word) => word.state === "kept" && !moved.has(word.wordId));
  const at = following === undefined ? rest.length : rest.indexOf(following.wordId);
  return [...rest.slice(0, at), ...keptIds(view).filter((id) => moved.has(id)), ...rest.slice(at)];
}

/**
 * True when `op` does more than the caller named, or does it elsewhere. A
 * refusal of `apply` counts as no change, so the caller sees its own answer for
 * a request that asks for nothing new. `words` are the recorded words of the
 * view and `view` is its projection.
 */
export function changesUnnamedWords(
  state: SequenceState,
  words: readonly SourceWord[],
  view: readonly ProjectedWord[],
  op: EditOperation,
  opId: string,
  named: NamedWords,
): boolean {
  const applied = apply(state, op, opId);
  const next = applied.ok ? project(applied.state, words) : view;
  const before = keptIds(view);
  const after = keptIds(next);
  switch (named.kind) {
    case "move":
      // A refused move leaves the order, which is wrong unless it was asked for.
      return !sameOrder(after, movedOrder(view, named.keys, named.before));
    case "cut":
    case "restore": {
      const wanted = idsOf(view, named.keys);
      const [from, to] = named.kind === "cut" ? [before, after] : [after, before];
      const left = new Set(to);
      return from.some((id) => !left.has(id) && !wanted.has(id));
    }
    case "gap": {
      if (!applied.ok) return false;
      const known = new Set(state.items.map((item) => item.id));
      const gap = applied.state.items.findIndex(
        (item) => item.kind === "gap" && !known.has(item.id),
      );
      const earlier = new Set(applied.state.items.slice(0, gap).map((item) => item.id));
      const played = next
        .filter((word) => word.state === "kept" && earlier.has(word.itemId ?? ""))
        .map((word) => word.wordId);
      const word = view.find((entry) => entry.key === named.after)?.wordId ?? "";
      return !sameOrder(played, before.slice(0, before.indexOf(word) + 1));
    }
    case "paragraph": {
      const starts = new Set(view.filter((word) => word.paragraphStart).map((word) => word.wordId));
      const nextStarts = new Set(
        next.filter((word) => word.paragraphStart).map((word) => word.wordId),
      );
      // A break is a time, and the caller named the start of this word. A word
      // with the same start can carry the mark in its place.
      const at = view.find((entry) => entry.key === named.at)?.start;
      const startOf = new Map(view.map((entry) => [entry.wordId, entry.start]));
      return [...starts, ...nextStarts].some(
        (id) => starts.has(id) !== nextStarts.has(id) && startOf.get(id) !== at,
      );
    }
  }
}
