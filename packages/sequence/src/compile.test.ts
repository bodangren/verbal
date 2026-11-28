import { describe, expect, it } from "vitest";
import { compiledDuration, compileSequence, frameBoundaries } from "./compile";
import type { CompiledItem, SequenceState } from "./types";
function state(items: SequenceState["items"]): SequenceState {
  return {
    sequenceId: "seq",
    sourceId: "src",
    sourceDurationSeconds: 300,
    items,
    paragraphBreaks: [],
  };
}

describe("compileSequence", () => {
  it("turns clips into video items and gaps into silences in order", () => {
    expect(
      compileSequence(
        state([
          { kind: "clip", id: "a", inSeconds: 10, outSeconds: 12.5 },
          { kind: "gap", id: "g", seconds: 2 },
          { kind: "clip", id: "b", inSeconds: 40, outSeconds: 41 },
        ]),
      ),
    ).toEqual([
      { kind: "video", startSeconds: 10, endSeconds: 12.5 },
      { kind: "silence", durationSeconds: 2 },
      { kind: "video", startSeconds: 40, endSeconds: 41 },
    ]);
  });

  it("returns no items for an empty state", () => {
    expect(compileSequence(state([]))).toEqual([]);
    expect(compiledDuration([])).toBe(0);
  });

  it("merges two video items when the second starts where the first ends", () => {
    expect(
      compileSequence(
        state([
          { kind: "clip", id: "a", inSeconds: 5, outSeconds: 8 },
          { kind: "clip", id: "b", inSeconds: 8, outSeconds: 11 },
        ]),
      ),
    ).toEqual([{ kind: "video", startSeconds: 5, endSeconds: 11 }]);
  });

  it("merges video items that touch within half a microsecond", () => {
    expect(
      compileSequence(
        state([
          { kind: "clip", id: "a", inSeconds: 5, outSeconds: 8 },
          { kind: "clip", id: "b", inSeconds: 8.0000002, outSeconds: 11 },
        ]),
      ),
    ).toEqual([{ kind: "video", startSeconds: 5, endSeconds: 11 }]);
  });

  it("never merges two distinct microsecond values", () => {
    expect(
      compileSequence(
        state([
          { kind: "clip", id: "a", inSeconds: 5, outSeconds: 8 },
          { kind: "clip", id: "b", inSeconds: 8.000001, outSeconds: 11 },
        ]),
      ),
    ).toEqual([
      { kind: "video", startSeconds: 5, endSeconds: 8 },
      { kind: "video", startSeconds: 8.000001, endSeconds: 11 },
    ]);
  });

  it("keeps video items apart when a real gap stays between them", () => {
    expect(
      compileSequence(
        state([
          { kind: "clip", id: "a", inSeconds: 5, outSeconds: 8 },
          { kind: "clip", id: "b", inSeconds: 8.001, outSeconds: 11 },
        ]),
      ),
    ).toEqual([
      { kind: "video", startSeconds: 5, endSeconds: 8 },
      { kind: "video", startSeconds: 8.001, endSeconds: 11 },
    ]);
  });

  it("merges consecutive silences", () => {
    expect(
      compileSequence(
        state([
          { kind: "gap", id: "g1", seconds: 1.5 },
          { kind: "gap", id: "g2", seconds: 0.5 },
        ]),
      ),
    ).toEqual([{ kind: "silence", durationSeconds: 2 }]);
  });

  it("never merges across a silence", () => {
    expect(
      compileSequence(
        state([
          { kind: "clip", id: "a", inSeconds: 0, outSeconds: 5 },
          { kind: "gap", id: "g", seconds: 1 },
          { kind: "clip", id: "b", inSeconds: 5, outSeconds: 9 },
        ]),
      ),
    ).toEqual([
      { kind: "video", startSeconds: 0, endSeconds: 5 },
      { kind: "silence", durationSeconds: 1 },
      { kind: "video", startSeconds: 5, endSeconds: 9 },
    ]);
  });

  it("drops only zero-length items and keeps a 1 µs clip", () => {
    expect(
      compileSequence(
        state([
          { kind: "clip", id: "empty", inSeconds: 3, outSeconds: 3 },
          { kind: "gap", id: "zero", seconds: 0 },
          { kind: "clip", id: "one", inSeconds: 1, outSeconds: 1.000001 },
          { kind: "gap", id: "micro", seconds: 0.000001 },
        ]),
      ),
    ).toEqual([
      { kind: "video", startSeconds: 1, endSeconds: 1.000001 },
      { kind: "silence", durationSeconds: 0.000001 },
    ]);
  });

  it("keeps 40,000 clips of 1 µs with the exact total duration", () => {
    const items: SequenceState["items"] = [];
    for (let k = 0; k < 40000; k += 1) {
      items.push({ kind: "clip", id: `c${k}`, inSeconds: k * 0.01, outSeconds: k * 0.01 + 0.000001 });
    }
    const compiled = compileSequence({
      sequenceId: "seq",
      sourceId: "src",
      sourceDurationSeconds: 400,
      items,
      paragraphBreaks: [],
    });
    expect(compiled.length).toBe(40000);
    expect(compiledDuration(compiled)).toBe(0.04);
  });
});

