import { describe, expect, it } from "vitest";
import { cueSecondsInSlice, resolvePropCues, resolvePropCuesWithReport } from "./prop-cues";

const words = [
  { id: "w0", text: "one", start: 10, end: 10.5 },
  { id: "w1", text: "two", start: 12, end: 12.4 },
  { id: "w2", text: "three", start: 20, end: 20.6 },
  { id: "w3", text: "cut", start: 30, end: 30.5 },
];

// The scene plays 10–13 s of the source, then 1 s of silence, then 19–22 s.
const items = [
  { kind: "video" as const, startSeconds: 10, endSeconds: 13 },
  { kind: "silence" as const, durationSeconds: 1 },
  { kind: "video" as const, startSeconds: 19, endSeconds: 22 },
];

describe("cueSecondsInSlice", () => {
  it("places a word by its source start inside the slice's play time", () => {
    expect(cueSecondsInSlice(items, 10)).toBeCloseTo(0, 6);
    expect(cueSecondsInSlice(items, 12)).toBeCloseTo(2, 6);
    // 3 s of the first range plus 1 s of silence, then 1 s into the second range.
    expect(cueSecondsInSlice(items, 20)).toBeCloseTo(5, 6);
  });

  it("returns null for a word the slice does not play", () => {
    expect(cueSecondsInSlice(items, 30)).toBeNull();
    expect(cueSecondsInSlice(items, 15)).toBeNull();
  });
});

describe("resolvePropCues", () => {
  it("adds cueSeconds to every object that names a cue word, at any depth", () => {
    const props = {
      title: "Night",
      events: [
        { time: "1:00", label: "a", cueWordId: "w1" },
        { time: "2:00", label: "b", cueWordId: "w2" },
        { time: "3:00", label: "c" },
      ],
      nested: { cards: [{ label: "x", cueWordId: "w0" }] },
    };

    expect(resolvePropCues(props, words, items)).toEqual({
      title: "Night",
      events: [
        { time: "1:00", label: "a", cueWordId: "w1", cueSeconds: 2 },
        { time: "2:00", label: "b", cueWordId: "w2", cueSeconds: 5 },
        { time: "3:00", label: "c" },
      ],
      nested: { cards: [{ label: "x", cueWordId: "w0", cueSeconds: 0 }] },
    });
  });

  it("removes unresolved cue items from rendered props (A07)", () => {
    const props = { events: [{ cueWordId: "missing" }, { cueWordId: "w3" }, { cueWordId: 7 }, null, "text"] };
    const result = resolvePropCuesWithReport(props, words, items);
    expect(result.props).toEqual({ events: [{ cueWordId: 7 }, null, "text"] });
    expect(result.dropped.map((entry) => entry.reason)).toEqual([
      "unknown-cue-word",
      "cue-not-in-scene",
    ]);
  });

  it("removes a single unresolved cue object and keeps the report", () => {
    const result = resolvePropCuesWithReport({ card: { cueWordId: "missing" } }, words, items);
    expect(result.props).toEqual({ cardSuppressed: true });
    expect(result.dropped).toEqual([{ path: "card", reason: "unknown-cue-word" }]);
  });

  it("emits countCueSuppressed when the count cue is unresolved (A07 round 3)", () => {
    const result = resolvePropCuesWithReport(
      { countCue: { cueWordId: "missing" } },
      words,
      items,
    );
    expect(result.props).toEqual({ countCueSuppressed: true });
    expect(result.dropped).toEqual([{ path: "countCue", reason: "unknown-cue-word" }]);
  });

  it("emits a stable suppression marker for template cues (B02)", () => {
    const stamp = resolvePropCuesWithReport({ stampCue: { cueWordId: "missing" } }, words, items);
    expect(stamp.props).toEqual({ stampCueSuppressed: true });
    const pin = resolvePropCuesWithReport(
      { pinCue: { cueBeatId: "b0", cueScriptRevision: "rev-old" } },
      words,
      items,
      cueContext,
    );
    expect(pin.props).toEqual({ pinCueSuppressed: true });
  });

  it("does not change the input", () => {
    const props = { events: [{ cueWordId: "w1" }] };
    resolvePropCues(props, words, items);
    expect(props).toEqual({ events: [{ cueWordId: "w1" }] });
  });
});

