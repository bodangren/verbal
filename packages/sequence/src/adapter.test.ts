import { describe, expect, it } from "vitest";
import { searchTranscript, validateTranscript } from "@verbal/core";

import { toTranscriptDocument } from "./adapter";
import { apply, createSequence } from "./apply";
import { THAI_DURATION_SECONDS, THAI_WORDS } from "./fixtures/thai";
import { project } from "./project";
import type { Clip, Gap, ProjectedWord, Removed, SequenceItem, SequenceState, SourceWord } from "./types";

const word = (id: string, text: string, start: number, end: number): SourceWord => ({
  id,
  text,
  start,
  end,
});

const kept = (
  source: SourceWord,
  itemId: string,
  paragraphStart = false,
): ProjectedWord => ({
  key: `${source.id}@${itemId}`,
  wordId: source.id,
  text: source.text,
  start: source.start,
  end: source.end,
  state: "kept",
  itemId,
  paragraphStart,
  origin: "source",
});

const removedWord = (source: SourceWord, removedId: string): ProjectedWord => ({
  key: `${source.id}@${removedId}`,
  wordId: source.id,
  text: source.text,
  start: source.start,
  end: source.end,
  state: "removed",
  itemId: removedId,
  paragraphStart: false,
  origin: "source",
});

const clip = (id: string, inSeconds: number, outSeconds: number): Clip => ({
  kind: "clip",
  id,
  inSeconds,
  outSeconds,
});

const removed = (id: string, inSeconds: number, outSeconds: number): Removed => ({
  kind: "removed",
  id,
  inSeconds,
  outSeconds,
});

const gap = (id: string, seconds: number): Gap => ({ kind: "gap", id, seconds });

const state = (items: SequenceItem[]): SequenceState => ({
  sequenceId: "seq_1",
  sourceId: "src_1",
  sourceDurationSeconds: 10,
  items,
  paragraphBreaks: [],
});

