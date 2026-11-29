import { describe, expect, it } from "vitest";
import { alignTake, normalizeToken } from "./align";
import { splitBeats } from "./beats";

const beats = splitBeats("Hello world. This is a test. Goodbye now.");

function words(...texts: string[]): { text: string; start: number; end: number }[] {
  return texts.map((text, index) => ({ text, start: index, end: index + 1 }));
}

describe("normalizeToken", () => {
  it("lowercases, drops punctuation, and keeps digits", () => {
    expect(normalizeToken("Hello,")).toBe("hello");
    expect(normalizeToken("don’t")).toBe("dont");
    expect(normalizeToken("2026")).toBe("2026");
  });
});

describe("alignTake", () => {
  it("marks fully spoken beats good", () => {
    const alignment = alignTake(
      beats,
      words("hello", "world", "this", "is", "a", "test", "goodbye", "now"),
    );

    expect(alignment.beats.map((beat) => beat.status)).toEqual(["good", "good", "good"]);
    expect(alignment.beats[0]?.coverage).toBe(1);
    expect(alignment.beats[0]?.startSeconds).toBe(0);
    expect(alignment.beats[0]?.endSeconds).toBe(2);
  });

  it("marks a misheard word bungled", () => {
    const alignment = alignTake(
      beats,
      words("hello", "word", "this", "is", "a", "test", "goodbye", "now"),
    );

    expect(alignment.beats[0]?.status).toBe("bungled");
    expect(alignment.beats[0]?.coverage).toBe(0.5);
  });

  it("marks unspoken beats skipped", () => {
    const alignment = alignTake(beats, words("hello", "world"));

    expect(alignment.beats.map((beat) => beat.status)).toEqual([
      "good",
      "skipped",
      "skipped",
    ]);
  });

  it("marks extra words between beats improvised", () => {
    const alignment = alignTake(beats, words("hello", "world", "blah", "blah"));

    expect(alignment.beats[0]?.status).toBe("good");
    expect(alignment.beats[1]?.status).toBe("improvised");
    expect(alignment.beats[1]?.spokeText).toBe("blah blah");
    expect(alignment.beats[2]?.status).toBe("skipped");
  });

  it("handles an empty take", () => {
    const alignment = alignTake(beats, []);

    expect(alignment.beats.map((beat) => beat.status)).toEqual([
      "skipped",
      "skipped",
      "skipped",
    ]);
    expect(alignment.beats.every((beat) => beat.startSeconds === null)).toBe(true);
  });

  it("matches take words that split one script token", () => {
    const alignment = alignTake(splitBeats("Hello world."), words("he", "llo", "world"));

    expect(alignment.beats[0]?.status).toBe("good");
    expect(alignment.beats[0]?.coverage).toBe(1);
    expect(alignment.beats[0]?.startSeconds).toBe(0);
    expect(alignment.beats[0]?.endSeconds).toBe(3);
  });

  it("matches one take word that joins two script tokens and counts both", () => {
    const alignment = alignTake(splitBeats("Blue sky now."), words("bluesky", "now"));

    expect(alignment.beats[0]?.status).toBe("good");
    expect(alignment.beats[0]?.coverage).toBe(1);
    expect(alignment.beats[0]?.spokeText).toBe("bluesky now");
  });

  it("keeps word-based spans when take words split", () => {
    const alignment = alignTake(splitBeats("Hello world. Goodbye now."), words("he", "llo", "world", "goodbye", "now"));

    expect(alignment.beats[0]?.spokeText).toBe("he llo world");
    expect(alignment.beats[1]?.startSeconds).toBe(3);
    expect(alignment.beats[1]?.endSeconds).toBe(5);
  });

  it("gives a punctuation-only take word no alignment slot", () => {
    const alignment = alignTake(splitBeats("Hello world."), words("hello", "—", "world"));

    expect(alignment.beats[0]?.status).toBe("good");
    expect(alignment.beats[0]?.coverage).toBe(1);
    expect(alignment.beats[0]?.endSeconds).toBe(3);
  });

  it("accepts an optional language", () => {
    const alignment = alignTake(splitBeats("Hello world."), words("hello", "world"), { language: "en" });

    expect(alignment.beats[0]?.status).toBe("good");
  });
});

