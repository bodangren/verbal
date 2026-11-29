import { describe, expect, it } from "vitest";
import { alignTake, type TakeWord } from "./align";
import { buildAttempts, type MarkedInterval } from "./attempts";
import { splitBeats } from "./beats";
import { attemptIntervals, mapMarkerTimes, type TakeMarker, validateMarkers } from "./markers";
import fixture from "./fixtures/thai-s1.json";

function word(text: string, start: number, end: number): TakeWord {
  return { text, start, end };
}

function texts(words: readonly TakeWord[]): string[] {
  return words.map((item) => item.text);
}

const beats = splitBeats("Hello there. Goodbye now.");

describe("buildAttempts with markers", () => {
  const intervals: MarkedInterval[] = [
    { beatId: "b0", attempt: 1, start: 0, end: 4 },
    { beatId: "b0", attempt: 2, start: 4, end: 8 },
    { beatId: "b1", attempt: 1, start: 8, end: 10 },
  ];

  it("gives each word to the interval that holds its midpoint", () => {
    const words = [
      word("Hello", 0.5, 1.0),
      word("there", 1.1, 1.6),
      word("now", 3.6, 4.4),
      word("Hello", 4.2, 4.7),
      word("there", 4.8, 5.3),
      word("Goodbye", 8.5, 9.0),
    ];
    const attempts = buildAttempts({ beats, words, sourceSeconds: 10, intervals });

    expect(attempts.map((attempt) => texts(attempt.words))).toEqual([
      ["Hello", "there"],
      ["now", "Hello", "there"],
      ["Goodbye"],
    ]);
  });

  it("gives a word whose midpoint is on a boundary to the later interval", () => {
    const attempts = buildAttempts({
      beats,
      words: [word("edge", 3.6, 4.4)],
      sourceSeconds: 10,
      intervals,
    });

    expect(attempts[0]!.words).toEqual([]);
    expect(texts(attempts[1]!.words)).toEqual(["edge"]);
  });

  it("marks an interval without words unusable", () => {
    const attempts = buildAttempts({
      beats,
      words: [word("Goodbye", 8.5, 9.0)],
      sourceSeconds: 10,
      intervals,
    });

    expect(attempts.map((attempt) => attempt.usable)).toEqual([false, false, true]);
    expect(attempts[0]!.alignment.status).toBe("skipped");
  });

  it("aligns each attempt with its own beat", () => {
    const words = [word("Hello", 0.5, 1.0), word("there", 1.1, 1.6), word("Goodbye", 8.5, 9.0)];
    const attempts = buildAttempts({ beats, words, sourceSeconds: 10, intervals });
    const expected = alignTake([beats[0]!], attempts[0]!.words).beats[0]!;

    expect(attempts[0]!.alignment.status).toBe("good");
    expect(attempts[0]!.alignment.status).toBe(expected.status);
    expect(attempts[0]!.alignment.coverage).toBe(expected.coverage);
  });

  it("makes no interval after a Next on the final beat", () => {
    const markers: TakeMarker[] = [
      { kind: "start", beatId: "b0", attempt: 1, recordedSeconds: 0 },
      { kind: "next", beatId: "b1", attempt: 1, recordedSeconds: 4 },
    ];
    expect(validateMarkers(markers, beats, 10)).toEqual({ ok: true });
    const check = attemptIntervals(mapMarkerTimes(markers, 10, 10), 10);
    if (!check.ok || check.unmarked) {
      throw new Error("expected marked intervals");
    }
    const attempts = buildAttempts({
      beats,
      words: [],
      sourceSeconds: 10,
      intervals: check.intervals.map((interval, index) => ({
        ...interval,
        beatId: markers[index]!.beatId,
        attempt: markers[index]!.attempt,
      })),
    });

    expect(attempts.map((attempt) => [attempt.beatId, attempt.start, attempt.end])).toEqual([
      ["b0", 0, 4],
      ["b1", 4, 10],
    ]);
  });

  it("keeps an attempt that crosses a transcription window boundary as one attempt", () => {
    const script = splitBeats("Hello there.");
    const markers: TakeMarker[] = [
      { kind: "start", beatId: "b0", attempt: 1, recordedSeconds: 0 },
      { kind: "retry", beatId: "b0", attempt: 2, recordedSeconds: 58 },
      { kind: "retry", beatId: "b0", attempt: 3, recordedSeconds: 62 },
    ];
    expect(validateMarkers(markers, script, 70)).toEqual({ ok: true });
    const check = attemptIntervals(mapMarkerTimes(markers, 70, 70), 70);
    if (!check.ok || check.unmarked) {
      throw new Error("expected marked intervals");
    }
    const crossing: MarkedInterval[] = check.intervals.map((interval, index) => ({
      ...interval,
      beatId: markers[index]!.beatId,
      attempt: markers[index]!.attempt,
    }));

    // Window one covers [0, 60) and window two covers [60, 120). Their words are merged.
    const words = [
      word("Hello", 0.5, 1.0),
      word("Hello", 58.5, 59.0),
      word("there", 59.4, 60.6),
      word("Hello", 62.5, 63.0),
      word("there", 63.2, 63.8),
    ];
    const attempts = buildAttempts({ beats: script, words, sourceSeconds: 70, intervals: crossing });

    expect(attempts.map((attempt) => attempt.attempt)).toEqual([1, 2, 3]);
    expect(texts(attempts[0]!.words)).toEqual(["Hello"]);
    expect(texts(attempts[1]!.words)).toEqual(["Hello", "there"]);
    expect(texts(attempts[2]!.words)).toEqual(["Hello", "there"]);
  });
});

