import { describe, expect, it } from "vitest";
import type { TakeWord } from "./align";
import { buildAttempts, type MarkedInterval } from "./attempts";
import { splitBeats } from "./beats";
import { chooseAttempts } from "./choose";

type Take = { beatId: string; words: string[] };

/** Lays each take out in its own 10 s interval, one word every half second. */
function layOut(script: string, takes: Take[], language?: string) {
  const beats = splitBeats(script, language);
  const words: TakeWord[] = [];
  const intervals: MarkedInterval[] = [];

  takes.forEach((take, index) => {
    const base = index * 10;
    const attempt = intervals.filter((item) => item.beatId === take.beatId).length + 1;
    intervals.push({ beatId: take.beatId, attempt, start: base, end: base + 10 });
    take.words.forEach((text, position) => {
      const start = base + position * 0.5;
      words.push({ text, start, end: start + 0.4 });
    });
  });

  const attempts = buildAttempts({
    beats,
    words,
    sourceSeconds: takes.length * 10,
    intervals,
    language,
  });
  return { beats, attempts };
}

function decide(
  beats: ReturnType<typeof splitBeats>,
  words: TakeWord[],
  intervals: MarkedInterval[],
  sourceSeconds: number,
) {
  return chooseAttempts(beats, buildAttempts({ beats, words, sourceSeconds, intervals }));
}

describe("chooseAttempts", () => {
  const script = "Hello there.";

  it("keeps the last good attempt and reports two good attempts", () => {
    const { beats, attempts } = layOut(script, [
      { beatId: "b0", words: ["Hello", "there"] },
      { beatId: "b0", words: ["Hello", "there"] },
    ]);
    const [decision] = chooseAttempts(beats, attempts);

    expect(decision!.attempt?.attempt).toBe(2);
    expect(decision!.reasons).toEqual(["two-good-attempts"]);
  });

  it("gives no reasons to a beat with one clear good attempt", () => {
    const { beats, attempts } = layOut(script, [
      { beatId: "b0", words: ["Hello"] },
      { beatId: "b0", words: ["Hello", "there"] },
    ]);
    const [decision] = chooseAttempts(beats, attempts);

    expect(decision!.attempt?.attempt).toBe(2);
    expect(decision!.reasons).toEqual([]);
    expect(decision!.kept).not.toBeNull();
  });

  it("keeps the highest coverage without a good attempt", () => {
    const { beats, attempts } = layOut("Hello there friend.", [
      { beatId: "b0", words: ["Hello"] },
      { beatId: "b0", words: ["Hello", "there"] },
      { beatId: "b0", words: ["Goodbye"] },
    ]);
    const [decision] = chooseAttempts(beats, attempts);

    expect(decision!.attempt?.attempt).toBe(2);
    expect(decision!.reasons).toEqual(["no-good-attempt"]);
  });

  it("keeps the latest attempt on a coverage tie", () => {
    const { beats, attempts } = layOut("Hello there friend.", [
      { beatId: "b0", words: ["Hello"] },
      { beatId: "b0", words: ["Hello"] },
    ]);
    const [decision] = chooseAttempts(beats, attempts);

    expect(decision!.attempt?.attempt).toBe(2);
    expect(decision!.reasons).toEqual(["no-good-attempt"]);
  });

  it("skips a beat without a usable attempt", () => {
    const { beats, attempts } = layOut("Hello there. Goodbye now.", [
      { beatId: "b0", words: ["Hello", "there"] },
      { beatId: "b1", words: [] },
    ]);
    const decisions = chooseAttempts(beats, attempts);

    expect(decisions[1]!.attempt).toBeNull();
    expect(decisions[1]!.reasons).toEqual(["skipped"]);
    expect(decisions[1]!.kept).toBeNull();
  });

  it("raises a number reason for a wrong number", () => {
    const { beats, attempts } = layOut("The total is five thousand dollars.", [
      { beatId: "b0", words: ["The", "total", "is", "three", "thousand", "dollars"] },
    ]);
    const [decision] = chooseAttempts(beats, attempts);

    expect(decision!.attempt).not.toBeNull();
    expect(decision!.reasons).toEqual(["no-good-attempt", "number"]);
  });

  it("raises a name reason for a name the attempt does not say", () => {
    const { beats, attempts } = layOut("We fly to Bangkok today.", [
      { beatId: "b0", words: ["We", "fly", "to", "Chiang", "Mai", "today"] },
    ]);
    const [decision] = chooseAttempts(beats, attempts);

    expect(decision!.reasons).toContain("name");
    expect(decision!.reasons).toContain("no-good-attempt");
  });

  it("never chooses a wrong-number attempt over a good one in English", () => {
    const { beats, attempts } = layOut("The total is five thousand dollars.", [
      { beatId: "b0", words: ["The", "total", "is", "five", "thousand", "dollars"] },
      { beatId: "b0", words: ["The", "total", "is", "three", "thousand", "dollars"] },
    ]);
    const [decision] = chooseAttempts(beats, attempts);

    expect(decision!.attempt?.attempt).toBe(1);
    expect(decision!.reasons).toEqual([]);
  });

  it("never chooses a wrong-number attempt over a good one in Thai", () => {
    const { beats, attempts } = layOut(
      "ห้าพัน",
      [
        { beatId: "b0", words: ["ห้าพัน"] },
        { beatId: "b0", words: ["สามพัน"] },
      ],
      "th",
    );
    const [decision] = chooseAttempts(beats, attempts);

    expect(decision!.attempt?.attempt).toBe(1);
    expect(decision!.reasons).toEqual([]);
  });
});