describe("compileSequence skips removed ranges", () => {
  it("compiles nothing for a removed range", () => {
    expect(
      compileSequence(
        state([
          { kind: "clip", id: "a", inSeconds: 0, outSeconds: 5 },
          { kind: "removed", id: "r", inSeconds: 5, outSeconds: 6 },
          { kind: "clip", id: "b", inSeconds: 6, outSeconds: 9 },
        ]),
      ),
    ).toEqual([
      { kind: "video", startSeconds: 0, endSeconds: 5 },
      { kind: "video", startSeconds: 6, endSeconds: 9 },
    ]);
  });

  it("merges videos that touch across a skipped removed range", () => {
    expect(
      compileSequence(
        state([
          { kind: "clip", id: "a", inSeconds: 0, outSeconds: 5 },
          { kind: "removed", id: "r", inSeconds: 8, outSeconds: 9 },
          { kind: "clip", id: "b", inSeconds: 5, outSeconds: 10 },
        ]),
      ),
    ).toEqual([{ kind: "video", startSeconds: 0, endSeconds: 10 }]);
  });

  it("returns no items for a removed-only state", () => {
    expect(
      compileSequence(state([{ kind: "removed", id: "r", inSeconds: 0, outSeconds: 3 }])),
    ).toEqual([]);
  });
});

describe("compiledDuration", () => {
  it("sums video and silence lengths rounded to microseconds", () => {
    expect(
      compiledDuration([
        { kind: "video", startSeconds: 0, endSeconds: 0.1 },
        { kind: "silence", durationSeconds: 0.2 },
      ]),
    ).toBe(0.3);
  });
});

describe("frameBoundaries", () => {
  it("maps each item to its cumulative frame range", () => {
    expect(
      frameBoundaries(
        [
          { kind: "video", startSeconds: 0, endSeconds: 1 },
          { kind: "silence", durationSeconds: 1 },
        ],
        30,
      ),
    ).toEqual([
      { startFrame: 0, endFrame: 30 },
      { startFrame: 30, endFrame: 60 },
    ]);
  });

  it("rejects an fps that is not finite and above zero", () => {
    const items: CompiledItem[] = [{ kind: "video", startSeconds: 0, endSeconds: 1 }];
    expect(() => frameBoundaries(items, 0)).toThrow();
    expect(() => frameBoundaries(items, -30)).toThrow();
    expect(() => frameBoundaries(items, Number.NaN)).toThrow();
    expect(() => frameBoundaries(items, Number.POSITIVE_INFINITY)).toThrow();
  });

  it("keeps a 500-item sequence with awkward lengths within one frame", () => {
    const awkward = [0.0333333333, 0.0172, 0.058371, 0.0111111111, 0.123456];
    const items: SequenceState["items"] = [];
    for (let i = 0; i < 500; i += 1) {
      const length = awkward[i % awkward.length] ?? 0.0172;
      if (i % 7 === 6) {
        items.push({ kind: "gap", id: `g${i}`, seconds: length });
      } else {
        items.push({ kind: "clip", id: `c${i}`, inSeconds: i * 0.5, outSeconds: i * 0.5 + length });
      }
    }
    const compiled = compileSequence({
      sequenceId: "seq",
      sourceId: "src",
      sourceDurationSeconds: 251,
      items,
      paragraphBreaks: [],
    });
    expect(compiled.length).toBe(500);
    const fps = 30;
    const duration = compiledDuration(compiled);
    const bounds = frameBoundaries(compiled, fps);
    const totalFrames = bounds.reduce((sum, bound) => sum + (bound.endFrame - bound.startFrame), 0);
    expect(totalFrames - Math.round(duration * fps)).toBe(0);
    expect(Math.abs(totalFrames / fps - duration)).toBeLessThan(1 / fps);
  });
});
