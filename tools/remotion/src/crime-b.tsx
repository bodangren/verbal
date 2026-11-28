import type React from "react";
import {
  AbsoluteFill,
  interpolate,
  random,
  spring,
  useCurrentFrame,
  useVideoConfig,
} from "remotion";
import { CRIME, progress, Stamp, StoryBackground, unit } from "./crime-theme";
import type { SceneProps } from "./templates";
import {
  parseRedactions,
  revealEndFrame,
  revealSchedule,
  typedCharactersAt,
  wrapLine,
} from "./crime-b-logic.mjs";

type Scene = {
  frame: number;
  fps: number;
  width: number;
  height: number;
  u: number;
  frames: number;
  pad: number;
  drift: number;
};

function useScene(props: SceneProps): Scene {
  const frame = useCurrentFrame();
  const config = useVideoConfig();
  const fps = props.fps ?? config.fps;
  const width = props.width ?? config.width;
  const height = props.height ?? config.height;
  const seconds = props.durationSeconds ?? config.durationInFrames / fps;
  const frames = Math.max(1, Math.round(seconds * fps));
  return {
    frame,
    fps,
    width,
    height,
    u: unit(width),
    frames,
    pad: width * 0.07,
    drift: Math.min(1, frame / frames),
  };
}

function fit(text: string, base: number, budget: number): number {
  return Math.max(base * 0.55, Math.min(base, (base * budget) / Math.max(1, text.length)));
}

function blink(frame: number, fps: number, periodSeconds = 0.42): boolean {
  return Math.floor(frame / Math.max(1, fps * periodSeconds)) % 2 === 0;
}

export type EvidenceIconName =
  | "keycard"
  | "umbrella"
  | "boat"
  | "person"
  | "document"
  | "money"
  | "camera"
  | "key";

export type EvidenceCard = { label?: string; caption?: string; icon?: EvidenceIconName };
export type EvidenceBoardProps = SceneProps & { title?: string; cards?: EvidenceCard[] };

const ICON_NAMES: EvidenceIconName[] = [
  "keycard",
  "umbrella",
  "boat",
  "person",
  "document",
  "money",
  "camera",
  "key",
];

function iconOrPerson(value: string | undefined): EvidenceIconName {
  return ICON_NAMES.includes(value as EvidenceIconName) ? (value as EvidenceIconName) : "person";
}

const DEFAULT_CARDS: EvidenceCard[] = [
  { label: "KEYCARD", caption: "Never left her desk", icon: "keycard" },
  { label: "RED UMBRELLA", caption: "Hers was black", icon: "umbrella" },
  { label: "THE BOAT", caption: "Owned by a company that never existed", icon: "boat" },
];

