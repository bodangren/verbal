import { describe, expect, it } from "vitest";
import {
  advanceWords,
  clampFontSize,
  clampWpm,
  lineForWord,
  pixelsForOffset,
  steppedPixelsForOffset,
  wordsPerSecond,
} from "./prompter-clock";

describe("prompter clock", () => {
  it("maps word offsets through measured beat layouts", () => {
    const layout = [
      { wordCount: 5, top: 0, height: 80 },
      { wordCount: 4, top: 100, height: 120 },
    ];

    expect(pixelsForOffset(5, layout, 40)).toBe(100);
    expect(pixelsForOffset(7, layout, 40)).toBe(160);
    expect(pixelsForOffset(5, [{ wordCount: 5, top: 0, height: 0 }], 40)).toBe(40);
  });
  it("steps by whole lines inside a beat but lands exactly on a beat start", () => {
    const layout = [
      { wordCount: 5, top: 0, height: 80 },
      { wordCount: 4, top: 100, height: 120 },
    ];

    expect(steppedPixelsForOffset(5, layout, 40, 56)).toBe(100);
    expect(steppedPixelsForOffset(7, layout, 40, 56)).toBe(156);
    expect(steppedPixelsForOffset(2, layout, 40, 56)).toBe(0);
    expect(steppedPixelsForOffset(5, [{ wordCount: 5, top: 0, height: 0 }], 40, 56)).toBe(40);
  });

  it("converts words per minute", () => {
    expect(wordsPerSecond(150)).toBeCloseTo(2.5);
    expect(wordsPerSecond(0)).toBe(0);
    expect(wordsPerSecond(-10)).toBe(0);
    expect(wordsPerSecond(Number.NaN)).toBe(0);
  });

  it("advances by words over time", () => {
    expect(advanceWords(0, 150, 2)).toBeCloseTo(5);
    expect(advanceWords(10, 60, 1)).toBeCloseTo(11);
    expect(advanceWords(10, 60, -1)).toBe(10);
  });

  it("maps words to lines", () => {
    expect(lineForWord(0, 8)).toBe(0);
    expect(lineForWord(8, 8)).toBe(1);
    expect(lineForWord(15, 8)).toBe(1);
    expect(lineForWord(10, 0)).toBe(0);
  });

  it("clamps speed and size", () => {
    expect(clampWpm(10)).toBe(60);
    expect(clampWpm(1000)).toBe(300);
    expect(clampFontSize(10)).toBe(24);
    expect(clampFontSize(200)).toBe(96);
  });
});
