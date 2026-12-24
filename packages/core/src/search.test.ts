import { describe, expect, it } from "vitest";
import { createTranscript, validateTranscript } from "@verbal/core";
import { searchTranscript } from "./search";

const transcript = createTranscript([
  { text: "Hello,", start: 0, end: 0.4 },
  { text: "world", start: 0.5, end: 0.9 },
  { text: "again", start: 1.5, end: 1.9 },
]);

describe("searchTranscript", () => {
  it("finds a single word", () => {
    expect(searchTranscript(transcript, "world")).toEqual([{ fromIndex: 1, toIndex: 1 }]);
  });

  it("finds a phrase spanning word boundaries", () => {
    expect(searchTranscript(transcript, "hello world")).toEqual([{ fromIndex: 0, toIndex: 1 }]);
  });

  it("keeps word boundaries for a Latin query with no spaces", () => {
    expect(searchTranscript(transcript, "helloworld")).toEqual([]);
  });

  it("ignores case and punctuation on both sides", () => {
    expect(searchTranscript(transcript, "HELLO,")).toEqual([{ fromIndex: 0, toIndex: 0 }]);
    expect(searchTranscript(transcript, "hello world again")).toEqual([
      { fromIndex: 0, toIndex: 2 },
    ]);
  });

  it("returns every occurrence in transcript order", () => {
    const repeated = createTranscript([
      { text: "I", start: 0, end: 0.2 },
      { text: "think", start: 0.3, end: 0.5 },
      { text: "I", start: 0.6, end: 0.8 },
      { text: "think", start: 0.9, end: 1.1 },
    ]);

    expect(searchTranscript(repeated, "think")).toEqual([
      { fromIndex: 1, toIndex: 1 },
      { fromIndex: 3, toIndex: 3 },
    ]);
  });

  it("returns nothing for a blank or missing query", () => {
    expect(searchTranscript(transcript, "")).toEqual([]);
    expect(searchTranscript(transcript, "   ")).toEqual([]);
  });

  it("returns nothing when the query does not occur", () => {
    expect(searchTranscript(transcript, "goodbye")).toEqual([]);
    expect(searchTranscript(transcript, "hello world again and more")).toEqual([]);
  });

  it("does not match removed words", () => {
    const edited = { ...transcript, removedWordIds: ["w1"] };

    expect(searchTranscript(edited, "world")).toEqual([]);
  });

  it("does not match a phrase across a removed word", () => {
    const edited = { ...transcript, removedWordIds: ["w1"] };

    expect(searchTranscript(edited, "hello again")).toEqual([]);
    expect(searchTranscript(edited, "hello")).toEqual([{ fromIndex: 0, toIndex: 0 }]);
  });
});

const thai = createTranscript([
  { text: "สวัสดี", start: 0, end: 0.5 },
  { text: "ครับ", start: 0.6, end: 1 },
  { text: "วันนี้", start: 1.1, end: 1.6 },
]);

describe("Thai searchTranscript", () => {
  it("finds a single Thai word", () => {
    expect(searchTranscript(thai, "ครับ")).toEqual([{ fromIndex: 1, toIndex: 1 }]);
  });

  it("matches a Thai query across two words", () => {
    expect(searchTranscript(thai, "สวัสดีครับ")).toEqual([{ fromIndex: 0, toIndex: 1 }]);
  });

  it("matches a Thai query across three words", () => {
    expect(searchTranscript(thai, "สวัสดีครับวันนี้")).toEqual([{ fromIndex: 0, toIndex: 2 }]);
  });

  it("starts and ends a Thai match inside the first and last words", () => {
    expect(searchTranscript(thai, "วัสดีครับ")).toEqual([{ fromIndex: 0, toIndex: 1 }]);
    expect(searchTranscript(thai, "สวัสดีครับวั")).toEqual([{ fromIndex: 0, toIndex: 2 }]);
  });

  it("still matches a Thai query that has spaces", () => {
    expect(searchTranscript(thai, "สวัสดี ครับ")).toEqual([{ fromIndex: 0, toIndex: 1 }]);
  });

  it("does not match a Thai query across a removed word", () => {
    const edited = { ...thai, removedWordIds: ["w1"] };

    expect(searchTranscript(edited, "สวัสดีครับ")).toEqual([]);
  });
});

describe("searchTranscript with a generated word", () => {
  it("finds a generated word like any kept word", () => {
    const transcript = validateTranscript({
      schemaVersion: 1,
      words: [
        { id: "w0", text: "recorded", start: 0, end: 0.5 },
        { id: "op-1:w1", text: "fixed", start: 0.1, end: 0.5 },
      ],
      segments: [{ id: "s0", wordIds: ["w0", "op-1:w1"] }],
      removedWordIds: [],
    });
    expect(searchTranscript(transcript, "fixed")).toEqual([{ fromIndex: 1, toIndex: 1 }]);
  });
});

describe("searchTranscript and the Unicode normal form", () => {
  const composed = "caf\u00e9";
  const decomposed = "cafe\u0301";

  it.each([
    ["a composed word with a decomposed query", composed, decomposed],
    ["a decomposed word with a composed query in upper case", decomposed, composed.toUpperCase()],
  ])("finds %s", (_name, word, query) => {
    const spoken = createTranscript([{ text: word, start: 0, end: 0.4 }]);

    expect(searchTranscript(spoken, query)).toEqual([{ fromIndex: 0, toIndex: 0 }]);
  });
});
