import type { ProjectedWord } from "@verbal/sequence";
import { formatTimecode } from "../lib/timecode";

/** One second holds this many integer microseconds. */
const MICROSECONDS = 1_000_000;

/** An inclusive range of word indices. */
export type SelectionRange = {
  fromIndex: number;
  toIndex: number;
};

export type SelectionCardProps = {
  /** The projected words of the acknowledged view, in display order. */
  projection: readonly ProjectedWord[];
  /** The page selection, or null when only a caret is active. */
  selection: SelectionRange | null;
  /** The effective listbox caret index. */
  caretIndex: number;
};

/** One consecutive span of selected words in one item, in integer microseconds. */
type WordGroup = {
  itemId: string | null;
  origin: ProjectedWord["origin"];
  startUs: number;
  endUs: number;
};

/** Rounds seconds to whole microseconds. */
function toMicroseconds(seconds: number): number {
  return Math.round(seconds * MICROSECONDS);
}

/** Converts whole microseconds back to seconds. */
function toSeconds(microseconds: number): number {
  return microseconds / MICROSECONDS;
}

/** True when the index addresses one word of the projection. */
function inBounds(index: number, length: number): boolean {
  return Number.isInteger(index) && index >= 0 && index < length;
}

/** The clock label for the origin of a word. */
function originLabel(origin: ProjectedWord["origin"]): string {
  return origin === "generated" ? "Clip time" : "Source time";
}

/** Groups consecutive selected words by item id. Each null id starts its own group. */
function groupsOf(words: readonly ProjectedWord[]): WordGroup[] {
  const groups: WordGroup[] = [];
  for (const word of words) {
    const startUs = toMicroseconds(word.start);
    const endUs = toMicroseconds(word.end);
    const last = groups[groups.length - 1];
    if (word.itemId !== null && last !== undefined && last.itemId === word.itemId) {
      last.startUs = Math.min(last.startUs, startUs);
      last.endUs = Math.max(last.endUs, endUs);
      continue;
    }
    groups.push({ itemId: word.itemId, origin: word.origin, startUs, endUs });
  }
  return groups;
}

/**
 * The Selection card: shows the selected words or the caret word with
 * source or clip timecodes. Returns null for an empty projection.
 */
export function SelectionCard({ projection, selection, caretIndex }: SelectionCardProps) {
  if (projection.length === 0) {
    return null;
  }
  const range =
    selection !== null &&
    inBounds(selection.fromIndex, projection.length) &&
    inBounds(selection.toIndex, projection.length) &&
    selection.fromIndex <= selection.toIndex
      ? selection
      : null;

  if (range === null) {
    const caret = inBounds(caretIndex, projection.length) ? caretIndex : 0;
    const word = projection[caret]!;
    return (
      <section className="inspector__section selection-card" role="region" aria-label="Selection">
        <h3>Selection</h3>
        <p className="selection-card__word">{word.text}</p>
        <dl className="selection-card__rows">
          <div className="summary-row">
            <dt>{originLabel(word.origin)}</dt>
            <dd>{formatTimecode(word.start)}</dd>
          </div>
        </dl>
      </section>
    );
  }

  const selected = projection.slice(range.fromIndex, range.toIndex + 1);
  const count = selected.length;
  const groups = groupsOf(selected);
  const durationUs = groups.reduce((sum, group) => sum + (group.endUs - group.startUs), 0);
  const first = groups[0]!;
  const last = groups[groups.length - 1]!;

  return (
    <section className="inspector__section selection-card" role="region" aria-label="Selection">
      <h3>Selection</h3>
      <p className="selection-card__count">
        {count} {count === 1 ? "word" : "words"}
      </p>
      <dl className="selection-card__rows">
        {groups.length > 1 ? (
          <>
            <div className="summary-row">
              <dt>Start · {originLabel(first.origin)}</dt>
              <dd>{formatTimecode(toSeconds(first.startUs))}</dd>
            </div>
            <div className="summary-row">
              <dt>End · {originLabel(last.origin)}</dt>
              <dd>{formatTimecode(toSeconds(last.endUs))}</dd>
            </div>
          </>
        ) : (
          <>
            <div className="summary-row">
              <dt>{originLabel(first.origin)}</dt>
              <dd>{formatTimecode(toSeconds(first.startUs))}</dd>
            </div>
            <div className="summary-row">
              <dt>End</dt>
              <dd>{formatTimecode(toSeconds(first.endUs))}</dd>
            </div>
          </>
        )}
        <div className="summary-row">
          <dt>Duration</dt>
          <dd>{formatTimecode(toSeconds(durationUs))}</dd>
        </div>
      </dl>
    </section>
  );
}
