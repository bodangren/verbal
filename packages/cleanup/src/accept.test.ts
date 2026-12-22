import { describe, expect, it } from "vitest";
import {
  DEFAULT_ACCEPTANCE,
  categoryCheckState,
  checkedRows,
  confidenceWord,
  isEligible,
  resolveAccepted,
  retuneAggressiveness,
  toggleCategory,
  toggleCategoryIds,
  toggleProposal,
  toggleRowId,
  withAggressiveness,
} from "./accept";
import type { CleanupProposal, ProposalCategory } from "./types";

function proposal(
  id: string,
  category: ProposalCategory,
  confidence: number,
): CleanupProposal {
  return {
    id,
    category,
    fromIndex: 0,
    toIndex: 0,
    confidence,
    reason: id,
    cover: "punch-in",
  };
}

const PROPOSALS = [
  proposal("a", "filler", 0.9),
  proposal("b", "filler", 0.6),
  proposal("c", "dead-air", 0.95),
];

describe("resolveAccepted", () => {
  it("accepts nothing by default", () => {
    expect(resolveAccepted(PROPOSALS, DEFAULT_ACCEPTANCE)).toEqual([]);
  });

  it("accepts a whole category", () => {
    const acceptance = { ...DEFAULT_ACCEPTANCE, categories: ["filler" as ProposalCategory] };

    expect(resolveAccepted(PROPOSALS, acceptance).map((entry) => entry.id)).toEqual(["a", "b"]);
  });

  it("accepts an individual proposal", () => {
    const acceptance = { ...DEFAULT_ACCEPTANCE, ids: ["c"] };

    expect(resolveAccepted(PROPOSALS, acceptance).map((entry) => entry.id)).toEqual(["c"]);
  });

  it("applies aggressiveness as a confidence threshold", () => {
    const categories = ["filler" as ProposalCategory];

    expect(
      resolveAccepted(PROPOSALS, { categories, ids: [], aggressiveness: 0.2 }).map(
        (entry) => entry.id,
      ),
    ).toEqual(["a"]);

    expect(
      resolveAccepted(PROPOSALS, { categories, ids: [], aggressiveness: 0.6 }).map(
        (entry) => entry.id,
      ),
    ).toEqual(["a", "b"]);
  });

  it("clamps aggressiveness to 0..1", () => {
    expect(withAggressiveness(DEFAULT_ACCEPTANCE, -1).aggressiveness).toBe(0);
    expect(withAggressiveness(DEFAULT_ACCEPTANCE, 4).aggressiveness).toBe(1);
  });
});

describe("confidenceWord", () => {
  it("is High from 0.9, Medium from 0.7 and Low below 0.7", () => {
    expect(confidenceWord(1)).toBe("High");
    expect(confidenceWord(0.95)).toBe("High");
    expect(confidenceWord(0.9)).toBe("High");
    expect(confidenceWord(0.89)).toBe("Medium");
    expect(confidenceWord(0.7)).toBe("Medium");
    expect(confidenceWord(0.69)).toBe("Low");
    expect(confidenceWord(0)).toBe("Low");
  });
});

describe("isEligible", () => {
  it("compares the confidence with the threshold of the aggressiveness", () => {
    const row = proposal("r", "filler", 0.5);

    expect(isEligible(row, 0.5)).toBe(true);
    expect(isEligible(row, 0.49)).toBe(false);
    expect(isEligible(proposal("r", "filler", 0.7), 0.3)).toBe(true);
    expect(isEligible(proposal("r", "filler", 0.69), 0.3)).toBe(false);
  });
});

/** Four rows in two categories: two clear the default 0.5 threshold, one clears 0.8. */
const ROWS = [
  proposal("a", "filler", 0.95),
  proposal("b", "filler", 0.6),
  proposal("c", "filler", 0.4),
  proposal("d", "stutter", 0.9),
];

