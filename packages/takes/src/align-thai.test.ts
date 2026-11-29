import { describe, expect, it } from "vitest";
import { alignTake } from "./align";
import { splitBeats } from "./beats";
import fixture from "./fixtures/thai-s1.json";

const beats = splitBeats(fixture.script);
const takeNames = ["a", "b", "c"] as const;

describe("alignTake with Thai", () => {
  for (const take of takeNames) {
    it(`matches the baseline statuses of take ${take}`, () => {
      const alignment = alignTake(beats, fixture.takes[take], {
        language: "th",
        checkNumbersAndNames: false,
      });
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

  for (const take of takeNames) {
    it(`matches the final statuses of take ${take}`, () => {
      const alignment = alignTake(beats, fixture.takes[take], { language: "th" });
      const report = alignment.beats.map(
        (beat) => `${beat.status} ${beat.coverage} ${beat.reasons?.join("+") ?? "-"}`,
      );

      expect(
        alignment.beats.map((beat) => beat.status),
        `beat statuses, coverages and reasons: ${report.join(", ")}`,
      ).toEqual(fixture.final[take]);
    });
  }

  it("marks Take A beat 5 (zero-based) bungled with a number reason", () => {
    const alignment = alignTake(beats, fixture.takes.a, { language: "th" });

    expect(alignment.beats[5]?.status).toBe("bungled");
    expect(alignment.beats[5]?.reasons).toEqual(["number"]);
  });

  it("gives no other beat a reason", () => {
    for (const take of takeNames) {
      const alignment = alignTake(beats, fixture.takes[take], { language: "th" });
      alignment.beats.forEach((beat, index) => {
        if (take === "a" && index === 5) {
          return;
        }

        expect(beat.reasons, `take ${take} beat ${index}`).toBeUndefined();
      });
    }
  });
});