const EvidenceIcon: React.FC<{ icon: EvidenceIconName; index: number }> = ({ icon, index }) => {
  const tilt = (random(`crime-b-icon-tilt-${index}`) - 0.5) * 8;
  const art = (() => {
    switch (icon) {
      case "keycard":
        return (
          <g transform="translate(60 46) rotate(-8)">
            <rect x="-36" y="-24" width="72" height="48" rx="5" fill="#D8DEE2" />
            <rect x="-36" y="-24" width="72" height="10" fill={CRIME.red} />
            <rect x="-26" y="-6" width="17" height="13" rx="2" fill="#B08A2E" />
            <rect x="-2" y="-6" width="28" height="3" fill="#5B6872" />
            <rect x="-2" y="1" width="20" height="3" fill="#5B6872" />
            <circle cx="24" cy="-16" r="3" fill="#2C343B" />
          </g>
        );
      case "umbrella":
        return (
          <g transform="translate(60 44)">
            <path
              d="M -37 2 A 37 32 0 0 1 37 2 Q 25 -5 18 2 Q 12 -5 6 2 Q 0 -5 -6 2 Q -12 -5 -18 2 Q -25 -5 -37 2 Z"
              fill={CRIME.red}
            />
            <path d="M -37 2 A 37 32 0 0 1 37 2" fill="none" stroke="#F2EFE8" strokeWidth="1.5" opacity="0.5" />
            <path d="M 0 2 L 0 32 Q -16 44 -22 26" fill="none" stroke="#D8DEE2" strokeWidth="5" strokeLinecap="round" />
            <path d="M -30 24 L -26 36 M -18 28 L -15 40 M 22 26 L 26 38" stroke="#63727C" strokeWidth="2" opacity="0.7" />
          </g>
        );
      case "boat":
        return (
          <g transform="translate(60 46)">
            <path d="M -38 4 L 38 4 L 26 26 L -26 26 Z" fill="#42505A" />
            <path d="M -34 12 L 34 12" stroke={CRIME.red} strokeWidth="4" />
            <rect x="-14" y="-10" width="26" height="14" fill="#B4BEC4" />
            <path d="M 0 -10 L 0 -35" stroke="#D8DEE2" strokeWidth="3" />
            <path d="M 2 -34 L 21 -26 L 2 -18 Z" fill={CRIME.red} />
            <path d="M -46 34 Q -30 28 -14 34 T 18 34 T 48 34" fill="none" stroke="#466274" strokeWidth="2" />
          </g>
        );
      case "document":
        return (
          <g transform="translate(60 46) rotate(4)">
            <path d="M -26 -31 L 13 -31 L 26 -18 L 26 31 L -26 31 Z" fill="#D9D3C4" />
            <path d="M 13 -31 L 13 -18 L 26 -18" fill="#918A76" />
            <path d="M -17 -8 L 10 -8 M -17 0 L 15 0 M -17 8 L 6 8" stroke="#736D61" strokeWidth="2" />
            <rect x="5" y="15" width="16" height="13" fill="none" stroke={CRIME.red} strokeWidth="3" />
          </g>
        );
      case "money":
        return (
          <g transform="translate(60 46) rotate(-4)">
            <rect x="-37" y="-10" width="74" height="34" rx="3" fill="#7C8C77" />
            <rect x="-37" y="-18" width="74" height="34" rx="3" fill="#A9B79E" />
            <circle cx="0" cy="-1" r="10" fill="none" stroke="#4B5A4A" strokeWidth="2" />
            <path d="M -5 -5 L 5 3" stroke="#4B5A4A" strokeWidth="2" />
            <rect x="-37" y="-9" width="74" height="6" fill={CRIME.red} opacity="0.9" />
          </g>
        );
      case "camera":
        return (
          <g transform="translate(60 46)">
            <rect x="-37" y="-18" width="74" height="40" rx="5" fill="#4A555D" />
            <rect x="-27" y="-26" width="24" height="9" rx="2" fill="#6B7780" />
            <circle cx="6" cy="2" r="16" fill="#1B2329" stroke="#B4BEC4" strokeWidth="3" />
            <circle cx="6" cy="2" r="7" fill="#33434E" />
            <circle cx="28" cy="-10" r="4" fill={CRIME.red} />
          </g>
        );
      case "key":
        return (
          <g transform="translate(58 46) rotate(-28)">
            <circle cx="-18" cy="0" r="15" fill="none" stroke="#C8D0D5" strokeWidth="8" />
            <rect x="-2" y="-4" width="42" height="8" fill="#C8D0D5" />
            <rect x="30" y="0" width="6" height="12" fill="#C8D0D5" />
            <rect x="18" y="0" width="6" height="10" fill="#C8D0D5" />
            <rect x="-28" y="-25" width="20" height="13" rx="2" fill={CRIME.red} />
          </g>
        );
      case "person":
      default:
        return (
          <g transform="translate(60 52)">
            <ellipse cx="0" cy="-22" rx="13" ry="16" fill="#5B6872" />
            <path d="M -29 38 Q -26 -2 0 -2 Q 26 -2 29 38 Z" fill="#5B6872" />
            <path d="M -10 -4 L 0 7 L 10 -4" fill="none" stroke={CRIME.red} strokeWidth="4" />
          </g>
        );
    }
  })();

  return (
    <svg viewBox="0 0 120 92" preserveAspectRatio="xMidYMid slice" style={{ height: "100%", width: "100%" }}>
      <defs>
        <radialGradient id={`crime-b-beam-${index}`} cx="48%" cy="38%" r="64%">
          <stop offset="0" stopColor="#6B7780" stopOpacity="0.42" />
          <stop offset="1" stopColor="#6B7780" stopOpacity="0" />
        </radialGradient>
        <radialGradient id={`crime-b-vig-${index}`} cx="50%" cy="48%" r="72%">
          <stop offset="0.45" stopColor="#000000" stopOpacity="0" />
          <stop offset="1" stopColor="#000000" stopOpacity="0.7" />
        </radialGradient>
      </defs>
      <rect width="120" height="92" fill="#202830" />
      <rect width="120" height="92" fill={`url(#crime-b-beam-${index})`} />
      <g transform={`rotate(${tilt} 60 46)`}>{art}</g>
      <rect width="120" height="92" fill={`url(#crime-b-vig-${index})`} />
      <g>
        <rect x="5" y="5" width="57" height="15" rx="2" fill="rgba(9,12,16,0.84)" />
        <text
          fill="#E9E1CF"
          fontFamily={CRIME.serif}
          fontSize="9"
          letterSpacing="0.5"
          x="10"
          y="15.5"
        >
          EXHIBIT {String.fromCharCode(65 + (index % 26))}
        </text>
      </g>
    </svg>
  );
};

