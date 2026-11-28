import type { TranscriptDocument } from "@verbal/core";

import type { ProjectedWord, SequenceState } from "./types";

type KeptOccurrence = {
  docId: string;
  viewIndex: number;
  itemId: string;
};

/**
 * Converts a transcript view into the current `TranscriptDocument` shape.
 *
 * Every projected word becomes one document word in view order. A repeated kept
 * word gets the id `<wordId>#2`, then `#3`. Each gap attaches to the last kept
 * word before it in view order. A gap with no kept word before it is dropped,
 * and its seconds are reported in `droppedLeadingGapSeconds`.
 */
export function toTranscriptDocument(
  state: SequenceState,
  projection: readonly ProjectedWord[],
): { document: TranscriptDocument; droppedLeadingGapSeconds: number } {
  const words: TranscriptDocument["words"] = [];
  const removedWordIds: string[] = [];
  const docIds: string[] = [];
  const keptOccurrences: KeptOccurrence[] = [];
  const keptCounts = new Map<string, number>();

  projection.forEach((projected) => {
    let id = projected.wordId;

    if (projected.state === "kept") {
      const count = (keptCounts.get(projected.wordId) ?? 0) + 1;
      keptCounts.set(projected.wordId, count);
      if (count > 1) {
        id = `${projected.wordId}#${count}`;
      }
    } else {
      removedWordIds.push(id);
    }

    const viewIndex = docIds.length;
    docIds.push(id);
    words.push({ id, text: projected.text, start: projected.start, end: projected.end });

    if (projected.state === "kept" && projected.itemId !== null) {
      keptOccurrences.push({ docId: id, viewIndex, itemId: projected.itemId });
    }
  });

  const segments: TranscriptDocument["segments"] = [];
  let current: string[] = [];

  projection.forEach((projected, index) => {
    if (current.length > 0 && projected.paragraphStart) {
      segments.push({ id: `s${segments.length}`, wordIds: current });
      current = [];
    }
    const id = docIds[index];
    if (id !== undefined) {
      current.push(id);
    }
  });

  if (current.length > 0) {
    segments.push({ id: `s${segments.length}`, wordIds: current });
  }

  const clipIndexById = new Map<string, number>();
  state.items.forEach((item, index) => {
    if (item.kind === "clip") {
      clipIndexById.set(item.id, index);
    }
  });

  const silenceSeconds = new Map<string, number>();
  let droppedLeadingGapSeconds = 0;

  state.items.forEach((item, gapIndex) => {
    if (item.kind !== "gap") {
      return;
    }

    let anchor: KeptOccurrence | undefined;
    for (const occurrence of keptOccurrences) {
      const clipIndex = clipIndexById.get(occurrence.itemId);
      if (clipIndex !== undefined && clipIndex < gapIndex) {
        if (anchor === undefined || occurrence.viewIndex > anchor.viewIndex) {
          anchor = occurrence;
        }
      }
    }

    if (anchor === undefined) {
      droppedLeadingGapSeconds += item.seconds;
      return;
    }

    const total = (silenceSeconds.get(anchor.docId) ?? 0) + item.seconds;
    silenceSeconds.set(anchor.docId, total);
  });

  const silences: NonNullable<TranscriptDocument["silences"]> = Array.from(
    silenceSeconds,
    ([afterWordId, seconds]) => ({ afterWordId, seconds }),
  );

  return {
    document: {
      schemaVersion: 1,
      words,
      segments,
      removedWordIds,
      silences,
    },
    droppedLeadingGapSeconds,
  };
}
