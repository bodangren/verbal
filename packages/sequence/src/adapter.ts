import type { TranscriptDocument } from "@verbal/core";

import type { ProjectedWord, SequenceState } from "./types";

const MICROSECONDS = 1_000_000;

/** Seconds as whole microseconds. */
function toMicro(seconds: number): number {
  return Math.round(seconds * MICROSECONDS);
}

type KeptOccurrence = {
  docId: string;
  viewIndex: number;
  itemId: string;
};

/**
 * Converts a transcript view into the current `TranscriptDocument` shape.
 *
 * Every projected word becomes one document word in view order. A repeated kept
 * word gets the id `<wordId>#<n>` with the smallest free `n` from 2. Generated
 * ids never collide with a real word id. Each gap attaches to the last kept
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
  const occurrenceCounts = new Map<string, number>();
  const usedIds = new Set(projection.map((projected) => projected.wordId));

  projection.forEach((projected) => {
    let id = projected.wordId;

    const count = (occurrenceCounts.get(projected.wordId) ?? 0) + 1;
    occurrenceCounts.set(projected.wordId, count);
    if (count > 1) {
      let suffix = 2;
      while (usedIds.has(`${projected.wordId}#${suffix}`)) {
        suffix += 1;
      }
      id = `${projected.wordId}#${suffix}`;
      usedIds.add(id);
    }
    if (projected.state === "removed") removedWordIds.push(id);

    const viewIndex = docIds.length;
    docIds.push(id);
    words.push({
      id,
      text: projected.text,
      start: projected.start,
      end: projected.end,
      ...(projected.origin === "generated" ? { origin: "generated" as const } : {}),
    });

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

  const keptIndexById = new Map<string, number>();
  state.items.forEach((item, index) => {
    if (item.kind === "clip" || item.kind === "generated") {
      keptIndexById.set(item.id, index);
    }
  });

  // Sums run in whole microseconds, so 0.1 + 0.2 stays 0.3 (S2-28).
  const silenceMicro = new Map<string, number>();
  let droppedLeadingGapMicro = 0;

  state.items.forEach((item, gapIndex) => {
    if (item.kind !== "gap") {
      return;
    }

    let anchor: KeptOccurrence | undefined;
    for (const occurrence of keptOccurrences) {
      const keptIndex = keptIndexById.get(occurrence.itemId);
      if (keptIndex !== undefined && keptIndex < gapIndex) {
        if (anchor === undefined || occurrence.viewIndex > anchor.viewIndex) {
          anchor = occurrence;
        }
      }
    }

    if (anchor === undefined) {
      droppedLeadingGapMicro += toMicro(item.seconds);
      return;
    }

    const total = (silenceMicro.get(anchor.docId) ?? 0) + toMicro(item.seconds);
    silenceMicro.set(anchor.docId, total);
  });

  const silences: NonNullable<TranscriptDocument["silences"]> = Array.from(
    silenceMicro,
    ([afterWordId, micro]) => ({ afterWordId, seconds: micro / MICROSECONDS }),
  );

  return {
    document: {
      schemaVersion: 1,
      words,
      segments,
      removedWordIds,
      silences,
    },
    droppedLeadingGapSeconds: droppedLeadingGapMicro / MICROSECONDS,
  };
}