/** Cork board with polaroids that drop in and a red string drawn between pins. */
export const EvidenceBoard: React.FC<EvidenceBoardProps> = (props) => {
  const s = useScene(props);
  const cards = props.cards?.length ? props.cards : DEFAULT_CARDS;
  const title = props.title ?? "EVIDENCE BOARD";
  const count = cards.length;
  const gap = (count > 4 ? 48 : 84) * s.u;
  const usable = s.width - 2 * s.pad;
  const cardW = Math.min(430 * s.u, (usable - gap * (count - 1)) / count);
  const cardH = cardW * 1.24;
  const rowX = (s.width - (count * cardW + (count - 1) * gap)) / 2;
  const rowY = s.height * 0.56;
  const positions = cards.map((_, index) => ({
    x: rowX + index * (cardW + gap),
    y: rowY - cardH / 2 + (random(`crime-b-card-y-${index}`) - 0.5) * cardH * 0.06,
    rotation: (random(`crime-b-card-rot-${index}`) - 0.5) * 9,
  }));
  const pins = positions.map((position) => ({
    x: position.x + cardW / 2,
    y: position.y + 22 * s.u,
  }));
  const cardFrames = revealSchedule(count, s.frames / s.fps, s.fps, 0.05, 0.45);
  const stringEnd = revealEndFrame(s.frames / s.fps, s.fps, 0.68);
  const settle = Math.max(5, Math.round(s.fps * 0.6));
  const draw = Math.max(3, Math.round(s.fps * 0.5));
  const titleIn = progress(s.frame, 0, Math.max(3, s.fps * 0.5));
  const cameraScale = 1.02 + 0.035 * s.drift;

  return (
    <StoryBackground>
      <AbsoluteFill
        style={{
          transform: `scale(${cameraScale}) translate(${-1.2 * s.drift}%, ${-0.8 * s.drift}%)`,
        }}
      >
        <AbsoluteFill
          style={{
            background: `radial-gradient(ellipse at 42% 38%, rgba(206,158,94,0.28), rgba(0,0,0,0) 68%), repeating-linear-gradient(97deg, rgba(40,22,10,0.18) 0px, rgba(40,22,10,0.18) 2px, transparent 2px, transparent 9px), linear-gradient(160deg, #7A5C39, #533B24 70%)`,
            border: `${18 * s.u}px solid #332417`,
            borderRadius: 8 * s.u,
            boxShadow: `inset 0 0 ${90 * s.u}px rgba(0,0,0,0.65), 0 ${20 * s.u}px ${60 * s.u}px rgba(0,0,0,0.7)`,
            left: s.width * 0.035,
            right: s.width * 0.035,
            top: s.height * 0.075,
            bottom: s.height * 0.035,
          }}
        />
        {titleIn > 0 && (
          <div
            style={{
              alignItems: "center",
              background: "rgba(217,185,122,0.86)",
              boxShadow: `0 ${5 * s.u}px ${14 * s.u}px rgba(0,0,0,0.45)`,
              clipPath: "polygon(1% 4%, 99% 0%, 100% 92%, 96% 100%, 3% 96%, 0% 88%)",
              color: "#2A2116",
              display: "flex",
              fontFamily: CRIME.condensed,
              fontSize: fit(title, 52 * s.u, 28),
              justifyContent: "center",
              letterSpacing: 5 * s.u,
              left: "50%",
              minWidth: Math.min(760 * s.u, usable * 0.8),
              opacity: titleIn,
              padding: `${10 * s.u}px ${36 * s.u}px`,
              position: "absolute",
              textTransform: "uppercase",
              top: 28 * s.u,
              transform: `translate(-50%, ${interpolate(titleIn, [0, 1], [-40 * s.u, 0])}px) rotate(-1.2deg)`,
            }}
          >
            {title}
          </div>
        )}
        {cards.map((card, index) => {
          const at = cardFrames[index] ?? 0;
          const entered = progress(s.frame, at, at + settle);
          if (entered <= 0) {
            return null;
          }
          const bounce = spring({
            frame: Math.max(0, s.frame - at),
            fps: s.fps,
            config: { damping: 14, mass: 0.85, stiffness: 120 },
          });
          const label = card.label ?? `ITEM ${index + 1}`;
          const caption = card.caption ?? "";
          const icon = iconOrPerson(card.icon);
          return (
            <div
              key={index}
              style={{
                background: CRIME.paper,
                boxShadow: `0 ${14 * s.u}px ${34 * s.u}px rgba(0,0,0,0.62)`,
                boxSizing: "border-box",
                height: cardH,
                left: positions[index].x,
                opacity: entered,
                padding: `${13 * s.u}px ${13 * s.u}px ${10 * s.u}px`,
                position: "absolute",
                top: positions[index].y + interpolate(bounce, [0, 1], [-s.height * 0.45, 0]),
                transform: `rotate(${positions[index].rotation * (1.6 - 0.6 * bounce)}deg)`,
                transformOrigin: "50% 8%",
                width: cardW,
              }}
            >
              <div
                style={{
                  background: `radial-gradient(circle at 30% 24%, rgba(242,177,52,0.18), rgba(0,0,0,0) 62%), linear-gradient(155deg, #323A40, #0D1216 78%)`,
                  height: cardH * 0.56,
                  overflow: "hidden",
                  position: "relative",
                  width: "100%",
                }}
              >
                <EvidenceIcon icon={icon} index={index} />
              </div>
              <div
                style={{
                  color: CRIME.ink,
                  fontFamily: CRIME.serif,
                  fontSize: fit(label, 38 * s.u, 18),
                  fontWeight: 700,
                  letterSpacing: 1.5 * s.u,
                  lineHeight: 1.1,
                  marginTop: 12 * s.u,
                  overflowWrap: "anywhere",
                  textTransform: "uppercase",
                }}
              >
                {label}
              </div>
              <div
                style={{
                  color: "#625745",
                  fontFamily: CRIME.sans,
                  fontSize: fit(caption || " ", 22 * s.u, 36),
                  lineHeight: 1.25,
                  marginTop: 6 * s.u,
                  overflowWrap: "anywhere",
                }}
              >
                {caption}
              </div>
            </div>
          );
        })}
        <svg
          viewBox={`0 0 ${s.width} ${s.height}`}
          style={{ height: "100%", left: 0, position: "absolute", top: 0, width: "100%" }}
        >
          {pins.slice(0, -1).map((from, index) => {
            const to = pins[index + 1];
            const startAt = (cardFrames[index + 1] ?? 0) + Math.round(settle * 0.7);
            const drawn = progress(s.frame, startAt, Math.min(stringEnd, startAt + draw));
            if (drawn <= 0) {
              return null;
            }
            const bend = (random(`crime-b-string-${index}`) - 0.5) * 110 * s.u;
            const path = `M ${from.x} ${from.y} Q ${(from.x + to.x) / 2} ${(from.y + to.y) / 2 + bend} ${to.x} ${to.y}`;
            return (
              <g key={`string-${index}`}>
                <path d={path} fill="none" stroke="rgba(0,0,0,0.4)" strokeWidth={6 * s.u} />
                <path
                  d={path}
                  fill="none"
                  pathLength={1}
                  stroke={CRIME.red}
                  strokeDasharray={1}
                  strokeDashoffset={1 - drawn}
                  strokeLinecap="round"
                  strokeWidth={3 * s.u}
                />
              </g>
            );
          })}
          {pins.map((pin, index) => {
            const at = (cardFrames[index] ?? 0) + settle;
            const shown = progress(s.frame, at, at + Math.max(2, Math.round(s.fps * 0.25)));
            if (shown <= 0) {
              return null;
            }
            return (
              <g key={`pin-${index}`} opacity={shown}>
                <ellipse cx={pin.x + 3 * s.u} cy={pin.y + 5 * s.u} fill="rgba(0,0,0,0.5)" rx={12 * s.u} ry={7 * s.u} />
                <circle cx={pin.x} cy={pin.y} fill={CRIME.redDeep} r={12 * s.u} />
                <circle cx={pin.x - 2 * s.u} cy={pin.y - 3 * s.u} fill={CRIME.red} r={8 * s.u} />
                <circle cx={pin.x - 4 * s.u} cy={pin.y - 5 * s.u} fill="rgba(255,255,255,0.65)" r={2.5 * s.u} />
              </g>
            );
          })}
        </svg>
      </AbsoluteFill>
    </StoryBackground>
  );
};

