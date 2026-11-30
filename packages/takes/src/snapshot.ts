import { splitBeats, type Beat } from "./beats";

/** The canonical script snapshot a take stores and the editor mirrors. */
export type ScriptSnapshot = {
  beats: Beat[];
  /** `JSON.stringify` of `splitBeats` with only `beatId` and `text`. */
  snapshotJson: string;
};

/**
 * Serializes a script exactly as a take snapshot.
 *
 * Language is not passed: `splitBeats` runs without one, and `wordCount` is not
 * stored. The editor and `take-api` therefore produce the same bytes.
 */
export function scriptSnapshot(text: string): ScriptSnapshot {
  const beats = splitBeats(text);
  const snapshotJson = JSON.stringify(beats.map((beat) => ({ beatId: beat.id, text: beat.text })));
  return { beats, snapshotJson };
}
