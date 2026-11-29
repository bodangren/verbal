import { describe, expect, it } from "vitest";
import {
  alignEnvelopes,
  attemptEvidence,
  speechRegions,
} from "./script-first-evidence.mjs";

/** A deterministic speech-like envelope: bursts separated by quiet gaps. */
function syntheticEnvelope(length, seed) {
  let value = seed;
  return Array.from({ length }, () => {
    value = (value * 1664525 + 1013904223) % 4294967296;
    const noise = value / 4294967296;
    return noise < 0.55 ? 0.4 + noise * 0.6 : 0.02 + noise * 0.02;
  });
}

const thresholds = {
  spoiledRemoved: 0.8,
  spoiledKeptMax: 0.05,
  goodKept: 0.8,
  goodRemovedMax: 0.1,
};

describe("speechRegions", () => {
  it("finds the bursting frames as speech and drops quiet gaps", () => {
    const envelope = Array.from({ length: 100 }, (_, index) =>
      index >= 10 && index < 40 ? 1 : index >= 60 && index < 65 ? 0.9 : 0.01,
    );
    const regions = speechRegions(envelope, 0.01);
    expect(regions).toEqual([
      { start: 0.1, end: 0.4 },
      { start: 0.6, end: 0.65 },
    ]);
  });
});

describe("alignEnvelopes", () => {
  it("finds the fixture offset from independent non-repeated windows", () => {
    const fixture = syntheticEnvelope(600, 7);
    const offsetFrames = 123;
    const source = fixture
      .slice(offsetFrames, offsetFrames + 400)
      .map((value, index) => value + (index % 7) * 0.001);
    const result = alignEnvelopes({
      source,
      fixture,
      frameSeconds: 0.01,
      windows: [
        { start: 1.5, end: 2.5 },
        { start: 3, end: 4 },
      ],
      minScore: 0.8,
      minMargin: 0.1,
      separationSeconds: 1,
    });
    expect(result.offsetSeconds).toBeCloseTo(1.23, 2);
    expect(result.windows).toHaveLength(2);
    for (const window of result.windows) {
      expect(window.score).toBeGreaterThan(0.8);
    }
  });

  it("refuses an ambiguous repeated window", () => {
    const pattern = syntheticEnvelope(200, 3);
    const source = [...pattern, ...pattern];
    const fixture = [...pattern, ...pattern];
    expect(() =>
      alignEnvelopes({
        source,
        fixture,
        frameSeconds: 0.01,
        windows: [
          { start: 0.2, end: 1.2 },
          { start: 0.7, end: 1.7 },
        ],
        minScore: 0.6,
        minMargin: 0.05,
        separationSeconds: 0.5,
      }),
    ).toThrow(/ambiguous/i);
  });
});

describe("attemptEvidence", () => {
  it("accepts the spoiled removed and the good kept", () => {
    const items = [
      { kind: "removed", inSeconds: 7, outSeconds: 10 },
      { kind: "clip", inSeconds: 10, outSeconds: 12 },
      { kind: "clip", inSeconds: 13, outSeconds: 15 },
    ];
    const result = attemptEvidence({
      spoiledRegions: [[8, 8.16]],
      goodRegions: [[10.4, 11.6]],
      items,
      thresholds,
    });
    expect(result.ok).toBe(true);
    expect(result.spoiled.removedRatio).toBeCloseTo(1, 2);
    expect(result.good.keptRatio).toBeCloseTo(1, 2);
  });

  it("refuses a deliberately wrong kept attempt", () => {
    const items = [
      { kind: "clip", inSeconds: 7, outSeconds: 10 },
      { kind: "removed", inSeconds: 10, outSeconds: 13 },
    ];
    const result = attemptEvidence({
      spoiledRegions: [[8, 8.16]],
      goodRegions: [[10.4, 11.6]],
      items,
      thresholds,
    });
    expect(result.ok).toBe(false);
    expect(result.good.keptRatio).toBeLessThan(0.8);
    expect(result.spoiled.keptRatio).toBeGreaterThan(0.05);
  });

  it("refuses an unrelated later clip", () => {
    const items = [
      { kind: "removed", inSeconds: 7, outSeconds: 10 },
      { kind: "clip", inSeconds: 13, outSeconds: 15 },
    ];
    const result = attemptEvidence({
      spoiledRegions: [[8, 8.16]],
      goodRegions: [[10.4, 11.6]],
      items,
      thresholds,
    });
    expect(result.ok).toBe(false);
    expect(result.good.keptRatio).toBe(0);
  });

  it("reports actual short-range overlap instead of matching a nearby range", () => {
    const items = [
      { kind: "removed", inSeconds: 7, outSeconds: 8 },
      { kind: "removed", inSeconds: 9.5, outSeconds: 10 },
    ];
    const result = attemptEvidence({
      spoiledRegions: [[8.1, 8.26]],
      goodRegions: [[8.5, 9.5]],
      items,
      thresholds,
    });
    expect(result.ok).toBe(false);
    expect(result.spoiled.removedRatio).toBe(0);
  });
});
