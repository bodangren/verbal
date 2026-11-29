import { describe, expect, it } from "vitest";
import {
  attemptIntervals,
  isUnmarked,
  mapMarkerTimes,
  validateMarkers,
  type TakeMarker,
  type TakeMarkerCheck,
} from "./markers";

const BEATS = [{ id: "b0" }, { id: "b1" }, { id: "b2" }];

function marker(overrides: Partial<TakeMarker> = {}): TakeMarker {
  return { kind: "start", beatId: "b0", attempt: 1, recordedSeconds: 0, ...overrides };
}

const VALID: TakeMarker[] = [
  marker(),
  marker({ kind: "next", beatId: "b1", attempt: 1, recordedSeconds: 3 }),
  marker({ kind: "retry", beatId: "b1", attempt: 2, recordedSeconds: 5 }),
];

function refusal(
  markers: readonly TakeMarker[],
  beats: readonly { id: string }[] = BEATS,
  recordedDuration = 10,
): string {
  const result: TakeMarkerCheck = validateMarkers(markers, beats, recordedDuration);
  if (result.ok) {
    throw new Error("the markers were accepted");
  }
  return result.reason;
}

describe("validateMarkers", () => {
  it("accepts a valid marker sequence", () => {
    expect(validateMarkers(VALID, BEATS, 10)).toEqual({ ok: true });
  });

  it("accepts a recording with no marker press", () => {
    expect(validateMarkers([], BEATS, 10)).toEqual({ ok: true });
  });

  it("refuses a first marker that is not a start, first beat, attempt 1, at zero", () => {
    expect(refusal([marker({ kind: "next", beatId: "b1" })])).toMatch(/start/);
    expect(refusal([marker({ kind: "retry" })])).toMatch(/start/);
    expect(refusal([marker({ beatId: "b1" })])).toMatch(/first beat/);
    expect(refusal([marker({ attempt: 2 })])).toMatch(/attempt 1/);
    expect(refusal([marker({ recordedSeconds: 0.5 })])).toMatch(/zero/);
  });

  it("refuses an unknown beat id", () => {
    expect(refusal([marker({ beatId: "b9" })])).toMatch(/unknown beat/);
    expect(
      refusal([VALID[0]!, marker({ kind: "retry", beatId: "b9", attempt: 2, recordedSeconds: 4 })]),
    ).toMatch(/unknown beat/);
  });

  it("refuses a wrong attempt number", () => {
    expect(
      refusal([VALID[0]!, marker({ kind: "next", beatId: "b1", attempt: 2, recordedSeconds: 3 })]),
    ).toMatch(/attempt 1/);
    expect(
      refusal([VALID[0]!, marker({ kind: "retry", beatId: "b0", attempt: 1, recordedSeconds: 3 })]),
    ).toMatch(/one attempt/);
    expect(
      refusal([VALID[0]!, marker({ kind: "retry", beatId: "b0", attempt: 3, recordedSeconds: 3 })]),
    ).toMatch(/one attempt/);
  });

  it("refuses a time that does not increase", () => {
    expect(
      refusal([
        VALID[0]!,
        marker({ kind: "next", beatId: "b1", attempt: 1, recordedSeconds: 3 }),
        marker({ kind: "retry", beatId: "b1", attempt: 2, recordedSeconds: 3 }),
      ]),
    ).toMatch(/increase/);
    expect(
      refusal([
        VALID[0]!,
        marker({ kind: "next", beatId: "b1", attempt: 1, recordedSeconds: 0 }),
      ]),
    ).toMatch(/increase/);
  });

  it("refuses a time at or after Stop", () => {
    expect(
      refusal([VALID[0]!, marker({ kind: "next", beatId: "b1", recordedSeconds: 10 })]),
    ).toMatch(/before the recording ends/);
    expect(
      refusal([VALID[0]!, marker({ kind: "next", beatId: "b1", recordedSeconds: 12 })]),
    ).toMatch(/before the recording ends/);
  });

  it("refuses a next marker on the final beat", () => {
    expect(
      refusal([
        VALID[0]!,
        marker({ kind: "next", beatId: "b1", attempt: 1, recordedSeconds: 2 }),
        marker({ kind: "next", beatId: "b2", attempt: 1, recordedSeconds: 3 }),
        marker({ kind: "next", beatId: "b2", attempt: 1, recordedSeconds: 4 }),
      ]),
    ).toMatch(/following beat/);
  });

  it("refuses a retry that changes the beat", () => {
    expect(
      refusal([VALID[0]!, marker({ kind: "retry", beatId: "b1", attempt: 2, recordedSeconds: 3 })]),
    ).toMatch(/same beat/);
  });

  it("refuses a start marker after the first", () => {
    expect(
      refusal([VALID[0]!, marker({ kind: "start", beatId: "b1", attempt: 1, recordedSeconds: 3 })]),
    ).toMatch(/first marker may be a start/);
  });

  it("refuses a non-finite time or duration", () => {
    expect(
      refusal([VALID[0]!, marker({ kind: "next", beatId: "b1", recordedSeconds: Number.NaN })]),
    ).toMatch(/number/);
    expect(refusal([VALID[0]!], BEATS, Number.NaN)).toMatch(/duration/);
    expect(refusal([VALID[0]!], BEATS, 0)).toMatch(/duration/);
  });
});

