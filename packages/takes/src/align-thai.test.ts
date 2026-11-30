import { describe, expect, it } from "vitest";
import { alignScriptTokens, alignTake } from "./align";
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

describe("alignScriptTokens with Thai", () => {
  const take = fixture.takes.b;
  const mapped = alignScriptTokens(beats, take, { language: "th" });

  it("counts token indexes from zero on a real S1 beat", () => {
    expect(mapped[0]?.map((step) => step.tokenIndex)).toEqual([
      0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12,
    ]);
  });

  it("gives each occurrence of the repeat mark in a real S1 beat its own step", () => {
    const wordIndexes = take.flatMap((word, index) => (word.text === "เล็ก" ? [index] : []));
    expect(wordIndexes).toHaveLength(2);

    const repeated = mapped[3]?.filter((step) => step.tokenIndex === 10 || step.tokenIndex === 11);
    expect(repeated?.map((step) => step.takeWordIds)).toEqual([
      [String(wordIndexes[0])],
      [String(wordIndexes[1])],
    ]);
    expect(repeated?.every((step) => step.matched)).toBe(true);
  });

  it("maps a stand-alone Thai repeat mark take word", () => {
    const map = alignScriptTokens([{ id: "b0", text: "ดีๆ" }], [
      { id: "d1", text: "ดี", start: 0, end: 0.5 },
      { id: "d2", text: "ๆ", start: 0.5, end: 1 },
    ], { language: "th" });

    expect(map[0]?.map((step) => [step.tokenIndex, step.takeWordIds[0], step.matched])).toEqual([
      [0, "d1", true],
      [1, "d2", true],
    ]);
  });
});
