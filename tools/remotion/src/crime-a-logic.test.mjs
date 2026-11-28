import { describe, expect, it } from "vitest";
import {
  blinkOn,
  caseFieldLayout,
  cameraIndexAt,
  channelOffset,
  condensedFontSize,
  countUpValue,
  easeOutCubic,
  flickerAlpha,
  formatThousands,
  glowPulse,
  normalizeCaseFileProps,
  normalizeCrimeTitleProps,
  normalizeStatCounterProps,
  normalizeTimelineProps,
  numberOr,
  objectItems,
  optionalText,
  revealWindows,
  shareWindow,
  sliceJitter,
  textOr,
  timelineCameraOffset,
  timelineColumns,
  timelineLabelLines,
  timelineSlot,
  typedCharCount,
  windowProgress,
  wrapLineCount,
} from "./crime-a-logic.mjs";

const SCENE_FRAMES = [40, 60, 120, 150];
const VIEW = 1651;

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
    expect(condensedFontSize("UNSOLVED", VIEW, 230)).toBe(230);
  });

  it("fits a run just above the floor inside the usable width on one line", () => {
    const text = "MIRIAM VANCE";
    const size = condensedFontSize(text, VIEW, 340, 1);

    expect(size).toBeLessThan(340);
    expect(size * 0.46 * text.length).toBeLessThanOrEqual(VIEW + 1);
  });

  it("never goes below 40 percent of the base size", () => {
    expect(condensedFontSize("x".repeat(3000), 1100, 200)).toBe(80);
  });
});

describe("wrapLineCount", () => {
  it("counts one line for an empty or short text", () => {
    expect(wrapLineCount("", 10)).toBe(1);
    expect(wrapLineCount("short", 10)).toBe(1);
  });

  it("wraps at whole words", () => {
    expect(wrapLineCount("The vault is empty", 10)).toBe(2);
    expect(wrapLineCount("The vault is empty", 18)).toBe(1);
  });

  it("splits a word longer than the line across lines", () => {
    expect(wrapLineCount("abcdefghijklmnopqrstuvwxy", 10)).toBe(3);
  });

  it("treats a limit under 1 as 1", () => {
    expect(wrapLineCount("ab cd", 0)).toBe(4);
  });
});

describe("timelineColumns, timelineSlot and timelineLabelLines", () => {
  it("shows every event of a timeline with up to five events", () => {
    for (let count = 1; count <= 5; count += 1) {
      expect(timelineColumns(count)).toBe(count);
      expect(timelineSlot(count, VIEW)).toBeCloseTo(VIEW / count);
    }
  });

  it("pans three events at a time from six events on", () => {
    expect(timelineColumns(6)).toBe(3);
    expect(timelineSlot(6, VIEW)).toBeCloseTo(VIEW / 3);
    expect(timelineColumns(0)).toBe(1);
  });

  it("takes the most lines of any label", () => {
    expect(timelineLabelLines(["Short", "A longer label that wraps"], 200, 34)).toBeGreaterThan(1);
    expect(timelineLabelLines(["Short"], 200, 34)).toBe(1);
    expect(timelineLabelLines([], 200, 34)).toBe(1);
  });
});

