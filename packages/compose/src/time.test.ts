import { describe, expect, it } from "vitest";
import {
  ceilSeconds,
  floorSeconds,
  heldSamples,
  plannedFrames,
  preciseSeconds,
  stepAudioTrim,
} from "./time";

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

describe("heldSamples", () => {
  it("counts the whole samples inside a picture, at exact NTSC rates too", () => {
    // One frame at 24000/1001 fps is 2002 samples; float math gives a little less.
    expect(heldSamples(1 / (24_000 / 1001))).toBe(2002);
    expect(heldSamples(1 / 23.976)).toBe(2002);
    expect(heldSamples(1 / 29.97)).toBe(1601);
    expect(stepAudioTrim(1, 24_000 / 1001)).toBe("atrim=duration=0.041708");
  });
});

describe("stepAudioTrim", () => {
  it("trims by time when the picture ends on a whole sample", () => {
    expect(stepAudioTrim(15, 10)).toBe("atrim=duration=1.500000");
    expect(stepAudioTrim(23, 30)).toBe("atrim=duration=0.766667");
    expect(stepAudioTrim(1, 25)).toBe("atrim=duration=0.040000");
  });

  it("never ends the sound after the picture", () => {
    // 23 frames at 29.97 fps end at 36,836.8 samples.
    expect(stepAudioTrim(23, 29.97)).toBe("aresample=48000,atrim=end_pts=36836");
    expect(stepAudioTrim(1, 29.97)).toBe("aresample=48000,atrim=end_pts=1601");
  });
});
