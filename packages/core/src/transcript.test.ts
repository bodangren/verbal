import { describe, expect, it } from "vitest";
import {
  TRANSCRIPT_SCHEMA_VERSION,
  TranscriptError,
  createTranscript,
  groupSegments,
  validateTranscript,
} from "./transcript";

const SPOKEN = [
  { text: "hello", start: 0, end: 0.4 },
  { text: "world", start: 0.45, end: 0.9 },
  { text: "again", start: 1.8, end: 2.2 },
  { text: "now", start: 2.25, end: 2.6 },
];

describe("createTranscript", () => {
  it("assigns sequential stable ids", () => {
    const transcript = createTranscript(SPOKEN);

    expect(transcript.words.map((word) => word.id)).toEqual(["w0", "w1", "w2", "w3"]);
    expect(transcript.schemaVersion).toBe(TRANSCRIPT_SCHEMA_VERSION);
    expect(transcript.removedWordIds).toEqual([]);
  });

  it("groups words into segments at a silence gap", () => {
    const transcript = createTranscript(SPOKEN);

    expect(transcript.segments).toEqual([
      { id: "s0", wordIds: ["w0", "w1"] },
      { id: "s1", wordIds: ["w2", "w3"] },
    ]);
  });

  it("keeps one segment when the words are continuous", () => {
    const transcript = createTranscript([
      { text: "a", start: 0, end: 0.2 },
      { text: "b", start: 0.21, end: 0.4 },
    ]);

    expect(transcript.segments).toEqual([{ id: "s0", wordIds: ["w0", "w1"] }]);
  });

  it("rejects a word whose end precedes its start", () => {
    expect(() => createTranscript([{ text: "bad", start: 1, end: 0.5 }])).toThrow(TranscriptError);
  });

  it("rejects an empty transcript", () => {
    expect(() => createTranscript([])).toThrow(/empty/i);
  });
});

describe("groupSegments", () => {
  it("splits when the gap exceeds the threshold", () => {
    const words = [
      { id: "w0", text: "a", start: 0, end: 0.5 },
      { id: "w1", text: "b", start: 1.4, end: 1.8 },
    ];

    expect(groupSegments(words, 0.75)).toEqual([
      { id: "s0", wordIds: ["w0"] },
      { id: "s1", wordIds: ["w1"] },
    ]);
  });
});

describe("validateTranscript", () => {
  it("accepts a document built by createTranscript", () => {
    expect(validateTranscript(createTranscript(SPOKEN))).toEqual(createTranscript(SPOKEN));
  });

  it("rejects a newer schema version", () => {
    const value = {
      ...createTranscript(SPOKEN),
      schemaVersion: TRANSCRIPT_SCHEMA_VERSION + 1,
    };

    expect(() => validateTranscript(value)).toThrow(/newer/i);
  });

  it("rejects removed ids that do not exist", () => {
    const value = { ...createTranscript(SPOKEN), removedWordIds: ["w42"] };

    expect(() => validateTranscript(value)).toThrow(/unknown word/i);
  });

  it("rejects a value that is not an object", () => {
    expect(() => validateTranscript("{nope")).toThrow(TranscriptError);
  });

  it("accepts a silence entry and drops an empty silence list", () => {
    const base = createTranscript(SPOKEN);
    const withSilence = validateTranscript({
      ...base,
      silences: [{ afterWordId: "w1", seconds: 1.5 }],
    });
    const empty = validateTranscript({ ...base, silences: [] });

    expect(withSilence.silences).toEqual([{ afterWordId: "w1", seconds: 1.5 }]);
    expect(empty.silences).toBeUndefined();
  });

  it("rejects an unknown silence anchor", () => {
    const value = {
      ...createTranscript(SPOKEN),
      silences: [{ afterWordId: "w9", seconds: 1 }],
    };

    expect(() => validateTranscript(value)).toThrow(TranscriptError);
  });

  it("rejects non-positive and non-finite silence durations", () => {
    const base = createTranscript(SPOKEN);

    for (const seconds of [0, -1, Number.NaN, "1"]) {
      const value = { ...base, silences: [{ afterWordId: "w0", seconds }] };
      expect(() => validateTranscript(value)).toThrow(TranscriptError);
    }
  });
});
