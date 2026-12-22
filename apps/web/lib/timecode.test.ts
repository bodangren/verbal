import { describe, expect, it } from "vitest";
import { formatTimecode } from "./timecode";

describe("formatTimecode", () => {
  it.each([
    { seconds: 0, expected: "00:00:00.00" },
    { seconds: 0.005, expected: "00:00:00.01" },
    { seconds: 1.004999, expected: "00:00:01.00" },
    { seconds: 1.005, expected: "00:00:01.01" },
    { seconds: 59.994999, expected: "00:00:59.99" },
    { seconds: 59.995, expected: "00:01:00.00" },
    { seconds: 3599.995, expected: "01:00:00.00" },
    { seconds: 3723.456, expected: "01:02:03.46" },
    { seconds: 359999.995, expected: "100:00:00.00" },
    { seconds: 443045.678901, expected: "123:04:05.68" },
  ])("formats $seconds seconds as $expected", ({ seconds, expected }) => {
    expect(formatTimecode(seconds)).toBe(expected);
  });
});