describe("kept extent", () => {
  const beats = splitBeats("Hello there.");

  it("treats a chosen attempt with no kept span as skipped", () => {
    const script = splitBeats("Hello there.");
    const attempts = buildAttempts({
      beats: script,
      words: [word("Hello", 0.5, 1.0), word("there", 1.1, 1.6)],
      sourceSeconds: 10,
      intervals: [{ beatId: "b0", attempt: 1, start: 0, end: 10 }],
    });
    // Bounds that leave no room for the speech: the kept span is empty.
    attempts[0]!.bounds = { start: 3, end: 3.1 };
    const [decision] = chooseAttempts(script, attempts);

    expect(decision!.attempt).toBeNull();
    expect(decision!.kept).toBeNull();
    expect(decision!.reasons).toEqual(["skipped"]);
  });

  it("pads the kept speech by 0.15 s inside the interval", () => {
    const [decision] = decide(
      beats,
      [word("Hello", 2.0, 2.4), word("there", 2.5, 2.9)],
      [{ beatId: "b0", attempt: 1, start: 0, end: 10 }],
      10,
    );

    expect(decision!.kept).toEqual({ start: 1.85, end: 3.05 });
  });

  it("clamps the kept extent to the interval edge", () => {
    const [decision] = decide(
      beats,
      [word("Hello", 0.5, 1.0), word("there", 3.7, 3.95)],
      [{ beatId: "b0", attempt: 1, start: 0, end: 4 }],
      10,
    );

    expect(decision!.kept).toEqual({ start: 0.35, end: 4 });
  });

  it("clamps the kept extent to the source end", () => {
    const [decision] = decide(
      beats,
      [word("Hello", 8.6, 9.4), word("there", 9.5, 9.95)],
      [{ beatId: "b0", attempt: 1, start: 0, end: 10 }],
      10,
    );

    expect(decision!.kept).toEqual({ start: 8.45, end: 10 });
  });

  it("clamps unmarked kept extents to the gap between neighbouring words", () => {
    const script = splitBeats("Hello there. Goodbye now.");
    const attempts = buildAttempts({
      beats: script,
      words: [
        word("Hello", 1.0, 1.5),
        word("there", 1.6, 1.9),
        word("Goodbye", 1.95, 2.3),
        word("now", 2.4, 2.8),
      ],
      sourceSeconds: 5,
      unmarked: true,
    });
    const decisions = chooseAttempts(script, attempts);

    expect(decisions[0]!.kept).toEqual({ start: 0.85, end: 1.95 });
    expect(decisions[1]!.kept).toEqual({ start: 1.9, end: 2.95 });
  });
});

function word(text: string, start: number, end: number): TakeWord {
  return { text, start, end };
}