describe("toTranscriptDocument", () => {
  it("assigns unique ids when a cut removes a repeated occurrence", () => {
    const initial = createSequence("seq_1", "src_1", 2);
    const duplicated: SequenceState = {
      ...initial,
      items: [
        { kind: "clip", id: "c1", inSeconds: 0, outSeconds: 2 },
        { kind: "clip", id: "c2", inSeconds: 0, outSeconds: 2 },
      ],
    };
    const cut = apply(
      duplicated,
      { kind: "cut", targets: [{ itemId: "c2", inSeconds: 0, outSeconds: 2 }] },
      "cut",
    );
    expect(cut.ok).toBe(true);
    if (!cut.ok) return;

    const projection = project(cut.state, [word("w1", "first", 0, 1), word("w2", "second", 1, 2)]);
    const { document } = toTranscriptDocument(cut.state, projection);

    expect(document.words.map((entry) => entry.id)).toEqual(["w1", "w2", "w1#2", "w2#2"]);
    expect(document.removedWordIds).toEqual(["w1#2", "w2#2"]);
    expect(() => validateTranscript(document)).not.toThrow();
  });

  it("keeps view order and lists removed words by id", () => {
    const projection = [
      kept(word("w1", "สวัสดี", 0, 0.5), "c1", true),
      removedWord(word("w2", "cut", 1, 1.4), "r1"),
      kept(word("w3", "ครับ", 2, 2.5), "c2"),
    ];

    const { document, droppedLeadingGapSeconds } = toTranscriptDocument(
      state([clip("c1", 0, 1), removed("r1", 1, 2), gap("g1", 0.5), clip("c2", 2, 3)]),
      projection,
    );

    expect(document.schemaVersion).toBe(1);
    expect(document.words).toEqual([
      { id: "w1", text: "สวัสดี", start: 0, end: 0.5 },
      { id: "w2", text: "cut", start: 1, end: 1.4 },
      { id: "w3", text: "ครับ", start: 2, end: 2.5 },
    ]);
    expect(document.removedWordIds).toEqual(["w2"]);
    expect(document.silences).toEqual([{ afterWordId: "w1", seconds: 0.5 }]);
    expect(droppedLeadingGapSeconds).toBe(0);
  });

  it("keeps the generated origin on generated words", () => {
    const generated = (source: SourceWord, itemId: string): ProjectedWord => ({
      ...kept(source, itemId),
      origin: "generated",
    });
    const projection = [
      kept(word("w1", "alpha", 0, 0.4), "c1", true),
      generated(word("gw1", "fixed", 0.1, 0.5), "g1"),
    ];

    const { document } = toTranscriptDocument(
      state([
        clip("c1", 0, 1),
        {
          kind: "generated",
          id: "g1",
          assetId: "sha",
          assetDurationSeconds: 1,
          inSeconds: 0,
          outSeconds: 1,
          punchInId: "p1",
          words: [],
          text: "fixed",
          cover: "auto",
          coverSourceSeconds: 0,
        },
      ]),
      projection,
    );

    expect(document.words.map((entry) => ({ id: entry.id, origin: entry.origin ?? "source" }))).toEqual([
      { id: "w1", origin: "source" },
      { id: "gw1", origin: "generated" },
    ]);
  });

  it("attaches a gap after generated speech to the generated word", () => {
    const generated = (source: SourceWord, itemId: string): ProjectedWord => ({
      ...kept(source, itemId),
      origin: "generated",
    });
    const projection = [
      kept(word("w1", "alpha", 0, 0.4), "c1", true),
      generated(word("gw1", "fixed", 0.1, 0.5), "g1"),
    ];

    const { document } = toTranscriptDocument(
      state([
        clip("c1", 0, 1),
        {
          kind: "generated",
          id: "g1",
          assetId: "sha",
          assetDurationSeconds: 1,
          inSeconds: 0,
          outSeconds: 1,
          punchInId: "p1",
          words: [],
          text: "fixed",
          cover: "auto",
          coverSourceSeconds: 0,
        },
        gap("g2", 0.6),
        clip("c2", 1, 2),
      ]),
      projection,
    );

    expect(document.silences).toEqual([{ afterWordId: "gw1", seconds: 0.6 }]);
  });

  it("numbers repeated kept occurrences", () => {
    const projection = [
      kept(word("w1", "go", 0, 0.4), "c1", true),
      kept(word("w1", "go", 1, 1.4), "c1"),
      kept(word("w2", "on", 2, 2.4), "c1"),
      kept(word("w1", "go", 2.5, 2.9), "c1"),
    ];

    const { document } = toTranscriptDocument(state([clip("c1", 0, 3)]), projection);

    expect(document.words.map((entry) => entry.id)).toEqual(["w1", "w1#2", "w2", "w1#3"]);
  });

  it("starts a segment at each paragraph start", () => {
    const projection = [
      kept(word("w1", "a", 0, 0.4), "c1", true),
      kept(word("w2", "b", 0.5, 0.9), "c1"),
      kept(word("w3", "c", 1, 1.4), "c2", true),
      removedWord(word("w4", "d", 1.5, 1.9), "r1"),
      kept(word("w5", "e", 2, 2.4), "c2"),
    ];

    const { document } = toTranscriptDocument(
      state([clip("c1", 0, 1), clip("c2", 1, 2)]),
      projection,
    );

    expect(document.segments).toEqual([
      { id: "s0", wordIds: ["w1", "w2"] },
      { id: "s1", wordIds: ["w3", "w4", "w5"] },
    ]);
  });

  it("attaches a gap to the last kept word before it and adds consecutive gaps", () => {
    const projection = [
      kept(word("w1", "a", 0, 0.4), "c1", true),
      kept(word("w2", "b", 2, 2.4), "c2"),
      kept(word("w3", "c", 4, 4.4), "c3"),
    ];

    const { document } = toTranscriptDocument(
      state([
        clip("c1", 0, 1),
        gap("g1", 0.3),
        gap("g2", 0.2),
        clip("c2", 2, 3),
        gap("g3", 0.4),
        clip("c3", 4, 5),
        gap("g4", 0.1),
      ]),
      projection,
    );

    expect(document.silences).toEqual([
      { afterWordId: "w1", seconds: 0.5 },
      { afterWordId: "w2", seconds: 0.4 },
      { afterWordId: "w3", seconds: 0.1 },
    ]);
  });

  it("looks back past a removed range for the last kept word before a gap", () => {
    const projection = [
      kept(word("w1", "a", 0, 0.4), "c1", true),
      removedWord(word("w2", "gone", 1, 1.4), "r1"),
      kept(word("w3", "c", 2, 2.4), "c2"),
    ];

    const { document } = toTranscriptDocument(
      state([clip("c1", 0, 1), removed("r1", 1, 2), gap("g1", 0.6), clip("c2", 2, 3)]),
      projection,
    );

    expect(document.silences).toEqual([{ afterWordId: "w1", seconds: 0.6 }]);
  });

  it("anchors a gap to a repeated occurrence by its numbered id", () => {
    const projection = [
      kept(word("w1", "go", 0, 0.4), "c1", true),
      kept(word("w1", "go", 1, 1.4), "c2"),
    ];

    const { document } = toTranscriptDocument(
      state([clip("c1", 0, 1), clip("c2", 1, 2), gap("g1", 0.6)]),
      projection,
    );

    expect(document.silences).toEqual([{ afterWordId: "w1#2", seconds: 0.6 }]);
  });

  it("drops gaps with no kept word before them and reports their seconds", () => {
    const projection = [kept(word("w1", "a", 0, 0.4), "c1", true)];

    const result = toTranscriptDocument(
      state([removed("r0", 0, 0.5), gap("g0", 0.7), gap("g0b", 0.3), clip("c1", 0, 1), gap("g1", 0.2)]),
      projection,
    );

    expect(result.droppedLeadingGapSeconds).toBe(1);
    expect(result.document.silences).toEqual([{ afterWordId: "w1", seconds: 0.2 }]);
  });

  it("avoids generated ids that collide with real word ids", () => {
    const projection = [
      kept(word("w", "first", 0, 0.4), "c1", true),
      kept(word("w", "second", 1, 1.4), "c1"),
      kept(word("w", "third", 2, 2.4), "c1"),
      kept(word("w#2", "real", 3, 3.4), "c1"),
    ];

    const { document } = toTranscriptDocument(state([clip("c1", 0, 4)]), projection);

    expect(document.words.map((entry) => entry.id)).toEqual(["w", "w#3", "w#4", "w#2"]);
    expect(() => validateTranscript(document)).not.toThrow();
  });

  it("produces a document that validateTranscript accepts", () => {
    const projection = [
      kept(word("w1", "สวัสดี", 0, 0.5), "c1", true),
      kept(word("w1", "สวัสดี", 1, 1.5), "c2"),
      removedWord(word("w2", "cut", 2, 2.4), "r1"),
      kept(word("w3", "ครับ", 3, 3.5), "c3", true),
    ];

    const { document } = toTranscriptDocument(
      state([
        clip("c1", 0, 1),
        gap("g1", 0.2),
        clip("c2", 1, 2),
        removed("r1", 2, 3),
        clip("c3", 3, 4),
        gap("g2", 0.4),
      ]),
      projection,
    );

    expect(validateTranscript(document)).toEqual(document);
  });
});