describe("checked rows (F4)", () => {
  it("starts unchecked at the default aggressiveness", () => {
    expect(DEFAULT_ACCEPTANCE.ids).toEqual([]);
    expect(checkedRows(ROWS, DEFAULT_ACCEPTANCE)).toEqual([]);
    expect(categoryCheckState(DEFAULT_ACCEPTANCE, ROWS, "filler")).toBe("unchecked");
  });

  it("checks every eligible row of a category and never an ineligible one", () => {
    const next = toggleCategoryIds(DEFAULT_ACCEPTANCE, ROWS, "filler");

    expect([...next.ids].sort()).toEqual(["a", "b"]);
    expect(next.categories).toEqual([]);
    expect(categoryCheckState(next, ROWS, "filler")).toBe("checked");
    expect(categoryCheckState(next, ROWS, "stutter")).toBe("unchecked");
  });

  it("clears the eligible rows of a category when all of them are checked", () => {
    const all = toggleCategoryIds(DEFAULT_ACCEPTANCE, ROWS, "filler");

    expect(toggleCategoryIds(all, ROWS, "filler").ids).toEqual([]);
  });

  it("shows a mixed state for a partial choice and checks all eligible rows next", () => {
    const partial = toggleRowId(DEFAULT_ACCEPTANCE, ROWS, "b");

    expect(partial.ids).toEqual(["b"]);
    expect(categoryCheckState(partial, ROWS, "filler")).toBe("mixed");
    expect(toggleCategoryIds(partial, ROWS, "filler").ids.sort()).toEqual(["a", "b"]);
  });

  it("lets a user clear one row without touching the others", () => {
    const all = toggleCategoryIds(
      toggleCategoryIds(DEFAULT_ACCEPTANCE, ROWS, "filler"),
      ROWS,
      "stutter",
    );
    const cleared = toggleRowId(all, ROWS, "a");

    expect(cleared.ids.sort()).toEqual(["b", "d"]);
    expect(categoryCheckState(cleared, ROWS, "filler")).toBe("mixed");
    expect(categoryCheckState(cleared, ROWS, "stutter")).toBe("checked");
  });

  it("disables the category when no row is eligible and leaves the choice alone", () => {
    const strict = { ...DEFAULT_ACCEPTANCE, aggressiveness: 0 };

    expect(categoryCheckState(strict, ROWS, "filler")).toBe("disabled");
    expect(toggleCategoryIds(strict, ROWS, "filler")).toEqual(strict);
  });

  it("refuses to check a row below the threshold", () => {
    expect(toggleRowId(DEFAULT_ACCEPTANCE, ROWS, "c")).toEqual(DEFAULT_ACCEPTANCE);
    expect(toggleRowId(DEFAULT_ACCEPTANCE, ROWS, "missing")).toEqual(DEFAULT_ACCEPTANCE);
  });

  it("treats an ineligible row as outside the category state", () => {
    const next = toggleCategoryIds({ ...DEFAULT_ACCEPTANCE, aggressiveness: 0.2 }, ROWS, "filler");

    expect(next.ids).toEqual(["a"]);
    expect(categoryCheckState(next, ROWS, "filler")).toBe("checked");
  });

  it("drops ineligible and unknown ids on a slider change and never rechecks a row", () => {
    const checked = {
      ...DEFAULT_ACCEPTANCE,
      ids: ["a", "b", "d", "stale"],
    };

    const stricter = retuneAggressiveness(checked, ROWS, 0.2);
    expect(stricter.aggressiveness).toBe(0.2);
    expect([...stricter.ids].sort()).toEqual(["a", "d"]);

    const looser = retuneAggressiveness(stricter, ROWS, 0.7);
    expect(looser.aggressiveness).toBe(0.7);
    expect([...looser.ids].sort()).toEqual(["a", "d"]);
    expect(categoryCheckState(looser, ROWS, "filler")).toBe("mixed");
  });

  it("clamps the aggressiveness of a retune", () => {
    expect(retuneAggressiveness(DEFAULT_ACCEPTANCE, ROWS, 4).aggressiveness).toBe(1);
    expect(retuneAggressiveness(DEFAULT_ACCEPTANCE, ROWS, -1).aggressiveness).toBe(0);
  });

  it("removes only checked and eligible rows, in list order, and ignores categories", () => {
    const acceptance = {
      categories: ["filler" as ProposalCategory],
      ids: ["d", "c", "a"],
      aggressiveness: 0.5,
    };

    expect(checkedRows(ROWS, acceptance).map((row) => row.id)).toEqual(["a", "d"]);
  });

  it("keeps the legacy category helpers for other callers", () => {
    expect(resolveAccepted(ROWS, { ...DEFAULT_ACCEPTANCE, categories: ["stutter"] })).toEqual([
      ROWS[3],
    ]);
  });

  it("does not mutate its input", () => {
    const original = { ...DEFAULT_ACCEPTANCE, ids: ["a"] };
    const snapshot = JSON.parse(JSON.stringify(original)) as typeof original;

    toggleCategoryIds(original, ROWS, "filler");
    toggleRowId(original, ROWS, "b");
    retuneAggressiveness(original, ROWS, 0.1);

    expect(original).toEqual(snapshot);
  });
});

describe("toggles", () => {
  it("adds and removes a category", () => {
    const added = toggleCategory(DEFAULT_ACCEPTANCE, "filler");
    expect(added.categories).toEqual(["filler"]);

    expect(toggleCategory(added, "filler").categories).toEqual([]);
  });

  it("adds and removes a proposal id", () => {
    const added = toggleProposal(DEFAULT_ACCEPTANCE, "a");
    expect(added.ids).toEqual(["a"]);

    expect(toggleProposal(added, "a").ids).toEqual([]);
  });

  it("does not mutate the input", () => {
    const original = { ...DEFAULT_ACCEPTANCE };

    toggleCategory(original, "filler");
    toggleProposal(original, "a");
    withAggressiveness(original, 0.9);

    expect(original).toEqual(DEFAULT_ACCEPTANCE);
  });
});
