import { describe, expect, it } from "vitest";
import {
  blinkOn,
  cameraIndexAt,
  channelOffset,
  condensedFontSize,
  countUpValue,
  easeOutCubic,
  flickerAlpha,
  formatThousands,
  glowPulse,
  revealWindows,
  shareWindow,
  sliceJitter,
  timelineCameraOffset,
  timelineSlot,
  typedCharCount,
  windowProgress,
} from "./crime-a-logic.mjs";

const SCENE_FRAMES = [40, 60, 120, 150];

describe("shareWindow", () => {
  it("never ends past the reveal end share", () => {
    expect(shareWindow(100, 0.1, 0.9)).toEqual({ start: 10, end: 70 });
  });
});

describe("revealWindows", () => {
  it("returns no windows for zero items", () => {
    expect(revealWindows(0, 40)).toEqual([]);
  });

  for (const frames of SCENE_FRAMES) {
    for (const count of [1, 4, 10, 12]) {
      it(`spreads ${count} items over ${frames} frames and ends by 70 percent`, () => {
        const windows = revealWindows(count, frames);

        expect(windows).toHaveLength(count);
        expect(windows[0].start).toBeGreaterThanOrEqual(0);
        expect(windows[count - 1].end).toBeLessThanOrEqual(Math.round(frames * 0.7));
        for (let i = 0; i < count; i += 1) {
          expect(windows[i].end).toBeGreaterThanOrEqual(windows[i].start);
          if (i > 0) {
            expect(windows[i].start).toBeGreaterThanOrEqual(windows[i - 1].start);
          }
        }
      });
    }
  }

  it("starts each item in its own slot for four items over 12 seconds at 10 fps", () => {
    const starts = revealWindows(4, 120).map((window) => window.start);

    expect(starts).toEqual([10, 26, 41, 57]);
  });
});

describe("windowProgress and easeOutCubic", () => {
  const window = { start: 10, end: 20 };

  it("is 0 before the window and 1 after it", () => {
    expect(windowProgress(5, window)).toBe(0);
    expect(windowProgress(25, window)).toBe(1);
  });

  it("is linear inside the window", () => {
    expect(windowProgress(15, window)).toBe(0.5);
  });

  it("jumps at the end of a window with no length", () => {
    expect(windowProgress(9, { start: 10, end: 10 })).toBe(0);
    expect(windowProgress(10, { start: 10, end: 10 })).toBe(1);
  });

  it("eases out: halfway through the ease is past halfway", () => {
    expect(easeOutCubic(0)).toBe(0);
    expect(easeOutCubic(1)).toBe(1);
    expect(easeOutCubic(0.5)).toBeGreaterThan(0.5);
  });
});

describe("typedCharCount", () => {
  const window = { start: 10, end: 20 };

  it("shows no characters before the window and all after it", () => {
    expect(typedCharCount(9, window, 10)).toBe(0);
    expect(typedCharCount(20, window, 10)).toBe(10);
  });

  it("types one character per frame across an even window", () => {
    expect(typedCharCount(12, window, 10)).toBe(2);
    expect(typedCharCount(15, window, 10)).toBe(5);
  });

  it("never shows more characters than the text holds", () => {
    expect(typedCharCount(99, window, 3)).toBe(3);
  });
});

describe("countUpValue", () => {
  const window = { start: 4, end: 24 };

  it("starts at 0 and lands on the target", () => {
    expect(countUpValue(0, window, 2400000)).toBe(0);
    expect(countUpValue(24, window, 2400000)).toBe(2400000);
  });

  it("never falls while it counts up", () => {
    let previous = -1;
    for (let frame = 0; frame <= 30; frame += 1) {
      const value = countUpValue(frame, window, 2400000);
      expect(value).toBeGreaterThanOrEqual(previous);
      previous = value;
    }
  });

  it("is past halfway at the middle of the window (ease-out)", () => {
    expect(countUpValue(14, window, 100)).toBeGreaterThan(50);
  });
});

describe("formatThousands", () => {
  it("groups every three digits", () => {
    expect(formatThousands(2400000)).toBe("2,400,000");
    expect(formatThousands(1000)).toBe("1,000");
    expect(formatThousands(999)).toBe("999");
    expect(formatThousands(0)).toBe("0");
  });

  it("keeps the sign of a negative value", () => {
    expect(formatThousands(-1234)).toBe("-1,234");
  });

  it("rounds to a whole number", () => {
    expect(formatThousands(12.6)).toBe("13");
  });

  it("returns 0 for a value that is not finite", () => {
    expect(formatThousands(Number.NaN)).toBe("0");
    expect(formatThousands(Number.POSITIVE_INFINITY)).toBe("0");
  });
});

describe("blinkOn", () => {
  it("is on for the first half of each second at 10 fps", () => {
    expect(blinkOn(0, 10)).toBe(true);
    expect(blinkOn(4, 10)).toBe(true);
    expect(blinkOn(5, 10)).toBe(false);
    expect(blinkOn(10, 10)).toBe(true);
  });
});