describe("Thai search on the adapter", () => {
  it("finds two consecutive Thai words from the real projection and fixture", () => {
    const sequence = state([clip("c1", 0, THAI_DURATION_SECONDS)]);
    const projection = project(sequence, THAI_WORDS);
    const { document } = toTranscriptDocument(sequence, projection);

    expect(searchTranscript(document, "สวัสดีครับ")).toEqual([{ fromIndex: 0, toIndex: 1 }]);
  });
});

describe("toTranscriptDocument sums gaps exactly", () => {
  it("adds 0.1 s and 0.2 s of silence to exactly 0.3 s (S2-28)", () => {
    const words: SourceWord[] = [{ id: "w0", text: "one", start: 0.2, end: 0.6 }];
    const state: SequenceState = {
      sequenceId: "seq",
      sourceId: "src",
      sourceDurationSeconds: 1,
      items: [
        { kind: "clip", id: "c", inSeconds: 0, outSeconds: 1 },
        { kind: "gap", id: "g1", seconds: 0.1 },
        { kind: "gap", id: "g2", seconds: 0.2 },
      ],
      paragraphBreaks: [],
    };
    const { document } = toTranscriptDocument(state, project(state, words));
    expect(document.silences).toEqual([{ afterWordId: "w0", seconds: 0.3 }]);
  });
});
