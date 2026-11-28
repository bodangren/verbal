import { describe, expect, it } from "vitest";
import { ceilSeconds, floorSeconds, plannedFrames, preciseSeconds } from "./time";

describe("floorSeconds", () => {
  it("never rounds a start up past its frame", () => {
    // The last frame of a 60 s source at 30 fps.
    expect(floorSeconds(59.96666666666667)).toBe("59.966666");
    expect(Number(floorSeconds(59.96666666666667))).toBeLessThan(59.9666667);
  });

  it("keeps an exact microsecond value", () => {
    expect(floorSeconds(2)).toBe("2.000000");
    expect(floorSeconds(1.25)).toBe("1.250000");
  });
});

describe("ceilSeconds", () => {
  it("never rounds an end down onto the frame it would drop", () => {
    expect(ceilSeconds(59.96666666666667)).toBe("59.966667");
    expect(ceilSeconds(2)).toBe("2.000000");
  });
});

describe("preciseSeconds", () => {
  it("formats a duration at microsecond precision", () => {
    expect(preciseSeconds(1 / 30)).toBe("0.033333");
    expect(preciseSeconds(2)).toBe("2.000000");
  });
});

describe("plannedFrames", () => {
  it("rounds a step duration to its frame count", () => {
    expect(plannedFrames(5.5, 30)).toBe(165);
    expect(plannedFrames(1 / 30, 30)).toBe(1);
    expect(plannedFrames(0.01, 30)).toBe(1);
  });
});
