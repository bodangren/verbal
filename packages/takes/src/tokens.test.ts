import { describe, expect, it } from "vitest";
import { tokenize } from "./tokens";

function norms(text: string, language?: string): string[] {
  return tokenize(text, language).map((token) => token.norm);
}

describe("tokenize English", () => {
  it("lowercases and drops punctuation", () => {
    expect(norms("Hello, World!")).toEqual(["hello", "world"]);
  });

  it("joins apostrophes as today", () => {
    expect(norms("don't")).toEqual(["dont"]);
    expect(norms("don’t")).toEqual(["dont"]);
  });

  it("splits hyphenated words as today", () => {
    expect(norms("well-known")).toEqual(["well", "known"]);
  });

  it("keeps digits", () => {
    expect(norms("2026")).toEqual(["2026"]);
  });

  it("keeps a number with a thousands separator as one token", () => {
    expect(tokenize("5,000")).toEqual([{ text: "5,000", norm: "5000" }]);
  });

  it("keeps a decimal number as one token", () => {
    expect(tokenize("3.5")).toEqual([{ text: "3.5", norm: "35" }]);
  });

  it("keeps accented letters", () => {
    expect(tokenize("café")).toEqual([{ text: "café", norm: "café" }]);
  });

  it("keeps the original text with capitals", () => {
    expect(tokenize("Bangkok today")).toEqual([
      { text: "Bangkok", norm: "bangkok" },
      { text: "today", norm: "today" },
    ]);
  });
});

describe("tokenize Thai", () => {
  it("segments Thai words with the Thai language", () => {
    expect(norms("เชียงใหม่ เล็ก", "th")).toEqual(["เชียงใหม่", "เล็ก"]);
  });

  it("segments Thai words without a language", () => {
    expect(norms("เชียงใหม่ เล็ก")).toEqual(["เชียงใหม่", "เล็ก"]);
  });

  it("drops Thai punctuation", () => {
    expect(norms("ครับ, ผม.", "th")).toEqual(["ครับ", "ผม"]);
  });

  it("keeps Thai digits", () => {
    expect(norms("๕๐๐๐ บาท", "th")).toEqual(["๕๐๐๐", "บาท"]);
  });

  it("repeats the previous token for the repeat mark written without a space", () => {
    expect(norms("เล็กๆ", "th")).toEqual(["เล็ก", "เล็ก"]);
  });

  it("repeats the previous token for the repeat mark written after a space", () => {
    expect(norms("เล็ก ๆ", "th")).toEqual(["เล็ก", "เล็ก"]);
  });

  it("keeps the original text of a repeated token", () => {
    expect(tokenize("เล็กๆ", "th")).toEqual([
      { text: "เล็ก", norm: "เล็ก" },
      { text: "เล็ก", norm: "เล็ก" },
    ]);
  });

  it("drops a repeat mark with no previous token", () => {
    expect(norms("ๆ", "th")).toEqual([]);
  });
});

describe("tokenize punctuation before a token", () => {
  it("keeps the punctuation before a token", () => {
    expect(tokenize("five, three")[1]).toEqual({ text: "three", norm: "three", separator: ", " });
  });

  it("does not mark a space or a hyphen as punctuation", () => {
    expect(tokenize("twenty-five")[1]).toEqual({ text: "five", norm: "five" });
    expect(tokenize("five three")[1]).toEqual({ text: "three", norm: "three" });
  });
});

describe("tokenize empty input", () => {
  it("returns no tokens for an empty string", () => {
    expect(tokenize("")).toEqual([]);
  });

  it("returns no tokens for punctuation only", () => {
    expect(norms("... ,,", "en")).toEqual([]);
  });
});
