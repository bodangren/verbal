import { describe, expect, it } from "vitest";
import {
  cameraWindows,
  cueFrame,
  cueRevealFrame,
  cuedWindows,
  fitTitle,
  interpolateKeys,
  normalizeCaseFileProps,
  normalizeCrimeTitleProps,
  normalizeStatCounterProps,
  normalizeTimelineProps,
  revealWindows,
  statWindows,
  timelineLineKeys,
} from "./crime-a-logic.mjs";

const FPS = 10;
const LONG = 130;

describe("fitTitle", () => {
  it("keeps one line for a short title at the base size", () => {
    expect(fitTitle("UNSOLVED", 1651, 150)).toEqual({ size: 150, lines: 1 });
  });

  it("keeps one line when one line fits at 40 percent or more", () => {
    const fitted = fitTitle("MIRIAM VANCE", 643, 150);

    expect(fitted.lines).toBe(1);
    expect(fitted.size).toBeGreaterThanOrEqual(60);
    expect(fitted.size * 0.46 * 12).toBeLessThanOrEqual(643 + 1);
  });

  it("goes to two lines when one line would fall under 40 percent", () => {
    const text = "MIRIAM ELIZABETH VANCE-HALLOWAY";
    const fitted = fitTitle(text, 643, 150);

    expect(fitted.lines).toBe(2);
    expect(fitted.size).toBeGreaterThan(60);
    expect(fitted.size * 0.46 * text.length).toBeLessThanOrEqual(643 * 2 + 1);
  });

  it("never goes below 40 percent of the base size", () => {
    expect(fitTitle("x".repeat(300), 643, 150).size).toBe(60);
  });
});

describe("cueFrame", () => {
  it("lands a cue on its frame", () => {
    expect(cueFrame(1, FPS, LONG)).toBe(10);
    expect(cueFrame(4, FPS, LONG)).toBe(40);
    expect(cueFrame(7.5, FPS, LONG)).toBe(75);
  });

  it("clamps a cue into the scene, to 0.92 of the duration", () => {
    expect(cueFrame(99, FPS, LONG)).toBe(120);
    expect(cueFrame(-3, FPS, LONG)).toBe(0);
  });

  it("gives undefined for a cue that is not a number", () => {
    expect(cueFrame(undefined, FPS, LONG)).toBeUndefined();
    expect(cueFrame("soon", FPS, LONG)).toBeUndefined();
    expect(cueFrame(Number.NaN, FPS, LONG)).toBeUndefined();
  });
});

describe("suppressed stamp cue (B02)", () => {
  it("keeps the default reveal when no suppression marker is present", () => {
    expect(cueRevealFrame(undefined, false, FPS, LONG, 71)).toBe(71);
    expect(cueRevealFrame(1, undefined, FPS, LONG, 71)).toBe(10);
  });

  it("returns no reveal frame when the cue was suppressed", () => {
    expect(cueRevealFrame(1, true, FPS, LONG, 71)).toBeNull();
  });

  it("carries countCueSuppressed in the stat counter normalizer (A07 round 3)", () => {
    expect(normalizeStatCounterProps({ value: 1000, countCueSuppressed: true })).toMatchObject({
      value: 1000,
      countCueSuppressed: true,
    });
    expect(normalizeStatCounterProps({ value: 1000 }).countCueSuppressed).toBeUndefined();
  });

  it("accepts the marker in both stamp templates", () => {
    expect(normalizeCrimeTitleProps({ stampCueSuppressed: true }).stampCueSuppressed).toBe(true);
    expect(normalizeCaseFileProps({ stampCueSuppressed: true }).stampCueSuppressed).toBe(true);
    expect(normalizeCrimeTitleProps({}).stampCueSuppressed).toBeUndefined();
  });
});

describe("cuedWindows", () => {
  const fallback = revealWindows(4, LONG, 0.2, 0.6);

  it("keeps the even windows when no item has a cue", () => {
    expect(cuedWindows([undefined, undefined, undefined, undefined], LONG, FPS, fallback)).toBe(fallback);
  });

  it("starts each cued item on its cue", () => {
    const windows = cuedWindows([1, 4, 7.5, 11], LONG, FPS, fallback);

    expect(windows.map((window) => window.start)).toEqual([10, 40, 75, 110]);
  });

  it("ends each window before the next cue and by the cap", () => {
    const windows = cuedWindows([1, 4, 7.5, 11], LONG, FPS, fallback);

    expect(windows[0].end).toBe(22);
    expect(windows[3].end).toBeLessThanOrEqual(Math.round(LONG * 0.92));
    for (let i = 0; i < windows.length; i += 1) {
      expect(windows[i].end).toBeGreaterThanOrEqual(windows[i].start);
    }
  });

  it("puts an uncued item halfway between its cued neighbours", () => {
    const windows = cuedWindows([undefined, 4, undefined, 8], LONG, FPS, fallback);

    expect(windows.map((window) => window.start)).toEqual([27, 40, 60, 80]);
  });

  it("puts a leading uncued item one slot before the first cue", () => {
    const pair = revealWindows(2, 100, 0.2, 0.6);
    const windows = cuedWindows([undefined, 6], 100, FPS, pair);

    expect(windows[0].start).toBe(40);
    expect(windows[1].start).toBe(60);
  });

  it("never lets a start go backward for cues out of order", () => {
    const windows = cuedWindows([8, 3], LONG, FPS, revealWindows(2, LONG, 0.2, 0.6));

    expect(windows[1].start).toBeGreaterThanOrEqual(windows[0].start);
  });

  it("clamps a late cue to the cap", () => {
    const windows = cuedWindows([0.5, 99], LONG, FPS, revealWindows(2, LONG, 0.2, 0.6));

    expect(windows.map((window) => window.start)).toEqual([5, 120]);
    expect(windows[1].end).toBe(120);
  });
});