describe("isUnmarked", () => {
  it("is true without a press and with only the start marker", () => {
    expect(isUnmarked([])).toBe(true);
    expect(isUnmarked([marker()])).toBe(true);
  });

  it("is false after a next or a retry press", () => {
    expect(isUnmarked(VALID)).toBe(false);
    expect(
      isUnmarked([
        marker(),
        marker({ kind: "retry", beatId: "b0", attempt: 2, recordedSeconds: 2 }),
      ]),
    ).toBe(false);
  });
});

describe("mapMarkerTimes", () => {
  const TIMES: TakeMarker[] = [
    marker(),
    marker({ kind: "next", beatId: "b1", attempt: 1, recordedSeconds: 5 }),
  ];

  it("keeps the times when the durations match", () => {
    expect(mapMarkerTimes(TIMES, 10, 10).map((item) => item.sourceSeconds)).toEqual([0, 5]);
  });

  it("stretches a recording shorter than its probed source", () => {
    const mapped = mapMarkerTimes(TIMES, 10, 12);
    expect(mapped.map((item) => item.sourceSeconds)).toEqual([0, 6]);
    expect(mapped[1]).toMatchObject({ kind: "next", beatId: "b1", recordedSeconds: 5 });
  });

  it("compresses a recording longer than its probed source", () => {
    const mapped = mapMarkerTimes(TIMES, 12, 10);
    expect(mapped[0]?.sourceSeconds).toBe(0);
    expect(mapped[1]?.sourceSeconds).toBeCloseTo(4.166666, 5);
  });

  it("keeps a marker near the end inside the source", () => {
    const mapped = mapMarkerTimes([marker({ recordedSeconds: 9.999 })], 10, 12);
    expect(mapped[0]?.sourceSeconds).toBeCloseTo(11.9988, 5);
    expect(mapped[0]?.sourceSeconds).toBeLessThan(12);
  });

  it("clamps to the source bounds", () => {
    expect(mapMarkerTimes([marker({ recordedSeconds: 12 })], 10, 12)[0]?.sourceSeconds).toBe(12);
    expect(mapMarkerTimes([marker({ recordedSeconds: -1 })], 10, 12)[0]?.sourceSeconds).toBe(0);
  });

  it("gives nothing for a duration that is not positive", () => {
    expect(mapMarkerTimes(TIMES, 0, 12)).toEqual([]);
    expect(mapMarkerTimes(TIMES, 10, Number.NaN)).toEqual([]);
  });
});

