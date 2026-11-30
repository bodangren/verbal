import { describe, expect, it } from "vitest";
import {
  HOLD_RATIO,
  cueLine,
  cueLines,
  cueSchedule,
  fitRows,
  fitWrappedText,
  normalizeEvidenceBoardProps,
  normalizeMapPinProps,
  normalizeRedactedDocumentProps,
  normalizeTypewriterLetterProps,
  parseRedactions,
  pinDropFrame,
  revealEndFrame,
  revealSchedule,
  sceneLengthFrames,
  toCueSeconds,
  toPositive,
  toText,
  typedCharactersAt,
  typingSchedule,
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

describe("suppressed pin cue (B02)", () => {
  it("keeps the default drop when no cue is present", () => {
    expect(pinDropFrame(null, false, 100, 10)).toBe(20);
  });

  it("returns no drop frame when the pin cue was suppressed", () => {
    expect(pinDropFrame(2, true, 100, 10)).toBeNull();
  });

  it("accepts the marker in the map pin normalizer", () => {
    expect(normalizeMapPinProps({ pinCueSuppressed: true }).pinCueSuppressed).toBe(true);
    expect(normalizeMapPinProps({}).pinCueSuppressed).toBeUndefined();
  });
});

describe("prop normalisers", () => {
  it("converts text and numeric props safely", () => {
    expect(toText(null)).toBe("");
    expect(toText(3)).toBe("3");
    expect(toPositive("abc", 30)).toBe(30);
    expect(toPositive(0, 30)).toBe(30);
    expect(toPositive("24", 30)).toBe(24);
  });

  it("drops null cards and fills missing card fields", () => {
    expect(normalizeEvidenceBoardProps({ cards: [null, { icon: "nope" }] })).toEqual({
      title: "",
      cards: [{ label: "", caption: "", icon: "nope", cueSeconds: null }],
    });
    expect(normalizeEvidenceBoardProps(null).cards).toEqual([]);
  });

  it("converts mixed redacted lines", () => {
    expect(normalizeRedactedDocumentProps({ title: null, lines: [null, 5, "a [[b"] })).toEqual({
      title: "",
      lines: [
        { text: "", cueSeconds: null },
        { text: "5", cueSeconds: null },
        { text: "a [[b", cueSeconds: null },
      ],
    });
  });

  it("converts cued and uncued text lines", () => {
    expect(cueLine("plain")).toEqual({ text: "plain", cueSeconds: null });
    expect(cueLine({ text: 5, cueSeconds: 2.5 })).toEqual({ text: "5", cueSeconds: 2.5 });
    expect(cueLines(null)).toEqual([]);
  });

  it("normalises map and letter props with cues", () => {
    expect(normalizeMapPinProps({ location: null, pinCue: { cueSeconds: 2 } })).toMatchObject({
      location: "",
      pinCueSeconds: 2,
    });
    expect(normalizeTypewriterLetterProps({ lines: [null, 5] }).lines.map((line) => line.text)).toEqual([
      "",
      "5",
    ]);
    expect(normalizeTypewriterLetterProps({ lines: null }).lines).toEqual([]);
  });
});

describe("cue timing", () => {
  it("clamps a cue into the first 92 percent of the scene", () => {
    expect(toCueSeconds(14, 20)).toBe(14);
    expect(toCueSeconds(30, 20)).toBe(18.4);
    expect(toCueSeconds(-4, 20)).toBe(0);
    expect(toCueSeconds(null, 20)).toBeNull();
  });

  it("places cued items on their cue frames in a twenty second scene", () => {
    expect(cueSchedule([2, 8, 14], 20, 2)).toEqual([4, 16, 28]);
  });

  it("places uncued items halfway between neighbours and keeps order", () => {
    const frames = cueSchedule([2, null, 14, null], 20, 2);
    expect(frames[1]).toBe(16);
    expect(frames[3]).toBeGreaterThan(frames[2]);
    expect(frames.every((frame, index) => index === 0 || frame >= frames[index - 1])).toBe(true);
  });

  it("falls back to the even schedule without cues", () => {
    expect(cueSchedule([null, null, null], 20, 2)).toEqual(revealSchedule(3, 20, 2));
  });

  it("fits cued typing before the next cue", () => {
    const lines = cueLines([{ text: "first", cueSeconds: 2 }, { text: "second", cueSeconds: 8 }]);
    const windows = typingSchedule(lines, 20, 2);
    expect(windows[0].startFrame).toBe(4);
    expect(windows[0].endFrame).toBeLessThan(windows[1].startFrame);
    expect(windows[1].endFrame).toBeLessThanOrEqual(Math.floor(20 * 2 * 0.88));
  });
});

describe("fit helpers", () => {
  it("fits wrapped text into the row limit", () => {
    const result = fitWrappedText("word ".repeat(8), 240, 40, 30, 2);
    expect(result.rows.length).toBeLessThanOrEqual(2);
    expect(result.size).toBeLessThan(40);
  });

  it("shrinks a long block until it fits the height", () => {
    const lines = Array.from({ length: 4 }, () => "A long line of evidence text about the harbor.");
    const result = fitRows(lines, 400, 260, 42, 20);
    expect(result.height).toBeLessThanOrEqual(260);
    expect(result.size).toBeLessThan(42);
    expect(result.rows).toHaveLength(4);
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