export type RedactedDocumentProps = SceneProps & { title?: string; lines?: string[] };

const DEFAULT_LINES = [
  "Witness [[Thomas Reyes]] states he saw a woman at the pier.",
  "Statement revised on [[Nov 2, 1998]]: he saw [[no one]].",
  "Recovered funds: none. Marked bills: none.",
  "Lead investigator: [[Det. A. Okafor]]. Status: open.",
];

/** Aged case document with redaction bars that swipe over hidden names. */
export const RedactedDocument: React.FC<RedactedDocumentProps> = (props) => {
  const s = useScene(props);
  const lines = props.lines?.length ? props.lines : DEFAULT_LINES;
  const title = props.title ?? "CASE FILE · 98-1019";
  const segmentsByLine = lines.map((line) => parseRedactions(line));
  const redactionCount = segmentsByLine.reduce(
    (sum, segments) => sum + segments.filter((segment) => segment.redacted).length,
    0,
  );
  const seconds = s.frames / s.fps;
  const lineFrames = revealSchedule(lines.length, seconds, s.fps, 0.05, 0.34);
  const barFrames = revealSchedule(redactionCount, seconds, s.fps, 0.36, 0.56);
  const barFramesByLine = segmentsByLine.map((segments, lineIndex) => {
    const earlier = segmentsByLine
      .slice(0, lineIndex)
      .reduce((sum, prior) => sum + prior.filter((item) => item.redacted).length, 0);
    return segments.map((segment, index) => {
      if (!segment.redacted) {
        return -1;
      }
      const order = earlier + segments.slice(0, index).filter((item) => item.redacted).length;
      return barFrames[order] ?? s.frames;
    });
  });
  const lineFade = Math.max(3, Math.round(s.fps * 0.4));
  const swipe = Math.max(4, Math.round(s.fps * 0.6));
  const longest = lines.reduce((max, line) => Math.max(max, line.length), 1);
  const bodySize = fit("x".repeat(longest), 42 * s.u, 70);

  return (
    <StoryBackground tint="#0A0C0F">
      <AbsoluteFill style={{ alignItems: "center", justifyContent: "center" }}>
        <div
          style={{
            background: `radial-gradient(ellipse at 20% 12%, rgba(255,255,255,0.32), rgba(0,0,0,0) 58%), radial-gradient(ellipse at 84% 88%, rgba(120,90,40,0.2), rgba(0,0,0,0) 60%), ${CRIME.paper}`,
            boxShadow: `0 ${26 * s.u}px ${70 * s.u}px rgba(0,0,0,0.72), inset 0 0 ${60 * s.u}px rgba(112,83,39,0.18)`,
            boxSizing: "border-box",
            color: "#25221D",
            fontFamily: CRIME.serif,
            maxWidth: s.width - 2 * s.pad,
            minHeight: Math.min(790 * s.u, s.height * 0.8),
            padding: `${64 * s.u}px ${76 * s.u}px ${58 * s.u}px`,
            position: "relative",
            transform: `rotate(-1.4deg) scale(${1 + 0.05 * s.drift})`,
            width: 1410 * s.u,
          }}
        >
          <div
            style={{
              alignItems: "flex-start",
              display: "flex",
              justifyContent: "space-between",
              opacity: progress(s.frame, 0, Math.max(2, s.fps * 0.3)),
            }}
          >
            <div
              style={{
                fontSize: 30 * s.u,
                letterSpacing: 2 * s.u,
                lineHeight: 1.2,
                maxWidth: "58%",
                overflowWrap: "anywhere",
                textTransform: "uppercase",
              }}
            >
              {title}
            </div>
            <div style={{ marginRight: 14 * s.u, marginTop: -8 * s.u }}>
              <Stamp text="Confidential" atFrame={Math.round(s.fps * 0.5)} size={52 * s.u} />
            </div>
          </div>
          <div
            style={{
              background: "rgba(37,34,29,0.55)",
              height: 2 * s.u,
              margin: `${18 * s.u}px 0 ${38 * s.u}px`,
            }}
          />
          {lines.map((line, lineIndex) => {
            const at = lineFrames[lineIndex] ?? 0;
            const shown = progress(s.frame, at, at + lineFade);
            return (
              <div
                key={lineIndex}
                style={{
                  fontSize: bodySize,
                  lineHeight: 1.62,
                  marginBottom: 26 * s.u,
                  opacity: shown,
                  overflowWrap: "anywhere",
                  transform: `translateY(${interpolate(shown, [0, 1], [10 * s.u, 0])}px)`,
                  visibility: shown > 0 ? "visible" : "hidden",
                }}
              >
                {segmentsByLine[lineIndex].map((segment, segmentIndex) => {
                  if (!segment.redacted) {
                    return <span key={segmentIndex}>{segment.text}</span>;
                  }
                  const barAt = barFramesByLine[lineIndex][segmentIndex];
                  const bar = progress(s.frame, barAt, barAt + swipe);
                  return (
                    <span
                      key={segmentIndex}
                      style={{ display: "inline-block", position: "relative", whiteSpace: "pre" }}
                    >
                      <span style={{ opacity: bar >= 1 ? 0 : 1 }}>{segment.text}</span>
                      {bar > 0 && (
                        <span
                          style={{
                            background: CRIME.ink,
                            clipPath: "polygon(0 0, 100% 5%, 94% 52%, 100% 96%, 0 100%)",
                            inset: 0,
                            position: "absolute",
                            transform: `scaleX(${bar})`,
                            transformOrigin: "left center",
                          }}
                        />
                      )}
                      {bar > 0 && bar < 1 && (
                        <span
                          style={{
                            background: `linear-gradient(90deg, rgba(155,29,32,0), rgba(155,29,32,0.6))`,
                            bottom: 0,
                            left: `${bar * 100}%`,
                            position: "absolute",
                            top: 0,
                            width: 6 * s.u,
                          }}
                        />
                      )}
                    </span>
                  );
                })}
              </div>
            );
          })}
          <div
            style={{
              color: "rgba(37,34,29,0.5)",
              fontSize: 20 * s.u,
              letterSpacing: 3 * s.u,
              marginTop: 12 * s.u,
              textTransform: "uppercase",
            }}
          >
            Port Ellery PD · page 1 of 1
          </div>
        </div>
      </AbsoluteFill>
    </StoryBackground>
  );
};

