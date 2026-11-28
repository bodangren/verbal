import { describe, expect, it } from "vitest";
import { isNormalized, normalizeWords } from "./words";
import type { SourceWord } from "./types";

function word(id: string, text: string, start: number, end: number): SourceWord {
  return { id, text, start, end };
}

describe("normalizeWords merges overlapping words in start order", () => {
  it("merges crossed words into the earlier word", () => {
    const words = [word("a", "one", 1, 2), word("b", "two", 1.2, 1.7)];
    expect(normalizeWords(words)).toEqual([word("a", "one two", 1, 2)]);
  });

  it("merges words with equal midpoints", () => {
    const words = [word("a", "one", 1, 2), word("b", "two", 1, 2)];
    expect(normalizeWords(words)).toEqual([word("a", "one two", 1, 2)]);
  });

  it("merges a nested word into the word that starts before it", () => {
    const words = [word("a", "one", 0, 4), word("b", "two", 1, 1.5)];
    expect(normalizeWords(words)).toEqual([word("a", "one two", 0, 4)]);
  });

  it("recomputes the merged midpoint before it tests the next word", () => {
    const words = [word("a", "a", 0, 2), word("b", "b", 0.1, 1), word("c", "c", 0.5, 1.500001)];
    expect(normalizeWords(words)).toEqual([word("a", "a b c", 0, 2)]);
  });

  it("sorts the words by start, then end", () => {
    const words = [word("c", "three", 3, 4), word("a", "one", 0, 1), word("b", "two", 2, 3)];
    expect(normalizeWords(words)).toEqual([
      word("a", "one", 0, 1),
      word("b", "two", 2, 3),
      word("c", "three", 3, 4),
    ]);
  });

  it("joins two Thai texts without a space", () => {
    const words = [word("a", "สวัสดี", 0, 2), word("b", "ครับ", 0.5, 1)];
    expect(normalizeWords(words)).toEqual([word("a", "สวัสดีครับ", 0, 2)]);
  });

  it("joins two Latin texts with one space", () => {
    const words = [word("a", "one", 1, 2), word("b", "two", 1.2, 1.7)];
    expect(normalizeWords(words)[0]?.text).toBe("one two");
  });

  it("joins mixed Thai and Latin texts with one space", () => {
    const latinThenThai = [word("a", "one", 1, 2), word("b", "ครับ", 1.2, 1.7)];
    expect(normalizeWords(latinThenThai)[0]?.text).toBe("one ครับ");
    const thaiThenLatin = [word("a", "สวัสดี", 0, 2), word("b", "ครับ", 0.5, 1), word("c", "two", 0.5, 1.500001)];
    expect(normalizeWords(thaiThenLatin)[0]?.text).toBe("สวัสดีครับ two");
  });

  it("returns already normalised words unchanged", () => {
    const words = [
      word("a", "one", 0, 1),
      word("b", "two", 2, 3),
      word("c", "three", 3.5, 4),
    ];
    expect(normalizeWords(words)).toEqual(words);
  });

  it("is idempotent", () => {
    const words = [word("a", "สวัสดี", 0, 2), word("b", "ครับ", 0.5, 1), word("c", "two", 0.5, 1.500001)];
    const once = normalizeWords(words);
    expect(normalizeWords(once)).toEqual(once);
  });

  it("does not change its input", () => {
    const words = [word("a", "one", 1, 2), word("b", "two", 1.2, 1.7)];
    const copy = words.map((entry) => ({ ...entry }));
    normalizeWords(words);
    expect(words).toEqual(copy);
  });

  it("rounds times to whole microseconds", () => {
    const words = [word("a", "one", 0.0000001, 1), word("b", "two", 2, 3)];
    expect(normalizeWords(words)[0]).toEqual(word("a", "one", 0, 1));
  });
});

describe("isNormalized", () => {
  it("accepts normalised words", () => {
    expect(isNormalized([word("a", "one", 0, 1), word("b", "two", 2, 3)])).toBe(true);
    expect(isNormalized([])).toBe(true);
  });

  it("accepts the output of normalizeWords", () => {
    const words = [word("a", "one", 1, 2), word("b", "two", 1.2, 1.7)];
    expect(isNormalized(normalizeWords(words))).toBe(true);
  });

  it("rejects crossed, equal and nested midpoints", () => {
    expect(isNormalized([word("a", "one", 1, 2), word("b", "two", 1.2, 1.7)])).toBe(false);
    expect(isNormalized([word("a", "one", 1, 2), word("b", "two", 1, 2)])).toBe(false);
    expect(isNormalized([word("a", "one", 0, 4), word("b", "two", 1, 1.5)])).toBe(false);
  });

  it("rejects words out of start order", () => {
    expect(isNormalized([word("a", "one", 2, 3), word("b", "two", 0, 1)])).toBe(false);
  });

  it("rejects times that are not whole microseconds", () => {
    expect(isNormalized([word("a", "one", 0.0000001, 1)])).toBe(false);
  });
});
