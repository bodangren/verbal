import { describe, expect, it } from "vitest";
import { cueSecondsInSlice, resolvePropCues } from "./prop-cues";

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

  it("leaves an unknown, cut or malformed cue without cueSeconds", () => {
    const props = { events: [{ cueWordId: "missing" }, { cueWordId: "w3" }, { cueWordId: 7 }, null, "text"] };

    expect(resolvePropCues(props, words, items)).toEqual({
      events: [{ cueWordId: "missing" }, { cueWordId: "w3" }, { cueWordId: 7 }, null, "text"],
    });
  });

  it("does not change the input", () => {
    const props = { events: [{ cueWordId: "w1" }] };
    resolvePropCues(props, words, items);
    expect(props).toEqual({ events: [{ cueWordId: "w1" }] });
  });
});