export type MapPinProps = SceneProps & {
  location?: string;
  label?: string;
  sublabel?: string;
  coords?: string;
};

const PIN_X = 1190;
const PIN_Y = 470;

/** Night map that pushes into a red pin, with pulses and a typed coordinate ticker. */
export const MapPin: React.FC<MapPinProps> = (props) => {
  const s = useScene(props);
  const location = props.location ?? "PORT ELLERY";
  const label = props.label ?? "Location";
  const sublabel = props.sublabel ?? "";
  const coords = props.coords ?? "41°29′N 71°19′W";
  const zoom = progress(s.frame, 0, s.frames * 0.5);
  const scale = 1 + 0.75 * zoom;
  const targetX = s.width * 0.43;
  const targetY = s.height * 0.52;
  const pinFrameX = (PIN_X / 1920) * s.width;
  const pinFrameY = (PIN_Y / 1080) * s.height;
  const dx = zoom * (targetX - s.width / 2 - scale * (pinFrameX - s.width / 2));
  const dy = zoom * (targetY - s.height / 2 - scale * (pinFrameY - s.height / 2));
  const dropAt = Math.round(s.frames * 0.42);
  const bounce = spring({
    frame: Math.max(0, s.frame - dropAt),
    fps: s.fps,
    config: { damping: 9, mass: 0.8, stiffness: 150 },
  });
  const drop = interpolate(bounce, [0, 1], [-330, 0]);
  const pinShown = progress(s.frame, dropAt, dropAt + Math.max(2, Math.round(s.fps * 0.3)));
  const labelAt = dropAt + Math.max(6, Math.round(s.fps * 0.7));
  const labelIn = progress(s.frame, labelAt, labelAt + Math.max(4, Math.round(s.fps * 0.6)));
  const typeStart = Math.round(s.frames * 0.54);
  const typeEnd = Math.round(s.frames * 0.68);
  const typed = typedCharactersAt(s.frame, coords, typeStart, typeEnd);
  const pulsePeriod = Math.max(12, Math.round(s.fps * 1.3));
  const labelWidth = Math.min(440 * s.u, s.width - targetX - 2 * s.pad);

  return (
    <StoryBackground tint="#0A1016">
      <AbsoluteFill
        style={{
          transform: `translate(${dx}px, ${dy}px) scale(${scale})`,
          transformOrigin: "center center",
        }}
      >
        <svg
          viewBox="0 0 1920 1080"
          preserveAspectRatio="xMidYMid slice"
          style={{ height: "100%", width: "100%" }}
        >
          <defs>
            <pattern id="crime-b-streets" width="120" height="96" patternUnits="userSpaceOnUse">
              <path d="M 120 0 L 0 0 0 96" fill="none" stroke="#25333D" strokeWidth="1.6" opacity="0.65" />
            </pattern>
            <linearGradient id="crime-b-water" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0" stopColor="#122A38" />
              <stop offset="1" stopColor="#08151F" />
            </linearGradient>
            <radialGradient id="crime-b-map-glow" cx="0.62" cy="0.42" r="0.55">
              <stop offset="0" stopColor="#5BC0EB" stopOpacity="0.1" />
              <stop offset="1" stopColor="#5BC0EB" stopOpacity="0" />
            </radialGradient>
          </defs>
          <rect width="1920" height="1080" fill="#0A1016" />
          <rect width="1920" height="1080" fill="url(#crime-b-streets)" />
          <g stroke="#324552" strokeLinecap="round">
            <path d="M -120 1010 L 920 -60" strokeWidth="5" opacity="0.7" />
            <path d="M 250 1140 L 1330 -40" strokeWidth="4" opacity="0.55" />
            <path d="M 700 1120 L 1780 -20" strokeWidth="4" opacity="0.5" />
            <path d="M -80 300 L 2000 260" strokeWidth="5" opacity="0.6" />
          </g>
          <path
            d="M 0 790 C 240 710, 430 645, 690 700 S 1050 840, 1320 760 S 1660 650, 1920 700 L 1920 1080 L 0 1080 Z"
            fill="url(#crime-b-water)"
          />
          <path
            d="M 0 790 C 240 710, 430 645, 690 700 S 1050 840, 1320 760 S 1660 650, 1920 700"
            fill="none"
            stroke="#466472"
            strokeWidth="3"
            opacity="0.8"
          />
          <g fill="#50626E" fontFamily={CRIME.condensed} fontSize="21" letterSpacing="5" opacity="0.75">
            <text x="150" y="240">NORTH QUAY</text>
            <text x="920" y="300">HARBOR ST</text>
            <text x="1420" y="520">PIER 6</text>
            <text x="360" y="900" opacity="0.6">EAST BASIN</text>
            <text x="1500" y="930" opacity="0.6">PORT ELLERY</text>
          </g>
          <rect width="1920" height="1080" fill="url(#crime-b-map-glow)" />
          {pinShown > 0 && (
            <g>
              {[0, 1].map((ring) => {
                const phase = ((s.frame - dropAt + (ring * pulsePeriod) / 2) % pulsePeriod) / pulsePeriod;
                if (s.frame < dropAt) {
                  return null;
                }
                return (
                  <circle
                    key={ring}
                    cx={PIN_X}
                    cy={PIN_Y}
                    fill="none"
                    opacity={(1 - phase) * 0.65}
                    r={26 + phase * 170}
                    stroke={CRIME.red}
                    strokeWidth={4}
                  />
                );
              })}
              <ellipse cx={PIN_X + 4} cy={PIN_Y + 5} fill="rgba(0,0,0,0.55)" rx={24} ry={10} />
              <g opacity={pinShown} transform={`translate(0 ${drop})`}>
                <path
                  d={`M ${PIN_X} ${PIN_Y} C ${PIN_X - 36} ${PIN_Y - 48}, ${PIN_X - 32} ${PIN_Y - 104}, ${PIN_X} ${PIN_Y - 104} C ${PIN_X + 32} ${PIN_Y - 104}, ${PIN_X + 36} ${PIN_Y - 48}, ${PIN_X} ${PIN_Y} Z`}
                  fill={CRIME.red}
                  stroke={CRIME.redDeep}
                  strokeWidth={3}
                />
                <circle cx={PIN_X} cy={PIN_Y - 68} fill="#F5F2EA" r={13} />
              </g>
            </g>
          )}
        </svg>
      </AbsoluteFill>
      {labelIn > 0 && (
        <div
          style={{
            background: "rgba(11,13,16,0.88)",
            borderLeft: `5px solid ${CRIME.red}`,
            boxShadow: `0 ${12 * s.u}px ${36 * s.u}px rgba(0,0,0,0.55)`,
            left: targetX + 58 * s.u,
            opacity: labelIn,
            padding: `${20 * s.u}px ${26 * s.u}px`,
            position: "absolute",
            top: targetY - 62 * s.u,
            transform: `translateX(${interpolate(labelIn, [0, 1], [60 * s.u, 0])}px)`,
            width: labelWidth,
          }}
        >
          <div
            style={{
              color: CRIME.red,
              fontFamily: CRIME.condensed,
              fontSize: 18 * s.u,
              letterSpacing: 4 * s.u,
            }}
          >
            TARGET LOCATION
          </div>
          <div
            style={{
              color: CRIME.text,
              fontFamily: CRIME.condensed,
              fontSize: fit(location, 74 * s.u, 14),
              letterSpacing: 2 * s.u,
              lineHeight: 1.05,
              marginTop: 8 * s.u,
              overflowWrap: "anywhere",
              textTransform: "uppercase",
            }}
          >
            {location}
          </div>
          <div
            style={{
              color: CRIME.text,
              fontFamily: CRIME.serif,
              fontSize: fit(label, 30 * s.u, 26),
              marginTop: 8 * s.u,
              overflowWrap: "anywhere",
            }}
          >
            {label}
          </div>
          {sublabel !== "" && (
            <div style={{ color: CRIME.muted, fontFamily: CRIME.sans, fontSize: 23 * s.u, marginTop: 4 * s.u }}>
              {sublabel}
            </div>
          )}
        </div>
      )}
      {props.title !== undefined && (
        <div
          style={{
            color: CRIME.muted,
            fontFamily: CRIME.condensed,
            fontSize: 26 * s.u,
            left: s.pad,
            letterSpacing: 5 * s.u,
            position: "absolute",
            top: 44 * s.u,
          }}
        >
          {props.title}
        </div>
      )}
      {typed > 0 && (
        <div
          style={{
            bottom: 62 * s.u,
            color: CRIME.amber,
            fontFamily: CRIME.serif,
            fontSize: 27 * s.u,
            left: s.pad,
            letterSpacing: 2 * s.u,
            position: "absolute",
          }}
        >
          {coords.slice(0, typed)}
          <span
            style={{
              background: CRIME.amber,
              display: "inline-block",
              height: 26 * s.u,
              marginLeft: 6 * s.u,
              opacity: blink(s.frame, s.fps) ? 0.8 : 0,
              verticalAlign: "-4px",
              width: 12 * s.u,
            }}
          />
        </div>
      )}
    </StoryBackground>
  );
};

