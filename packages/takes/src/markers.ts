import { SEQUENCE_MICROSECONDS } from "@verbal/sequence";

/** One marker the Studio records during a take (spec D2). */
export type TakeMarker = {
  kind: "start" | "next" | "retry";
  beatId: string;
  attempt: number;
  recordedSeconds: number;
};

/** The result of checking the markers of one recording. */
export type TakeMarkerCheck = { ok: true } | { ok: false; reason: string };

/** One marker placed on the source timeline. */
export type MappedMarker = TakeMarker & { sourceSeconds: number };

/** One half-open attempt interval on the source timeline. */
export type AttemptInterval = { start: number; end: number };

/** The result of placing the mapped markers into attempt intervals. */
export type AttemptIntervalCheck =
  | { ok: true; unmarked: boolean; intervals: AttemptInterval[] }
  | { ok: false; reason: string };

/** Rounds seconds to whole microseconds, as the sequence does. */
function toMicroseconds(value: number): number {
  return Math.round(value * SEQUENCE_MICROSECONDS);
}

function refuse(reason: string): { ok: false; reason: string } {
  return { ok: false, reason };
}

function beatIndexOf(scriptBeats: readonly { id: string }[], beatId: string): number {
  return scriptBeats.findIndex((beat) => beat.id === beatId);
}

/**
 * True when the creator pressed neither Next nor Retry (spec D5).
 *
 * A take with no markers, or with only the start marker, is unmarked. Its
 * attempts come from the alignment of the complete transcript.
 */
export function isUnmarked(markers: readonly TakeMarker[]): boolean {
  return markers.length === 0 || (markers.length === 1 && markers[0]!.kind === "start");
}

/**
 * Checks the markers of one recording against the script snapshot (spec D2).
 *
 * Times are recording times, strictly increasing and before Stop. The first
 * marker starts beat zero, attempt one, at zero. Next moves to the following
 * beat at attempt one; Retry repeats the current beat and adds one attempt.
 */
export function validateMarkers(
  markers: readonly TakeMarker[],
  scriptBeats: readonly { id: string }[],
  recordedDuration: number,
): TakeMarkerCheck {
  if (!Number.isFinite(recordedDuration) || recordedDuration <= 0) {
    return refuse("The recording duration must be greater than zero.");
  }
  if (markers.length === 0) {
    return { ok: true };
  }

  const first = markers[0]!;
  if (first.kind !== "start") {
    return refuse("The first marker must be a start.");
  }
  if (beatIndexOf(scriptBeats, first.beatId) < 0) {
    return refuse(`The marker names an unknown beat ${first.beatId}.`);
  }
  const firstBeat = scriptBeats[0];
  if (firstBeat === undefined || first.beatId !== firstBeat.id) {
    return refuse("The first marker must be on the first beat.");
  }
  if (first.attempt !== 1) {
    return refuse("The first marker must be attempt 1.");
  }
  if (first.recordedSeconds !== 0) {
    return refuse("The first marker must be at zero seconds.");
  }

  let previous = first;
  for (let index = 1; index < markers.length; index += 1) {
    const current = markers[index]!;
    if (typeof current.recordedSeconds !== "number" || !Number.isFinite(current.recordedSeconds)) {
      return refuse("Marker times must be numbers.");
    }
    if (current.recordedSeconds <= previous.recordedSeconds) {
      return refuse("Marker times must increase.");
    }
    if (current.recordedSeconds >= recordedDuration) {
      return refuse("A marker must be before the recording ends.");
    }
    if (beatIndexOf(scriptBeats, current.beatId) < 0) {
      return refuse(`The marker names an unknown beat ${current.beatId}.`);
    }
    if (current.kind === "start") {
      return refuse("Only the first marker may be a start.");
    }

    const previousBeatIndex = beatIndexOf(scriptBeats, previous.beatId);
    if (current.kind === "next") {
      const nextBeat = scriptBeats[previousBeatIndex + 1];
      if (nextBeat === undefined) {
        return refuse("A next marker needs a following beat.");
      }
      if (current.beatId !== nextBeat.id) {
        return refuse(`A next marker must move to beat ${nextBeat.id}.`);
      }
      if (current.attempt !== 1) {
        return refuse("A next marker must start attempt 1.");
      }
    } else {
      if (current.beatId !== previous.beatId) {
        return refuse("A retry marker must repeat the same beat.");
      }
      if (current.attempt !== previous.attempt + 1) {
        return refuse("A retry marker must add one attempt.");
      }
    }
    previous = current;
  }
  return { ok: true };
}

/**
 * Maps recording times onto the probed duration of the normalized source.
 *
 * The map is linear from `[0, recordedDuration]` onto `[0, probedDuration]`.
 * Results are clamped to the source. A duration that is not positive gives no
 * markers.
 */
export function mapMarkerTimes(
  markers: readonly TakeMarker[],
  recordedDuration: number,
  probedDuration: number,
): MappedMarker[] {
  if (!Number.isFinite(recordedDuration) || recordedDuration <= 0) {
    return [];
  }
  if (!Number.isFinite(probedDuration) || probedDuration <= 0) {
    return [];
  }
  const scale = probedDuration / recordedDuration;
  return markers.map((marker) => ({
    ...marker,
    sourceSeconds: Math.min(probedDuration, Math.max(0, marker.recordedSeconds * scale)),
  }));
}

/**
 * Places the mapped markers into half-open attempt intervals (spec D2).
 *
 * Each marker starts one interval. The last interval ends at the source end.
 * Every interval must sit inside the source and last at least one microsecond,
 * the precision the sequence stores. An unmarked take has no intervals; its
 * attempts come from the transcript alignment.
 */
export function attemptIntervals(
  mapped: readonly MappedMarker[],
  probedDuration: number,
): AttemptIntervalCheck {
  if (!Number.isFinite(probedDuration) || probedDuration <= 0) {
    return refuse("The source duration must be greater than zero.");
  }
  if (isUnmarked(mapped)) {
    return { ok: true, unmarked: true, intervals: [] };
  }

  const sourceUs = toMicroseconds(probedDuration);
  const intervals: AttemptInterval[] = [];
  for (let index = 0; index < mapped.length; index += 1) {
    const start = mapped[index]!.sourceSeconds;
    const next = mapped[index + 1];
    const end = next === undefined ? probedDuration : next.sourceSeconds;
    if (!Number.isFinite(start)) {
      return refuse("A mapped marker lies outside the source.");
    }
    const startUs = toMicroseconds(start);
    const endUs = toMicroseconds(end);
    if (startUs < 0 || startUs >= sourceUs) {
      return refuse("A mapped marker lies outside the source.");
    }
    if (endUs > sourceUs) {
      return refuse("A mapped marker lies past the source end.");
    }
    if (endUs - startUs < 1) {
      return refuse("A mapped attempt is shorter than one microsecond.");
    }
    intervals.push({ start, end });
  }
  return { ok: true, unmarked: false, intervals };
}