describe("attemptIntervals", () => {
  it("makes half-open intervals and ends the last at the source end", () => {
    const mapped = mapMarkerTimes(
      [
        marker(),
        marker({ kind: "next", beatId: "b1", attempt: 1, recordedSeconds: 3 }),
        marker({ kind: "retry", beatId: "b1", attempt: 2, recordedSeconds: 5 }),
      ],
      10,
      10,
    );
    expect(attemptIntervals(mapped, 10)).toEqual({
      ok: true,
      unmarked: false,
      intervals: [
        { start: 0, end: 3 },
        { start: 3, end: 5 },
        { start: 5, end: 10 },
      ],
    });
  });

  it("uses the mapped source times", () => {
    const mapped = mapMarkerTimes(
      [
        marker(),
        marker({ kind: "next", beatId: "b1", attempt: 1, recordedSeconds: 3 }),
        marker({ kind: "retry", beatId: "b1", attempt: 2, recordedSeconds: 5 }),
      ],
      10,
      12,
    );
    const result = attemptIntervals(mapped, 12);
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("the intervals were accepted");
    expect(result.intervals).toHaveLength(3);
    expect(result.intervals[0]?.start).toBe(0);
    expect(result.intervals[0]?.end).toBeCloseTo(3.6, 10);
    expect(result.intervals[1]?.start).toBeCloseTo(3.6, 10);
    expect(result.intervals[1]?.end).toBeCloseTo(6, 10);
    expect(result.intervals[2]).toEqual({ start: 6, end: 12 });
  });

  it("has no intervals for an unmarked take", () => {
    expect(attemptIntervals([], 10)).toEqual({ ok: true, unmarked: true, intervals: [] });
    const onlyStart = mapMarkerTimes([marker()], 10, 10);
    expect(attemptIntervals(onlyStart, 10)).toEqual({
      ok: true,
      unmarked: true,
      intervals: [],
    });
  });

  it("refuses endpoints that round to the same microsecond", () => {
    const mapped = [
      { ...marker({ recordedSeconds: 5 }), sourceSeconds: 5 },
      { ...marker({ recordedSeconds: 5 }), sourceSeconds: 5.0000004 },
    ];
    const result = attemptIntervals(mapped, 10);
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("the intervals were accepted");
    expect(result.reason).toMatch(/microsecond/);
  });

  it("accepts endpoints that round to the next microsecond", () => {
    const mapped = [
      { ...marker({ recordedSeconds: 5 }), sourceSeconds: 5.0000004 },
      { ...marker({ recordedSeconds: 5 }), sourceSeconds: 5.0000006 },
    ];
    const result = attemptIntervals(mapped, 10);
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.reason);
    expect(result.intervals[0]?.start).toBeCloseTo(5.0000004, 9);
    expect(result.intervals[0]?.end).toBeCloseTo(5.0000006, 9);
  });

  it("accepts a whole microsecond interval", () => {
    const mapped = [
      { ...marker({ recordedSeconds: 5 }), sourceSeconds: 5 },
      { ...marker({ recordedSeconds: 5 }), sourceSeconds: 5.000001 },
    ];
    const result = attemptIntervals(mapped, 10);
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.reason);
    expect(result.intervals[0]?.end).toBeCloseTo(5.000001, 9);
  });

  it("refuses a marker on or past the source end", () => {
    const mapped = mapMarkerTimes(
      [
        marker(),
        marker({ kind: "next", beatId: "b1", attempt: 1, recordedSeconds: 10 }),
      ],
      10,
      10,
    );
    const result = attemptIntervals(mapped, 10);
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("the intervals were accepted");
    expect(result.reason).toMatch(/outside the source/);
  });

  it("refuses a source duration that is not positive", () => {
    const result = attemptIntervals([], 0);
    expect(result.ok).toBe(false);
  });
});
