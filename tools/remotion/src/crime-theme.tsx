/**
 * Shared look of the story templates (true_crime_demo_20261128).
 *
 * Every story template is full-frame: it paints its own dark background, so
 * it never depends on a speaker behind it. Sizes are designed at 1920 px wide
 * and scaled with `unit(width)`, so the same scene renders at 720p and 1080p.
 */
import type React from "react";
import { AbsoluteFill, interpolate, random, useCurrentFrame } from "remotion";

export const CRIME = {
  ink: "#0B0D10",
  inkRaised: "#151A21",
  paper: "#E9E1CF",
  paperShade: "#CFC4AA",
  manila: "#D9B97A",
  cork: "#8A6A44",
  text: "#F2EFE8",
  muted: "#9AA3AD",
  red: "#E5383B",
  redDeep: "#9B1D20",
  amber: "#F2B134",
  cyan: "#5BC0EB",
  serif: '"Courier Prime", "Courier New", ui-monospace, monospace',
  sans: 'Inter, "Helvetica Neue", system-ui, sans-serif',
  condensed: '"Bebas Neue", "Oswald", Impact, "Arial Narrow", sans-serif',
} as const;

/** Pixels per design pixel: the templates are designed at 1920 px wide. */
export function unit(width: number): number {
  return width / 1920;
}

/** 0 → 1 between two frames, clamped, with an ease-out. */
export function progress(frame: number, from: number, to: number): number {
  if (to <= from) {
    return frame >= to ? 1 : 0;
  }
  const t = interpolate(frame, [from, to], [0, 1], {
    extrapolateLeft: "clamp",
    extrapolateRight: "clamp",
  });
  return 1 - (1 - t) ** 3;
}

/** Dark background with a vignette, slow drifting film grain and faint scanlines. */
export const StoryBackground: React.FC<{ tint?: string; children?: React.ReactNode }> = ({
  tint = CRIME.ink,
  children,
}) => {
  const frame = useCurrentFrame();
  const grainShift = Math.floor(frame / 2);
  const flicker = 0.94 + random(`flicker-${Math.floor(frame / 3)}`) * 0.06;
  return (
    <AbsoluteFill style={{ backgroundColor: tint }}>
      {children}
      {/* Film grain: an SVG noise tile that moves every second frame. */}
      <AbsoluteFill style={{ opacity: 0.09, mixBlendMode: "screen", pointerEvents: "none" }}>
        <svg width="100%" height="100%">
          <filter id={`grain-${grainShift % 8}`}>
            <feTurbulence type="fractalNoise" baseFrequency="0.9" numOctaves={2} seed={grainShift % 8} />
          </filter>
          <rect width="100%" height="100%" filter={`url(#grain-${grainShift % 8})`} />
        </svg>
      </AbsoluteFill>
      {/* Scanlines. */}
      <AbsoluteFill
        style={{
          backgroundImage: "repeating-linear-gradient(0deg, rgba(0,0,0,0.18) 0px, rgba(0,0,0,0.18) 1px, transparent 1px, transparent 4px)",
          pointerEvents: "none",
        }}
      />
      {/* Vignette and a slight brightness flicker. */}
      <AbsoluteFill
        style={{
          background: "radial-gradient(ellipse at center, rgba(0,0,0,0) 45%, rgba(0,0,0,0.75) 100%)",
          opacity: flicker,
          pointerEvents: "none",
        }}
      />
    </AbsoluteFill>
  );
};

/** A rubber stamp that slams in at `atFrame`: scale from 2.4 to 1 with a small shake. */
export const Stamp: React.FC<{ text: string; atFrame: number; size: number; rotate?: number; color?: string }> = ({
  text,
  atFrame,
  size,
  rotate = -12,
  color = CRIME.red,
}) => {
  const frame = useCurrentFrame();
  if (frame < atFrame) {
    return null;
  }
  const p = progress(frame, atFrame, atFrame + 6);
  const scale = interpolate(p, [0, 1], [2.4, 1]);
  const shake = frame - atFrame < 10 ? (random(`stamp-${frame}`) - 0.5) * size * 0.08 : 0;
  return (
    <div
      style={{
        display: "inline-block",
        transform: `translate(${shake}px, ${shake / 2}px) rotate(${rotate}deg) scale(${scale})`,
        opacity: interpolate(p, [0, 0.3, 1], [0, 1, 0.92]),
        border: `${Math.max(2, size * 0.08)}px solid ${color}`,
        color,
        padding: `${size * 0.1}px ${size * 0.35}px`,
        fontFamily: CRIME.condensed,
        fontSize: size,
        letterSpacing: size * 0.08,
        lineHeight: 1,
        textTransform: "uppercase",
        borderRadius: size * 0.08,
        mixBlendMode: "multiply",
      }}
    >
      {text}
    </div>
  );
};