function oneBeat(script: string, spoken: string, language: string) {
  return alignTake(splitBeats(script), words(spoken), { language }).beats[0]!;
}

describe("alignTake number and name checks", () => {
  it("marks a different Thai number bungled with a number reason", () => {
    const beat = oneBeat(
      "ทริปนี้เราใช้เงินทั้งหมดประมาณห้าพันบาทต่อคนทุกคน",
      "ทริปนี้เราใช้เงินทั้งหมดประมาณสามพันบาทต่อคนทุกคน",
      "th",
    );

    expect(beat.status).toBe("bungled");
    expect(beat.reasons).toEqual(["number"]);
  });

  it("matches a Thai number word against digits", () => {
    const beat = oneBeat(
      "ทริปนี้เราใช้เงินทั้งหมดประมาณห้าพันบาทต่อคนทุกคน",
      "ทริปนี้เราใช้เงินทั้งหมดประมาณ 5,000 บาทต่อคนทุกคน",
      "th",
    );

    expect(beat.status).toBe("good");
    expect(beat.reasons).toBeUndefined();
  });

  it("matches Thai digits against Arabic digits", () => {
    const beat = oneBeat(
      "ทริปนี้เราใช้เงินทั้งหมดประมาณ๕๐๐๐บาทต่อคนทุกคน",
      "ทริปนี้เราใช้เงินทั้งหมดประมาณ5000บาทต่อคนทุกคน",
      "th",
    );

    expect(beat.status).toBe("good");
    expect(beat.reasons).toBeUndefined();
  });

  it("marks a different English number bungled with a number reason", () => {
    const beat = oneBeat(
      "the budget for the whole trip is five thousand baht for each person",
      "the budget for the whole trip is three thousand baht for each person",
      "en",
    );

    expect(beat.status).toBe("bungled");
    expect(beat.reasons).toEqual(["number"]);
  });

  it("matches an English number word against digits", () => {
    const beat = oneBeat(
      "the budget for the whole trip is about five thousand baht for each person here",
      "the budget for the whole trip is about 5000 baht for each person here",
      "en",
    );

    expect(beat.status).toBe("good");
    expect(beat.reasons).toBeUndefined();
  });

  it("marks a missing number bungled with a number reason", () => {
    const beat = oneBeat(
      "the budget for the whole trip is 5,000 baht per person",
      "the budget for the whole trip is baht per person",
      "en",
    );

    expect(beat.status).toBe("bungled");
    expect(beat.reasons).toEqual(["number"]);
  });

  it("marks a different name bungled with a name reason", () => {
    const beat = oneBeat(
      "we went to Bangkok for the meeting today with our team",
      "we went to Chiang Mai for the meeting today with our team",
      "en",
    );

    expect(beat.status).toBe("bungled");
    expect(beat.reasons).toEqual(["name"]);
  });

  it("matches a name spoken without a capital", () => {
    const beat = oneBeat(
      "we fly to Bangkok early with our team",
      "we fly to bangkok early with our team",
      "en",
    );

    expect(beat.status).toBe("good");
    expect(beat.reasons).toBeUndefined();
  });

  it("skips a sentence-initial capital", () => {
    const beat = oneBeat("Today we start", "today we start", "en");

    expect(beat.status).toBe("good");
    expect(beat.reasons).toBeUndefined();
  });

  it("gives no number reason for a clock form", () => {
    const beat = oneBeat(
      "we met at the station near the market at 2:14 in the afternoon today",
      "we met at the station near the market at two fourteen in the afternoon today",
      "en",
    );

    expect(beat.status).toBe("good");
    expect(beat.reasons).toBeUndefined();
  });

  it("gives no number reason for a dotted clock time", () => {
    const beat = oneBeat("two fourteen A.M.", "2.14 a.m.", "en");

    expect(beat.reasons ?? []).not.toContain("number");
  });

  it("gives no number reason for a year read in two parts", () => {
    const beat = oneBeat("in nineteen ninety-eight", "in 1998", "en");

    expect(beat.reasons ?? []).not.toContain("number");
  });

  it("gives no number reason for a Thai digit-by-digit year", () => {
    const beat = oneBeat("ปี หนึ่ง เก้า เก้า แปด", "ปี 1998", "th");

    expect(beat.reasons ?? []).not.toContain("number");
  });
});
