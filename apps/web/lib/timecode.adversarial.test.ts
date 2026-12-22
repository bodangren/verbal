// Adversarial tests for the Phase 1 timecode format (spec FR1: "Round once to
// the nearest centisecond, with ties up. Carry into minutes and hours. Let
// hours exceed 99.").
//
// The oracle below works in whole microseconds with BigInt, so it does not
// repeat the float arithmetic of apps/web/lib/timecode.ts. Every reachable
// time in the app is a whole microsecond (packages/sequence/src/time.ts rounds
// every time to microseconds), so the oracle covers the whole reachable
// domain.
import { describe, expect, it } from "vitest";
import { formatTimecode } from "./timecode";

const MICROSECONDS = 1_000_000n;
const CENTISECOND = 10_000n;

/** Pads a non-negative BigInt to at least two digits. */
function pad(value: bigint): string {
  return value.toString().padStart(2, "0");
}

/**
 * The reference clock: rounds whole microseconds to the nearest centisecond
 * with ties up, then splits the centiseconds into hours, minutes, seconds and
 * centiseconds. The hour field is not capped.
 */
function reference(microseconds: bigint): string {
  let centiseconds = (microseconds + CENTISECOND / 2n) / CENTISECOND;
  const fraction = centiseconds % 100n;
  centiseconds /= 100n;
  const seconds = centiseconds % 60n;
  centiseconds /= 60n;
  const minutes = centiseconds % 60n;
  centiseconds /= 60n;
  const hours = centiseconds;
  return `${pad(hours)}:${pad(minutes)}:${pad(seconds)}.${pad(fraction)}`;
}

/** Whole microseconds as a float seconds value, the shape the app passes. */
function secondsOf(microseconds: bigint): number {
  return Number(microseconds) / 1_000_000;
}

describe("formatTimecode against a whole-microsecond oracle", () => {
  it.each([
    ["zero", 0n],
    ["one microsecond", 1n],
    ["just below a tie", 4_999n],
    ["exactly a tie", 5_000n],
    ["just above a tie", 5_001n],
    ["one centisecond", 10_000n],
    ["the last microsecond of a centisecond", 19_999n],
    ["the next tie", 15_000n],
    ["just below the minute tie", 59_994_999n],
    ["exactly the minute tie", 59_995_000n],
    ["just above the minute tie", 59_995_001n],
    ["just below the hour tie", 3_599_994_999n],
    ["exactly the hour tie", 3_599_995_000n],
    ["just above the hour tie", 3_599_995_001n],
    ["exactly one hundred hours", 360_000_000_000n],
    ["just below one hundred hours", 359_999_999_999n],
    ["one thousand hours", 3_600_000_000_000n],
    ["a long take", 443_045_678_901n],
  ])("formats %s the same way as the oracle", (_label, microseconds) => {
    expect(formatTimecode(secondsOf(microseconds))).toBe(reference(microseconds));
  });

  it("rounds every whole second of a minute up at the tie", () => {
    for (let second = 0; second < 60; second += 1) {
      const tie = BigInt(second) * MICROSECONDS + 5_000n;
      expect(formatTimecode(secondsOf(tie))).toBe(reference(tie));
      const below = tie - 1n;
      expect(formatTimecode(secondsOf(below))).toBe(reference(below));
    }
  });

  it("keeps the hour field above ninety-nine", () => {
    expect(formatTimecode(secondsOf(360_000_000_000n))).toBe("100:00:00.00");
    expect(formatTimecode(secondsOf(3_600_000_000_000n))).toBe("1000:00:00.00");
    // One microsecond below the hundredth hour still rounds up to it.
    expect(formatTimecode(secondsOf(359_999_999_999n))).toBe("100:00:00.00");
    expect(formatTimecode(secondsOf(359_999_994_999n))).toBe("99:59:59.99");
  });

  it("writes a clock with two digits in every field except long hours", () => {
    expect(formatTimecode(secondsOf(0n))).toMatch(/^\d{2}:\d{2}:\d{2}\.\d{2}$/);
    expect(formatTimecode(secondsOf(3_600_000_000_000n))).toMatch(/^\d+:\d{2}:\d{2}\.\d{2}$/);
  });
});
