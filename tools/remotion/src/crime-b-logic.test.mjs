import { describe, expect, it } from "vitest";
import {
  HOLD_RATIO,
  parseRedactions,
  revealEndFrame,
  revealSchedule,
  sceneLengthFrames,
  typedCharactersAt,
  wrapLine,
} from "./crime-b-logic.mjs";

describe("parseRedactions", () => {
  it("keeps plain text in order around a redaction", () => {
    expect(parseRedactions("Witness [[Thomas Reyes]] states he saw a woman.")).toEqual([
      { text: "Witness ", redacted: false },
      { text: "Thomas Reyes", redacted: true },
      { text: " states he saw a woman.", redacted: false },
    ]);
  });

  it("accepts several redactions on one line", () => {
    const segments = parseRedactions("On [[Nov 2, 1998]] he saw [[no one]].");
    expect(segments.filter((segment) => segment.redacted).map((segment) => segment.text)).toEqual([
      "Nov 2, 1998",
      "no one",
    ]);
    expect(segments.at(-1)).toEqual({ text: ".", redacted: false });
  });

  it("returns one plain segment when no marker is present", () => {
    expect(parseRedactions("Recovered funds: none.")).toEqual([
      { text: "Recovered funds: none.", redacted: false },
    ]);
  });

  it("keeps an unmatched marker visible as plain text", () => {
    expect(parseRedactions("Name: [[Reyes")).toEqual([{ text: "Name: [[Reyes", redacted: false }]);
    expect(parseRedactions("")).toEqual([]);
  });
});

describe("revealSchedule", () => {
  it("returns no frames for no items", () => {
    expect(revealSchedule(0, 6, 10)).toEqual([]);
  });

  it("ends by seventy percent of the scene at four seconds", () => {
    const total = sceneLengthFrames(4, 10);
    const frames = revealSchedule(5, 4, 10);
    expect(frames).toHaveLength(5);
    expect(frames.at(-1)).toBeLessThanOrEqual(revealEndFrame(4, 10, HOLD_RATIO));
    expect(revealEndFrame(4, 10, HOLD_RATIO)).toBe(Math.round(total * 0.7));
  });

  it("spreads items monotonically across a twelve second scene", () => {
    const frames = revealSchedule(7, 12, 10);
    expect(frames).toHaveLength(7);
    expect(frames.every((frame, index) => index === 0 || frame >= frames[index - 1])).toBe(true);
    expect(frames[0]).toBeLessThan(frames.at(-1));
    expect(frames.at(-1)).toBeLessThanOrEqual(Math.round(12 * 10 * HOLD_RATIO));
  });

  it("honours a later start ratio for redaction bars", () => {
    const lines = revealSchedule(4, 6, 10, 0.05, 0.34);
    const bars = revealSchedule(5, 6, 10, 0.36, 0.56);
    expect(bars[0]).toBeGreaterThan(lines.at(-1));
    expect(bars.at(-1)).toBeLessThan(revealEndFrame(6, 10));
  });

  it("starts a single item at the requested share", () => {
    expect(revealSchedule(1, 6, 10, 0.1)).toEqual([6]);
  });
});

describe("wrapLine", () => {
  it("keeps a line that already fits", () => {
    expect(wrapLine("To the Port Ellery Police:", 34)).toEqual(["To the Port Ellery Police:"]);
  });

  it("breaks at a word boundary and keeps every character", () => {
    const rows = wrapLine("You were looking for the wrong woman.", 34);
    expect(rows).toEqual(["You were looking for the wrong", "woman."]);
    expect(rows.join(" ")).toBe("You were looking for the wrong woman.");
  });

  it("cuts a word that is longer than the limit", () => {
    expect(wrapLine("ABCDEFGH", 3)).toEqual(["ABC", "DEF", "GH"]);
  });

  it("keeps an empty line as one row", () => {
    expect(wrapLine("", 10)).toEqual([""]);
  });
});

describe("typedCharactersAt", () => {
  it("types nothing before the start frame", () => {
    expect(typedCharactersAt(3, "HELLO", 5, 20)).toBe(0);
  });

  it("counts whole characters during typing", () => {
    expect(typedCharactersAt(5, "HELLO", 5, 15)).toBe(0);
    expect(typedCharactersAt(10, "HELLO", 5, 15)).toBe(2);
    expect(typedCharactersAt(14, "HELLO", 5, 15)).toBe(4);
  });

  it("shows the full text at and after the end frame", () => {
    expect(typedCharactersAt(15, "HELLO", 5, 15)).toBe(5);
    expect(typedCharactersAt(40, "HELLO", 5, 15)).toBe(5);
  });

  it("handles empty text and a zero-length window", () => {
    expect(typedCharactersAt(10, "", 5, 15)).toBe(0);
    expect(typedCharactersAt(10, "HELLO", 5, 5)).toBe(5);
  });
});