describe("timelineCameraOffset", () => {
  it("does not pan when every event fits", () => {
    const slot = timelineSlot(5, VIEW);
    for (let index = 0; index < 5; index += 1) {
      expect(timelineCameraOffset(index, 5, slot, VIEW)).toBe(0);
    }
  });

  it("keeps every event in view while it pans", () => {
    for (let count = 6; count <= 9; count += 1) {
      const slot = timelineSlot(count, VIEW);
      for (let index = 0; index < count; index += 1) {
        const offset = timelineCameraOffset(index, count, slot, VIEW);
        const x = slot * (index + 0.5) - offset;
        expect(offset).toBeGreaterThanOrEqual(0);
        expect(x).toBeGreaterThanOrEqual(0);
        expect(x).toBeLessThanOrEqual(VIEW);
      }
    }
  });

  it("never pans past the end of the timeline", () => {
    const slot = timelineSlot(6, VIEW);
    expect(timelineCameraOffset(5, 6, slot, VIEW)).toBeCloseTo(6 * slot - VIEW);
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

describe("caseFieldLayout", () => {
  const field = (value) => ({ label: "Label", value });
  const heightOf = (fields, columnWidth, sizes) => {
    const perLine = columnWidth / (sizes.valueSize * 0.6);
    return fields.reduce((sum, item, index) => {
      const lines = wrapLineCount(item.value, perLine);
      const block = sizes.labelSize * 1.25 + lines * sizes.valueSize * 1.25;
      return sum + block + (index < fields.length - 1 ? sizes.gap : 0);
    }, 0);
  };

  it("keeps the base value size when four short fields fit", () => {
    const fields = [field("41"), field("Head bookkeeper"), field("Never late"), field("Missing")];
    const sizes = caseFieldLayout(fields, 700, 600, 40);

    expect(sizes.valueSize).toBe(40);
    expect(sizes.labelSize).toBe(24);
    expect(sizes.gap).toBe(26);
  });

  it("steps the value size down until six fields fit the height", () => {
    const fields = Array.from({ length: 6 }, (_, index) => field(`Value number ${index} with words`));
    const sizes = caseFieldLayout(fields, 700, 330, 40);

    expect(sizes.valueSize).toBeLessThan(40);
    expect(heightOf(fields, 700, sizes)).toBeLessThanOrEqual(330);
  });

  it("makes a long value wrap inside the column and still fit", () => {
    const fields = [field("Never late. Never a sick day in nineteen years of service at the company.")];
    const sizes = caseFieldLayout(fields, 400, 260, 40);

    expect(sizes.valueSize).toBeLessThan(40);
    expect(heightOf(fields, 400, sizes)).toBeLessThanOrEqual(260);
  });

  it("never goes below half the base value size", () => {
    const fields = Array.from({ length: 6 }, () => field("x".repeat(200)));
    expect(caseFieldLayout(fields, 300, 10, 40).valueSize).toBe(20);
  });
});

describe("prop helpers", () => {
  it("reads text, and gives the fallback for a missing, null or object value", () => {
    expect(textOr("Age", "x")).toBe("Age");
    expect(textOr(42, "x")).toBe("42");
    expect(textOr(null, "x")).toBe("x");
    expect(textOr({}, "x")).toBe("x");
    expect(textOr(Number.NaN, "x")).toBe("x");
  });

  it("returns undefined for a blank or missing optional text", () => {
    expect(optionalText(null)).toBeUndefined();
    expect(optionalText("  ")).toBeUndefined();
    expect(optionalText("UNSOLVED")).toBe("UNSOLVED");
  });

  it("reads a finite number, a numeric string, or the fallback", () => {
    expect(numberOr(5, 0)).toBe(5);
    expect(numberOr("2400000", 0)).toBe(2400000);
    expect(numberOr("2,400,000", 0)).toBe(2400000);
    expect(numberOr("abc", 0)).toBe(0);
    expect(numberOr(Number.NaN, 7)).toBe(7);
    expect(numberOr("  ", 7)).toBe(7);
    expect(numberOr(null, 7)).toBe(7);
  });

  it("keeps only plain object items from a list", () => {
    expect(objectItems([null, 5, "x", [], { a: 1 }])).toEqual([{ a: 1 }]);
    expect(objectItems("nope")).toEqual([]);
    expect(objectItems(undefined)).toEqual([]);
  });
});

describe("normalizeCrimeTitleProps", () => {
  it("gives the defaults for missing props", () => {
    expect(normalizeCrimeTitleProps(undefined)).toEqual({ title: "UNTITLED CASE" });
    expect(normalizeCrimeTitleProps(null)).toEqual({ title: "UNTITLED CASE" });
  });

  it("drops a null kicker and a null stamp", () => {
    expect(normalizeCrimeTitleProps({ title: "X", kicker: null, stamp: null })).toEqual({ title: "X" });
  });

  it("reads a numeric title as text", () => {
    expect(normalizeCrimeTitleProps({ title: 42 }).title).toBe("42");
  });
});

describe("normalizeStatCounterProps", () => {
  it("reads a numeric string value", () => {
    expect(normalizeStatCounterProps({ value: "2400000" }).value).toBe(2400000);
  });

  it("gives 0 for a value that is not a number", () => {
    expect(normalizeStatCounterProps({ value: "abc" }).value).toBe(0);
    expect(normalizeStatCounterProps({ value: Number.NaN }).value).toBe(0);
  });

  it("gives empty text for a null label and drops a blank sublabel", () => {
    const normalized = normalizeStatCounterProps({ label: null, sublabel: "  " });

    expect(normalized.label).toBe("");
    expect(normalized.sublabel).toBeUndefined();
    expect(normalized.prefix).toBe("");
    expect(normalized.suffix).toBe("");
  });

  it("gives the defaults for missing props", () => {
    expect(normalizeStatCounterProps(undefined)).toEqual({ value: 0, prefix: "", suffix: "", label: "" });
  });
});

describe("normalizeCaseFileProps", () => {
  it("fills a missing value on a field", () => {
    expect(normalizeCaseFileProps({ fields: [{ label: "Age" }] }).fields).toEqual([{ label: "Age", value: "" }]);
  });

  it("drops non-object fields", () => {
    expect(normalizeCaseFileProps({ fields: [null, 5, "x", { label: "A", value: "B" }] }).fields).toEqual([
      { label: "A", value: "B" },
    ]);
  });

  it("gives the defaults for null and missing props", () => {
    expect(normalizeCaseFileProps({ title: null, fields: null, stamp: null })).toEqual({ title: "UNKNOWN", fields: [] });
    expect(normalizeCaseFileProps(null)).toEqual({ title: "UNKNOWN", fields: [] });
  });

  it("keeps the stamp and photo label when they are text", () => {
    const normalized = normalizeCaseFileProps({ title: "V", stamp: "MISSING", photoLabel: "M. V · 1997" });

    expect(normalized.stamp).toBe("MISSING");
    expect(normalized.photoLabel).toBe("M. V · 1997");
  });
});

describe("normalizeTimelineProps", () => {
  it("fills a missing label on an event", () => {
    expect(normalizeTimelineProps({ events: [{ time: "1:00" }] }).events).toEqual([{ time: "1:00", label: "" }]);
  });

  it("drops non-object events and events with no text", () => {
    expect(normalizeTimelineProps({ events: [{ time: "1:00" }, null, {}] }).events).toEqual([{ time: "1:00", label: "" }]);
  });

  it("gives no events and no title for a list that is not a list", () => {
    expect(normalizeTimelineProps({ events: "nope", title: null })).toEqual({ title: undefined, events: [] });
    expect(normalizeTimelineProps(undefined)).toEqual({ title: undefined, events: [] });
  });
});