describe("buildAttempts without markers", () => {
  it("makes one disjoint attempt per beat from the aligned words", () => {
    const script = splitBeats("Hello there. Goodbye now. Final words.");
    const words = [
      word("Hello", 0, 0.5),
      word("there", 0.6, 1.0),
      word("Goodbye", 1.5, 2.0),
      word("now", 2.1, 2.5),
    ];
    const attempts = buildAttempts({ beats: script, words, sourceSeconds: 5, unmarked: true });

    expect(attempts.map((attempt) => texts(attempt.words))).toEqual([
      ["Hello", "there"],
      ["Goodbye", "now"],
      [],
    ]);
    expect(attempts.map((attempt) => attempt.usable)).toEqual([true, true, false]);
  });

  it("keeps each word in its own beat when a neighbour shares its start and end times", () => {
    const script = splitBeats("Hello there. Goodbye now.");
    // "there" and "Goodbye" share a start time; "there" ends where "Goodbye" ends.
    const words = [
      word("Hello", 0, 0.5),
      word("there", 0.5, 1.0),
      word("Goodbye", 0.5, 1.0),
      word("now", 1.0, 1.5),
    ];
    const attempts = buildAttempts({ beats: script, words, sourceSeconds: 2, unmarked: true });

    expect(attempts.map((attempt) => texts(attempt.words))).toEqual([
      ["Hello", "there"],
      ["Goodbye", "now"],
    ]);
  });

  it("splits a Thai transcript into one attempt per aligned beat", () => {
    const script = splitBeats(fixture.script, "th");
    const words = fixture.takes.a as TakeWord[];
    const sourceSeconds = Math.max(...words.map((item) => item.end)) + 1;
    const attempts = buildAttempts({
      beats: script,
      words,
      sourceSeconds,
      language: "th",
      unmarked: true,
    });
    const baseline = fixture.baseline.a.filter((status) => status !== "skipped").length;
    const seen = new Set<TakeWord>();

    expect(attempts).toHaveLength(script.length);
    expect(attempts.filter((attempt) => attempt.usable)).toHaveLength(baseline);
    for (const attempt of attempts) {
      for (const item of attempt.words) {
        expect(seen.has(item)).toBe(false);
        seen.add(item);
      }
    }
  });
});