describe("camera and line", () => {
  it("starts a camera pan 0.8 seconds before its event", () => {
    expect(cameraWindows([{ start: 40, end: 52 }], FPS)).toEqual([{ start: 32, end: 40 }]);
  });

  it("never starts a pan before the scene", () => {
    expect(cameraWindows([{ start: 3, end: 10 }], FPS)[0].start).toBe(0);
  });

  it("reaches each event as its camera pan starts", () => {
    const keys = timelineLineKeys([{ start: 10, end: 22 }, { start: 40, end: 52 }], FPS);

    expect(keys).toEqual([
      { frame: 0, value: 0 },
      { frame: 2, value: 0.25 },
      { frame: 32, value: 0.75 },
      { frame: 40, value: 1 },
    ]);
  });

  it("gives a complete line when there are no events", () => {
    expect(interpolateKeys(0, timelineLineKeys([], FPS))).toBe(0);
    expect(interpolateKeys(5, timelineLineKeys([], FPS))).toBe(1);
  });

  it("interpolates linearly between key points and holds at the ends", () => {
    const keys = [
      { frame: 0, value: 0 },
      { frame: 10, value: 1 },
    ];

    expect(interpolateKeys(-5, keys)).toBe(0);
    expect(interpolateKeys(5, keys)).toBe(0.5);
    expect(interpolateKeys(50, keys)).toBe(1);
  });

  it("moves on from two key points that share a frame", () => {
    const keys = [
      { frame: 4, value: 0.2 },
      { frame: 4, value: 0.6 },
      { frame: 10, value: 1 },
    ];

    expect(interpolateKeys(7, keys)).toBeCloseTo(0.6 + (0.4 * 3) / 6);
  });
});

describe("statWindows", () => {
  it("counts from 8 percent of the scene when no cue is given", () => {
    const windows = statWindows(40, FPS, undefined);

    expect(windows.count.start).toBe(3);
    expect(windows.label.start).toBe(20);
  });

  it("starts the count on its cue and lands about 1.2 seconds later", () => {
    const windows = statWindows(LONG, FPS, 40);

    expect(windows.count).toEqual({ start: 40, end: 52 });
    expect(windows.label.start).toBe(52);
    expect(windows.sub.start).toBeGreaterThanOrEqual(windows.label.end);
  });

  it("keeps every window inside the cap for a late cue", () => {
    const windows = statWindows(LONG, FPS, 120);

    expect(windows.count.start).toBe(120);
    expect(windows.count.end).toBe(120);
    expect(windows.label.end).toBeLessThanOrEqual(120);
  });
});

describe("cue props in the normalisers", () => {
  it("reads the title stamp cue", () => {
    expect(normalizeCrimeTitleProps({ title: "X", stampCue: { cueSeconds: "4" } }).stampCueSeconds).toBe(4);
    expect(normalizeCrimeTitleProps({ title: "X" }).stampCueSeconds).toBeUndefined();
  });

  it("reads the count cue and drops a cue that is not a number", () => {
    expect(normalizeStatCounterProps({ countCue: { cueSeconds: 2 } }).countCueSeconds).toBe(2);
    expect(normalizeStatCounterProps({ countCue: { cueSeconds: "soon" } }).countCueSeconds).toBeUndefined();
    expect(normalizeStatCounterProps({ countCue: null }).countCueSeconds).toBeUndefined();
  });

  it("reads each field cue and the stamp cue", () => {
    const normalized = normalizeCaseFileProps({
      fields: [{ label: "Age", value: "41", cueSeconds: 2 }, { label: "Role", value: "Clerk" }],
      stampCue: { cueSeconds: 9 },
    });

    expect(normalized.fields).toEqual([
      { label: "Age", value: "41", cueSeconds: 2 },
      { label: "Role", value: "Clerk", cueSeconds: undefined },
    ]);
    expect(normalized.stampCueSeconds).toBe(9);
  });

  it("reads each event cue and drops a null one", () => {
    const normalized = normalizeTimelineProps({
      events: [
        { time: "1:00", label: "A", cueSeconds: 1 },
        { time: "2:00", label: "B", cueSeconds: null },
      ],
    });

    expect(normalized.events[0].cueSeconds).toBe(1);
    expect(normalized.events[1].cueSeconds).toBeUndefined();
  });
});