const cueContext = {
  scriptRevision: "rev-1",
  tokenMaps: new Map([
    [
      "b0",
      [
        { tokenIndex: 0, takeWordIds: ["w0"], startSeconds: 10, endSeconds: 10.5, matched: true },
        { tokenIndex: 1, takeWordIds: ["w1"], startSeconds: 12, endSeconds: 12.4, matched: true },
      ],
    ],
  ]),
  wordStarts: new Map([
    ["w0", 10],
    ["w1", 12],
    ["w2", 20],
  ]),
};

describe("beat cues", () => {
  it("removes a stale or ambiguous beat cue from rendered props (A07, A08)", () => {
    const stale = resolvePropCuesWithReport(
      { card: { cueBeatId: "b0", cueScriptRevision: "rev-old" } },
      words,
      items,
      cueContext,
    );
    expect(stale.props).toEqual({ cardSuppressed: true });
    expect(stale.dropped[0]?.reason).toBe("stale-cue");

    const ambiguous = resolvePropCuesWithReport(
      { card: { cueBeatId: "b0", cueScriptRevision: "rev-1" } },
      words,
      items,
      { ...cueContext, beatIssues: new Map([["b0", "ambiguous-attempt" as const]]) },
    );
    expect(ambiguous.props).toEqual({ cardSuppressed: true });
    expect(ambiguous.dropped[0]?.reason).toBe("ambiguous-attempt");
  });

  it("resolves a beat cue through the same token map and adds cueSeconds", () => {
    const props = {
      events: [
        { label: "a", cueBeatId: "b0", cueTokenIndex: 1, cueScriptRevision: "rev-1" },
      ],
    };
    const result = resolvePropCuesWithReport(props, words, items, cueContext);
    expect(result.props).toEqual({
      events: [
        {
          label: "a",
          cueBeatId: "b0",
          cueTokenIndex: 1,
          cueScriptRevision: "rev-1",
          cueSeconds: 2,
        },
      ],
    });
    expect(result.dropped).toEqual([]);
    expect(resolvePropCues(props, words, items, cueContext)).toEqual(result.props);
  });

  it("defaults a beat cue's token index to zero", () => {
    const props = { card: { cueBeatId: "b0", cueScriptRevision: "rev-1" } };
    const result = resolvePropCuesWithReport(props, words, items, cueContext);
    expect((result.props.card as { cueSeconds?: number }).cueSeconds).toBe(0);
  });

  it("drops and reports a cue with a missing or different script revision", () => {
    const missing = { card: { cueBeatId: "b0", cueTokenIndex: 1 } };
    const different = { card: { cueBeatId: "b0", cueTokenIndex: 1, cueScriptRevision: "rev-old" } };
    const first = resolvePropCuesWithReport(missing, words, items, cueContext);
    const second = resolvePropCuesWithReport(different, words, items, cueContext);
    expect(first.props).toEqual({ cardSuppressed: true });
    expect(second.props).toEqual({ cardSuppressed: true });
    expect(first.dropped).toEqual([{ path: "card", reason: "stale-cue" }]);
    expect(second.dropped).toEqual([{ path: "card", reason: "stale-cue" }]);
  });

  it("drops and reports a cue token after the last token", () => {
    const props = { events: [{ cueBeatId: "b0", cueTokenIndex: 99, cueScriptRevision: "rev-1" }] };
    const result = resolvePropCuesWithReport(props, words, items, cueContext);
    expect(result.props).toEqual({ events: [] });
    expect(result.dropped).toEqual([{ path: "events[0]", reason: "token-missing" }]);
  });

  it("drops and reports a cue word that the slice does not play", () => {
    const props = { card: { cueWordId: "w3" } };
    const result = resolvePropCuesWithReport(props, words, items);
    expect(result.props).toEqual({ cardSuppressed: true });
    expect(result.dropped).toEqual([{ path: "card", reason: "cue-not-in-scene" }]);
  });

  it("leaves a removed cue word without cueSeconds", () => {
    const removed = [{ ...words[1]!, state: "removed" as const, key: "w1@removed", itemId: "removed" }];
    const result = resolvePropCuesWithReport({ card: { cueWordId: "w1" } }, removed as never, items);
    expect(result.props).toEqual({ cardSuppressed: true });
    expect(result.dropped).toEqual([{ path: "card", reason: "words-removed" }]);
  });
});
