import { describe, expect, it } from "vitest";
import type { TakeWord } from "./align";
import { pauseRanges } from "./pauses";

function word(text: string, start: number, end: number): TakeWord {
  return { text, start, end };
}

describe("pauseRanges", () => {
  it("leaves a gap of exactly 0.6 s alone", () => {
    const words = [word("a", 0, 1), word("b", 1.6, 2)];

    expect(pauseRanges(words, [{ start: 0, end: 2 }])).toEqual([]);
  });

  it("trims a 2.0 s gap to 0.3 s, keeping 0.15 s at each edge", () => {
    const words = [word("a", 0, 1), word("b", 3, 3.5)];

    expect(pauseRanges(words, [{ start: 0, end: 3.5 }])).toEqual([{ start: 1.15, end: 2.85 }]);
  });

  it("never cuts into a word", () => {
    const words = [word("one", 0, 1), word("two", 3, 3.4), word("three", 4.1, 4.5), word("four", 6.9, 7.2)];
    const ranges = pauseRanges(words, [{ start: 0, end: 7.2 }]);

    expect(ranges).toEqual([
      { start: 1.15, end: 2.85 },
      { start: 3.55, end: 3.95 },
      { start: 4.65, end: 6.75 },
    ]);
    for (const range of ranges) {
      for (const item of words) {
        expect(item.end <= range.start || item.start >= range.end).toBe(true);
      }
    }
  });

  it("ignores a gap that no kept extent contains", () => {
    const words = [word("a", 0, 1), word("b", 3, 3.5)];

    expect(pauseRanges(words, [{ start: 0, end: 1.5 }])).toEqual([]);
  });
});
