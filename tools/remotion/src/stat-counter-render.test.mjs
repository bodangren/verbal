import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

let currentFrame = 0;

const h = React.createElement;

vi.mock("remotion", () => ({
  AbsoluteFill: ({ children, style }) => h("div", { style }, children),
  cancelRender: vi.fn(),
  continueRender: vi.fn(),
  delayRender: vi.fn(() => 1),
  interpolate: (value, input, output) => {
    if (value <= input[0]) return output[0];
    for (let index = 1; index < input.length; index += 1) {
      if (value <= input[index]) {
        const span = input[index] - input[index - 1];
        const share = span === 0 ? 0 : (value - input[index - 1]) / span;
        return output[index - 1] + (output[index] - output[index - 1]) * share;
      }
    }
    return output[output.length - 1];
  },
  random: () => 0.5,
  staticFile: (file) => file,
  useCurrentFrame: () => currentFrame,
  useVideoConfig: () => ({ fps: 10, width: 1920, height: 1080, durationInFrames: 100 }),
}));

const { StatCounter } = await import("./crime-a.tsx");

const PROPS = {
  durationSeconds: 10,
  fps: 10,
  width: 1920,
  height: 1080,
  value: 1000,
};

function markup(frame, props) {
  currentFrame = frame;
  return renderToStaticMarkup(h(StatCounter, { ...PROPS, ...props }));
}

/** The visible number, not the hidden sizing copy or the moving film grain. */
function shownValue(source) {
  const values = [...source.matchAll(/font-variant-numeric:tabular-nums[^>]*>([^<]*)</g)].map(
    (match) => match[1],
  );
  return values[values.length - 1];
}

describe("StatCounter suppressed count cue (A07 round 3)", () => {
  it("keeps the default count-up when no cue field exists", () => {
    const early = markup(0, {});
    const late = markup(60, {});
    expect(early).toContain(">0<");
    expect(late).toContain(">1,000<");
    expect(early).not.toBe(late);
  });

  it("shows the final value at every frame when the cue was suppressed", () => {
    const early = markup(0, { countCueSuppressed: true });
    const late = markup(60, { countCueSuppressed: true });
    expect(shownValue(early)).toBe("1,000");
    expect(shownValue(late)).toBe("1,000");
    expect(shownValue(markup(10, { countCueSuppressed: true }))).toBe("1,000");
  });

  it("does not sweep the bar or pulse the glow for a suppressed cue", () => {
    const early = markup(0, { countCueSuppressed: true });
    expect(early).toContain("scaleX(1)");
    expect(early).toContain("rgba(229, 56, 59, 0)");
  });
});