export type TypewriterLetterProps = SceneProps & {
  lines?: string[];
  signature?: string;
  header?: string;
};

const DEFAULT_LETTER = ["To the Port Ellery Police:", "You were looking for the wrong woman."];

function typedGlyphs(text: string, key: string, u: number): React.ReactNode[] {
  return [...text].map((character, index) => {
    const ink = random(`${key}-${index}`);
    return (
      <span
        key={index}
        style={{
          display: "inline-block",
          opacity: 0.72 + ink * 0.28,
          transform: `translateY(${(random(`${key}-y-${index}`) - 0.5) * 1.4 * u}px)`,
          whiteSpace: "pre",
        }}
      >
        {character}
      </span>
    );
  });
}

/** Letter on a desk under a warm lamp, typed one character at a time. */
export const TypewriterLetter: React.FC<TypewriterLetterProps> = (props) => {
  const s = useScene(props);
  const lines = props.lines?.length ? props.lines : DEFAULT_LETTER;
  const signature = props.signature ?? "";
  const header = props.header ?? "";
  const fullText = lines.join("\n") + (signature ? `\n${signature}` : "");
  const typeStart = Math.round(s.frames * 0.07);
  const typeEnd = Math.round(s.frames * 0.66);
  const visible = typedCharactersAt(s.frame, fullText, typeStart, typeEnd);
  const emphasis = progress(s.frame, typeEnd, Math.min(s.frames, typeEnd + s.frames * 0.22));
  const longest = lines.reduce((max, line) => Math.max(max, line.length), 1);
  const totalChars = lines.reduce((sum, line) => sum + line.length, 0) + signature.length;
  const short = lines.length <= 3 && totalChars <= 140;
  const maxPaperW = (s.width - 2 * s.pad) * (short ? 0.94 : 1);
  const paddingX = (short ? 54 : 86) * s.u;
  const paddingY = (short ? 66 : 72) * s.u;
  const paperW = short ? maxPaperW : Math.min(1340 * s.u, maxPaperW);
  const textWidth = Math.max(1, paperW - 2 * paddingX);
  const bodySize = short
    ? // Two spare cells keep the cursor and the per-character jitter on the paper.
      Math.min(76 * s.u, textWidth / ((longest + 2) * 0.66))
    : fit("x".repeat(longest), 44 * s.u, 66);
  const maxChars = Math.max(8, Math.floor(textWidth / (bodySize * 0.6)) - 1);
  const rowsByLine = lines.map((line) => wrapLine(line, maxChars));
  const lineOffsets = lines.map((line, index) =>
    lines.slice(0, index).reduce((sum, prior) => sum + prior.length + 1, 0),
  );
  const rowViews = rowsByLine.flatMap((parts, lineIndex) =>
    parts.map((text, rowIndex) => ({
      text,
      lineIndex,
      lastInLine: rowIndex === parts.length - 1,
      offset:
        lineOffsets[lineIndex] +
        parts.slice(0, rowIndex).reduce((sum, prior) => sum + prior.length + 1, 0),
    })),
  );
  const rowShown = rowViews.map((row) =>
    Math.max(0, Math.min(row.text.length, visible - row.offset)),
  );
  const activeRow = rowShown.findIndex((count, index) => count < rowViews[index].text.length);
  const consumed = lines.reduce((sum, line) => sum + line.length + 1, 0);
  const signatureShown = Math.max(0, Math.min(signature.length, visible - consumed));
  const headerSize = (short ? 26 : 24) * s.u;
  const headerH = header !== "" ? headerSize + 46 * s.u : 0;
  const signatureH = signature !== "" ? 82 * s.u : 0;
  const rowGaps = rowViews.reduce(
    (sum, row) => sum + (row.lastInLine ? 24 : 10) * s.u,
    0,
  );
  const contentH =
    rowViews.length * bodySize * 1.55 + rowGaps + headerH + signatureH + 13 * s.u;
  const paperH = Math.min(
    s.height * 0.86,
    Math.max((short ? 420 : 620) * s.u, contentH + 2 * paddingY),
  );

  const rule = (value: number, scaled = false) => (
    <span
      style={{
        background: CRIME.red,
        display: "block",
        height: 3 * s.u,
        marginTop: 10 * s.u,
        opacity: value * 0.75,
        transform: `scaleX(${value})`,
        transformOrigin: "left center",
        width: scaled ? "calc(100% / 1.06)" : "100%",
      }}
    />
  );

  const cursor = () => (
    <span
      style={{
        background: CRIME.ink,
        display: "inline-block",
        height: bodySize * 0.95,
        marginLeft: 2 * s.u,
        opacity: blink(s.frame, s.fps) ? 0.85 : 0,
        verticalAlign: "-0.16em",
        width: bodySize * 0.55,
      }}
    />
  );

  return (
    <StoryBackground tint="#0B0D10">
      <AbsoluteFill
        style={{
          background: `radial-gradient(circle at 76% 8%, rgba(242,177,52,0.22), rgba(0,0,0,0) 52%), repeating-linear-gradient(2deg, rgba(255,255,255,0.015) 0px, rgba(255,255,255,0.015) 1px, transparent 1px, transparent 8px)`,
          pointerEvents: "none",
        }}
      />
      <AbsoluteFill style={{ alignItems: "center", justifyContent: "center" }}>
        <div
          style={{
            background: `radial-gradient(ellipse at 18% 10%, rgba(255,255,255,0.35), rgba(0,0,0,0) 60%), radial-gradient(ellipse at 92% 92%, rgba(142,103,44,0.24), rgba(0,0,0,0) 55%), ${CRIME.paper}`,
            boxShadow: `0 ${28 * s.u}px ${68 * s.u}px rgba(0,0,0,0.75), inset ${18 * s.u}px ${18 * s.u}px ${54 * s.u}px rgba(242,177,52,0.07)`,
            boxSizing: "border-box",
            height: paperH,
            padding: `${paddingY}px ${paddingX}px`,
            position: "relative",
            transform: `rotate(-0.8deg) scale(${1 + 0.02 * s.drift})`,
            width: paperW,
          }}
        >
          {header !== "" && (
            <div
              style={{
                color: CRIME.redDeep,
                fontFamily: CRIME.serif,
                fontSize: headerSize,
                letterSpacing: 2 * s.u,
                marginBottom: 46 * s.u,
                opacity: progress(s.frame, 2, Math.max(4, Math.round(s.fps * 0.4))),
                overflowWrap: "anywhere",
              }}
            >
              {header}
            </div>
          )}
          <div>
            {rowViews.map((row, index) => {
              const isFinalRow = index === rowViews.length - 1 && signature === "";
              return (
                <div
                  key={index}
                  style={{
                    color: "#24211C",
                    fontFamily: CRIME.serif,
                    fontSize: bodySize,
                    lineHeight: 1.55,
                    marginBottom: (row.lastInLine ? 24 : 10) * s.u,
                    opacity: 0.96,
                    transform: isFinalRow ? `scale(${1 + 0.06 * emphasis})` : undefined,
                    transformOrigin: "left center",
                  }}
                >
                  <span style={{ display: "inline-block", maxWidth: "100%" }}>
                    {typedGlyphs(row.text.slice(0, rowShown[index]), `tw-${row.lineIndex}-${index}`, s.u)}
                    {(activeRow === index || (activeRow < 0 && isFinalRow)) && cursor()}
                    {isFinalRow && rule(emphasis, true)}
                  </span>
                </div>
              );
            })}
          </div>
          {signature !== "" && (
            <div
              style={{
                borderTop: `${2 * s.u}px solid rgba(37,34,29,0.45)`,
                color: "#2E2A24",
                fontFamily: CRIME.serif,
                fontSize: (short ? 44 : 36) * s.u,
                marginLeft: "auto",
                marginTop: 34 * s.u,
                maxWidth: "62%",
                overflowWrap: "anywhere",
                paddingTop: 12 * s.u,
                width: "fit-content",
              }}
            >
              {typedGlyphs(signature.slice(0, signatureShown), "tw-signature", s.u)}
              {(activeRow < 0 || signatureShown < signature.length) && cursor()}
              {rule(emphasis)}
            </div>
          )}
        </div>
      </AbsoluteFill>
    </StoryBackground>
  );
};
