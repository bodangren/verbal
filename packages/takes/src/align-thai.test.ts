import { describe, expect, it } from "vitest";
import { alignTake } from "./align";
import { splitBeats } from "./beats";
import fixture from "./fixtures/thai-s1.json";

const beats = splitBeats(fixture.script);
const takeNames = ["a", "b", "c"] as const;

describe("alignTake with Thai", () => {
  for (const take of takeNames) {
    it(`matches the baseline statuses of take ${take}`, () => {
      const alignment = alignTake(beats, fixture.takes[take], { language: "th" });
      const report = alignment.beats.map((beat) => `${beat.status} ${beat.coverage}`);

      expect(
        alignment.beats.map((beat) => beat.status),
        `beat statuses and coverages: ${report.join(", ")}`,
      ).toEqual(fixture.baseline[take]);
    });
  }

  it("covers Take B beat 3 (zero-based) with at least 0.95", () => {
    const alignment = alignTake(beats, fixture.takes.b, { language: "th" });
    const report = alignment.beats.map((beat) => `${beat.status} ${beat.coverage}`);

    expect(
      alignment.beats[3]?.coverage,
      `beat coverages: ${report.join(", ")}`,
    ).toBeGreaterThanOrEqual(0.95);
  });
});
