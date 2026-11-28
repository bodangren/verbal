import { describe, expect, it } from "vitest";
import { TITLE_BASE_SIZE, safeInset, titleFontSize } from "./layout.mjs";

describe("safeInset", () => {
  it("keeps about 7 percent of the width clear on each side", () => {
    expect(safeInset(1280)).toBe(90);
    expect(safeInset(1920)).toBe(134);
  });
});

describe("titleFontSize", () => {
  it("keeps the base size for a short title", () => {
    expect(titleFontSize("Verbal", 1280)).toBe(TITLE_BASE_SIZE);
  });

  it("keeps the base size for a title that wraps to two lines", () => {
    expect(titleFontSize("If you cannot hide the weight", 1280)).toBe(TITLE_BASE_SIZE);
  });

  it("steps down for a long title, and the step stays above the floor", () => {
    const size = titleFontSize("word ".repeat(16).trim(), 1280);

    expect(size).toBeLessThan(TITLE_BASE_SIZE);
    expect(size).toBeGreaterThan(TITLE_BASE_SIZE / 2);
  });

  it("never goes below half the base size", () => {
    expect(titleFontSize("x".repeat(2000), 1280)).toBe(TITLE_BASE_SIZE / 2);
  });
});