describe("glowPulse", () => {
  it("is 0 before the landed frame", () => {
    expect(glowPulse(9, 10, 10)).toBe(0);
  });

  it("stays between 0 and 1 after it", () => {
    for (let frame = 10; frame < 200; frame += 1) {
      const value = glowPulse(frame, 10, 10);
      expect(value).toBeGreaterThanOrEqual(0);
      expect(value).toBeLessThanOrEqual(1);
    }
  });
});

describe("flickerAlpha", () => {
  it("dips for one frame and dims the frame after", () => {
    expect(flickerAlpha(8, 10, 0.9)).toBe(1);
    expect(flickerAlpha(9, 10, 0.9)).toBe(0.35);
    expect(flickerAlpha(10, 10, 0.9)).toBe(0.7);
    expect(flickerAlpha(11, 10, 0.9)).toBe(1);
  });
});

describe("channelOffset", () => {
  it("starts at the maximum and settles to 0", () => {
    expect(channelOffset(0, 5, 16)).toBe(16);
    expect(channelOffset(5, 5, 16)).toBe(0);
    expect(channelOffset(9, 5, 16)).toBe(0);
  });

  it("falls as the channels settle", () => {
    expect(channelOffset(2, 5, 16)).toBeLessThan(channelOffset(1, 5, 16));
  });
});

describe("sliceJitter", () => {
  it("is 0 after the glitch", () => {
    expect(sliceJitter(5, 5, 0, 30)).toBe(0);
  });

  it("stays within the amplitude during the glitch", () => {
    for (let frame = 0; frame < 5; frame += 1) {
      for (let index = 0; index < 5; index += 1) {
        const value = sliceJitter(frame, 5, index, 30);
        expect(Math.abs(value)).toBeLessThanOrEqual(30);
      }
    }
  });

  it("is deterministic for the same frame and slice", () => {
    expect(sliceJitter(2, 5, 1, 30)).toBe(sliceJitter(2, 5, 1, 30));
  });
});

describe("condensedFontSize", () => {
  it("keeps the base size for a short run", () => {
    expect(condensedFontSize("UNSOLVED", 1651, 230)).toBe(230);
  });

  it("fits a run just above the floor inside the usable width on one line", () => {
    const text = "MIRIAM VANCE";
    const size = condensedFontSize(text, 1651, 340, 1);

    expect(size).toBeLessThan(340);
    expect(size * 0.46 * text.length).toBeLessThanOrEqual(1651 + 1);
  });

  it("never goes below 40 percent of the base size", () => {
    expect(condensedFontSize("x".repeat(3000), 1100, 200)).toBe(80);
  });
});

describe("timelineSlot and timelineCameraOffset", () => {
  const view = 1651;

  it("shares the width between at most three events", () => {
    expect(timelineSlot(2, view)).toBeCloseTo(view / 2);
    expect(timelineSlot(4, view)).toBeCloseTo(view / 3);
    expect(timelineSlot(0, view)).toBe(view);
  });

  it("does not pan when every event fits", () => {
    const slot = timelineSlot(3, view);
    for (let index = 0; index < 3; index += 1) {
      expect(timelineCameraOffset(index, 3, slot, view)).toBe(0);
    }
  });

  it("keeps every event in view while it pans", () => {
    for (let count = 4; count <= 8; count += 1) {
      const slot = timelineSlot(count, view);
      for (let index = 0; index < count; index += 1) {
        const offset = timelineCameraOffset(index, count, slot, view);
        const x = slot * (index + 0.5) - offset;
        expect(offset).toBeGreaterThanOrEqual(0);
        expect(x).toBeGreaterThanOrEqual(0);
        expect(x).toBeLessThanOrEqual(view);
      }
    }
  });

  it("never pans past the end of the timeline", () => {
    const slot = timelineSlot(4, view);
    expect(timelineCameraOffset(3, 4, slot, view)).toBeCloseTo(4 * slot - view);
  });
});

describe("cameraIndexAt", () => {
  const windows = [
    { start: 10, end: 14 },
    { start: 20, end: 24 },
    { start: 30, end: 34 },
  ];

  it("stays on the first event before the next window opens", () => {
    expect(cameraIndexAt(5, windows)).toBe(0);
    expect(cameraIndexAt(17, windows)).toBe(0);
  });

  it("moves to the next event during its window and holds there", () => {
    expect(cameraIndexAt(20, windows)).toBe(0);
    expect(cameraIndexAt(24, windows)).toBe(1);
    expect(cameraIndexAt(30, windows)).toBe(1);
    expect(cameraIndexAt(34, windows)).toBe(2);
  });

  it("returns 0 with no windows", () => {
    expect(cameraIndexAt(50, [])).toBe(0);
  });
});
