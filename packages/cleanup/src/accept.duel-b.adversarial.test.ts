// Duel B adversarial tests for the aggressiveness threshold (spec FR3 F4):
// "Use confidence >= thresholdFor(aggressiveness) for eligibility." and
// "Use High from 0.9, Medium from 0.7 and Low below 0.7. Show the slider as a
// percentage." Every slider step must agree with exact decimal arithmetic:
// a row at confidence j/20 is eligible at aggressiveness k/20 exactly when
// j >= 20 - k. Floating point noise must never move a boundary.
import { describe, expect, it } from "vitest";
import {
  categoryCheckState,
  checkedRows,
  confidenceWord,
  isEligible,
  retuneAggressiveness,
  thresholdFor,
  toggleCategoryIds,
  toggleRowId,
} from "./accept";
import type { Acceptance, CleanupProposal } from "./types";

const STEPS = Array.from({ length: 21 }, (_, index) => index);

/** The values a slider at step k can hand over, in the ways a browser or a loop forms them. */
function sliderValues(step: number): number[] {
  return [
    step / 20,
    Number(String(step * 5 / 100)),
    Number((step * 0.05).toFixed(2)),
    step * 0.05,
    1 - (20 - step) / 20,
  ];
}

/** The confidences a detector can emit at step j, formed in different ways. */
function confidenceValues(step: number): number[] {
  return [step / 20, Number((step * 0.05).toFixed(2)), Number(String(step * 5 / 100))];
}

function proposal(id: string, confidence: number, category: CleanupProposal["category"] = "filler"): CleanupProposal {
  return { id, category, fromIndex: 0, toIndex: 0, confidence, reason: id, cover: "punch-in" };
}

describe("threshold boundaries at every slider step", () => {
  it.each(STEPS)("agrees with decimal arithmetic at aggressiveness step %i/20", (k) => {
    for (const aggressiveness of sliderValues(k)) {
      for (const j of STEPS) {
        for (const confidence of confidenceValues(j)) {
          const expected = j >= 20 - k;
          expect(
            isEligible(proposal("x", confidence), aggressiveness),
            `confidence ${confidence} (${j}/20) at aggressiveness ${aggressiveness} (${k}/20)`,
          ).toBe(expected);
        }
      }
    }
  });

  it("keeps the detector's three confidences eligible exactly at their displayed percentage", () => {
    // The detector emits 0.95, 0.9 and 0.8 (packages/cleanup/src/detect.ts).
    for (const [confidence, minimum] of [[0.95, 5], [0.9, 10], [0.8, 20]] as const) {
      for (const k of STEPS) {
        const percent = k * 5;
        expect(isEligible(proposal("d", confidence), percent / 100)).toBe(percent >= minimum);
      }
    }
  });

  it("never lets the rounded threshold leave [0, 1] or break monotonic order", () => {
    let previous = Number.POSITIVE_INFINITY;
    for (const k of STEPS) {
      const threshold = thresholdFor(k / 20);
      expect(threshold).toBeGreaterThanOrEqual(0);
      expect(threshold).toBeLessThanOrEqual(1);
      expect(threshold).toBeLessThanOrEqual(previous);
      previous = threshold;
    }
    expect(thresholdFor(-3)).toBe(1);
    expect(thresholdFor(9)).toBe(0);
  });
});

describe("confidence words and eligibility agree at their boundaries", () => {
  it("shows High exactly when a row is eligible at 10%, and Medium or High at 30%", () => {
    for (const j of STEPS) {
      const confidence = j / 20;
      const row = proposal("w", confidence);
      expect(confidenceWord(confidence) === "High").toBe(isEligible(row, 0.1));
      expect(confidenceWord(confidence) !== "Low").toBe(isEligible(row, 0.3));
    }
  });
});

describe("check state across slider moves (F4)", () => {
  const ROWS = [proposal("hi", 0.95), proposal("mid", 0.7), proposal("low", 0.3)];
  const start: Acceptance = { categories: [], ids: [], aggressiveness: 0.7 };

  it("treats a row exactly on the threshold as eligible and checkable", () => {
    // At 70% the threshold is 0.3, so the Low row at 0.3 is eligible.
    expect(categoryCheckState(start, ROWS, "filler")).toBe("unchecked");
    const checked = toggleRowId(start, ROWS, "low");
    expect(checkedRows(ROWS, checked).map((row) => row.id)).toEqual(["low"]);
    expect(categoryCheckState(checked, ROWS, "filler")).toBe("mixed");
  });

  it("drops a checked row when the slider moves past it and leaves it unchecked on return", () => {
    const checked = toggleCategoryIds(start, ROWS, "filler");
    expect(categoryCheckState(checked, ROWS, "filler")).toBe("checked");
    const tight = retuneAggressiveness(checked, ROWS, 0.3);
    expect(tight.ids).toEqual(["hi", "mid"]);
    const tighter = retuneAggressiveness(tight, ROWS, 0.1);
    expect(tighter.ids).toEqual(["hi"]);
    const back = retuneAggressiveness(tighter, ROWS, 0.7);
    expect(back.ids).toEqual(["hi"]);
    expect(categoryCheckState(back, ROWS, "filler")).toBe("mixed");
  });

  it("never checks a row below the threshold, even by id", () => {
    const tight: Acceptance = { categories: [], ids: [], aggressiveness: 0.1 };
    expect(toggleRowId(tight, ROWS, "low")).toBe(tight);
    expect(checkedRows(ROWS, { ...tight, ids: ["low", "hi"] }).map((row) => row.id)).toEqual(["hi"]);
  });
});
