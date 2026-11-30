/**
 * Four full-frame story templates for the true-crime demo (true_crime_demo_20261128):
 * crime-title, stat-counter, case-file and timeline. Every reveal ends by 70 percent
 * of the scene, then the scene holds with grain, pulse and cursor blink.
 */
import type React from "react";
import { AbsoluteFill, interpolate, useCurrentFrame, useVideoConfig } from "remotion";
import type { SceneProps } from "./templates";
import { CRIME, Stamp, StoryBackground, unit, useCrimeFonts } from "./crime-theme";
import {
  blinkOn,
  cueRevealFrame,
  cameraIndexAt,
  cameraWindows,
  caseFieldLayout,
  channelOffset,
  condensedFontSize,
  countUpValue,
  cueFrame,
  cuedWindows,
  easeOutCubic,
  fitTitle,
  flickerAlpha,
  formatThousands,
  glowPulse,
  interpolateKeys,
  normalizeCaseFileProps,
  normalizeCrimeTitleProps,
  normalizeStatCounterProps,
  normalizeTimelineProps,
  revealWindows,
  safeInset,
  shareWindow,
  sliceJitter,
  statWindows,
  timelineCameraOffset,
  timelineLabelLines,
  timelineLineKeys,
  timelineSlot,
  typedCharCount,
  windowProgress,
} from "./crime-a-logic.mjs";
import type { FrameWindow } from "./crime-a-logic.mjs";

type Scene = { frame: number; fps: number; width: number; height: number; total: number; u: number };

function useScene(props: SceneProps): Scene {
  const config = useVideoConfig();
  const fps = props.fps > 0 ? props.fps : config.fps;
  const width = props.width > 0 ? props.width : config.width;
  const height = props.height > 0 ? props.height : config.height;
  const total = props.durationSeconds > 0 ? Math.max(1, Math.round(props.durationSeconds * fps)) : config.durationInFrames;
  return { frame: useCurrentFrame(), fps, width, height, total, u: unit(width) };
}

function cursorOn(frame: number, fps: number, window: FrameWindow, lingers: boolean): boolean {
  if (frame < window.start) {
    return false;
  }
  if (frame < window.end) {
    return true;
  }
  return lingers && blinkOn(frame, fps, 1);
}

const Cursor: React.FC<{ on: boolean; size: number; color: string }> = ({ on, size, color }) => (
  <span
    style={{
      background: color,
      display: "inline-block",
      height: size * 0.85,
      marginLeft: size * 0.1,
      opacity: on ? 1 : 0,
      verticalAlign: "middle",
      width: size * 0.07,
    }}
  />
);

/** Cold-open title: RGB split and slice jitter settle in the first half second, then a slow push-in. */
export const CrimeTitle: React.FC<SceneProps & { title?: string; kicker?: string; stamp?: string }> = (props) => {
  useCrimeFonts();
  const { title, kicker, stamp, stampCueSeconds, stampCueSuppressed } = normalizeCrimeTitleProps(props);
  const { frame, fps, width, total, u } = useScene(props);
  const safe = safeInset(width);
  const usable = width - 2 * safe;
  const glitchFrames = Math.max(3, Math.round(0.5 * fps));
  const titleSize = condensedFontSize(title, usable, 230 * u, 2);
  const kickerWindow = shareWindow(total, 0.12, 0.3);
  const ruleWindow = shareWindow(total, 0.35, 0.55);
  const stampAt = cueRevealFrame(stampCueSeconds, stampCueSuppressed, fps, total, Math.round(total * 0.55));
  const push = interpolate(frame, [0, Math.max(1, total - 1)], [1, 1.06], {
    extrapolateLeft: "clamp",
    extrapolateRight: "clamp",
  });
  const split = channelOffset(frame, glitchFrames, 16 * u);
  const bands = frame < glitchFrames ? 5 : 1;

  const titleText = (color: string) => (
    <div
      style={{
        color,
        fontFamily: CRIME.condensed,
        fontSize: titleSize,
        letterSpacing: "0.06em",
        lineHeight: 0.95,
        overflowWrap: "break-word",
        textAlign: "center",
        textTransform: "uppercase",
      }}
    >
      {title}
    </div>
  );

  const bandList = Array.from({ length: bands }, (_, index) => (
    <div
      key={index}
      style={{
        clipPath: bands > 1 ? `inset(${(index * 100) / bands}% 0 ${100 - ((index + 1) * 100) / bands}% 0)` : undefined,
        inset: 0,
        position: "absolute",
        transform: `translateX(${sliceJitter(frame, glitchFrames, index, 36 * u)}px)`,
      }}
    >
      {titleText(CRIME.text)}
    </div>
  ));

  return (
    <StoryBackground>
      <AbsoluteFill style={{ alignItems: "center", justifyContent: "center", padding: `0 ${safe}px` }}>
        <div
          style={{
            alignItems: "center",
            display: "flex",
            flexDirection: "column",
            transform: `scale(${push})`,
            width: usable,
          }}
        >
          {kicker !== undefined && (
            <div
              style={{
                color: CRIME.amber,
                fontFamily: CRIME.serif,
                fontSize: 34 * u,
                letterSpacing: "0.3em",
                marginBottom: 28 * u,
                minHeight: 40 * u,
                overflowWrap: "break-word",
                textAlign: "center",
                textTransform: "uppercase",
              }}
            >
              {kicker.slice(0, typedCharCount(frame, kickerWindow, kicker.length))}
              <Cursor on={cursorOn(frame, fps, kickerWindow, true)} size={34 * u} color={CRIME.amber} />
            </div>
          )}
          <div style={{ position: "relative", width: usable }}>
            <div style={{ visibility: "hidden" }}>{titleText(CRIME.text)}</div>
            {split > 0.5 && (
              <>
                <div style={{ inset: 0, mixBlendMode: "screen", position: "absolute", transform: `translateX(${-split}px)` }}>
                  {titleText(CRIME.red)}
                </div>
                <div style={{ inset: 0, mixBlendMode: "screen", position: "absolute", transform: `translateX(${split}px)` }}>
                  {titleText(CRIME.cyan)}
                </div>
              </>
            )}
            <div style={{ inset: 0, opacity: flickerAlpha(frame, fps, 0.9), position: "absolute" }}>{bandList}</div>
          </div>
          <div
            style={{
              background: CRIME.red,
              boxShadow: `0 0 ${18 * u}px ${CRIME.red}`,
              height: Math.max(2, 4 * u),
              margin: `${26 * u}px auto 0`,
              width: usable * 0.5 * easeOutCubic(windowProgress(frame, ruleWindow)),
            }}
          />
          {stamp !== undefined && stampAt !== null && (
            <div style={{ display: "flex", justifyContent: "center", marginTop: 34 * u, position: "relative" }}>
              {/* The hidden copy reserves the stamp box from frame 0, so the title never moves when the stamp lands. */}
              <div style={{ visibility: "hidden" }}>
                <Stamp text={stamp} atFrame={0} size={96 * u} rotate={-8} />
              </div>
              <div
                style={{
                  display: "flex",
                  inset: 0,
                  isolation: "isolate",
                  justifyContent: "center",
                  position: "absolute",
                }}
              >
                <Stamp text={stamp} atFrame={stampAt} size={96 * u} rotate={-8} />
              </div>
            </div>
          )}
        </div>
      </AbsoluteFill>
    </StoryBackground>
  );
};

/** Big number that counts up with an ease-out, a red bar that fills with it, then a red glow pulse. */
export const StatCounter: React.FC<
  SceneProps & { value?: number; prefix?: string; suffix?: string; label?: string; sublabel?: string }
> = (props) => {
  useCrimeFonts();
  const { value, prefix, suffix, label, sublabel, countCueSeconds, countCueSuppressed } =
    normalizeStatCounterProps(props);
  const { frame, fps, width, total, u } = useScene(props);
  const safe = safeInset(width);
  const usable = width - 2 * safe;
  const finalText = `${prefix}${formatThousands(value)}${suffix}`;
  const suppressed = countCueSuppressed === true;
  const { count: countWindow, label: labelWindow, sub: subWindow } = suppressed
    ? {
        count: { start: -1, end: 0 },
        label: { start: -1, end: 0 },
        sub: { start: -1, end: 0 },
      }
    : statWindows(total, fps, cueFrame(countCueSeconds, fps, total));
  const shown = suppressed
    ? finalText
    : `${prefix}${formatThousands(countUpValue(frame, countWindow, value))}${suffix}`;
  const fill = suppressed ? 1 : easeOutCubic(windowProgress(frame, countWindow));
  const glow = suppressed ? 0 : glowPulse(frame, countWindow.end, fps);
  const numberSize = condensedFontSize(finalText, usable, 340 * u, 1);
  const labelSize = 44 * u;

  const numberStyle = {
    fontFamily: CRIME.condensed,
    fontSize: numberSize,
    fontVariantNumeric: "tabular-nums",
    lineHeight: 1,
    whiteSpace: "nowrap",
  } as const;

  return (
    <StoryBackground>
      <AbsoluteFill style={{ alignItems: "center", justifyContent: "center", padding: `0 ${safe}px` }}>
        <div style={{ textAlign: "center", width: usable }}>
          <div style={{ display: "inline-block", position: "relative" }}>
            <div style={{ ...numberStyle, visibility: "hidden" }}>{finalText}</div>
            <div
              style={{
                ...numberStyle,
                color: CRIME.text,
                inset: 0,
                position: "absolute",
                textShadow: `0 0 ${40 * u}px rgba(229, 56, 59, ${0.55 * glow})`,
              }}
            >
              {shown}
            </div>
            <div
              style={{
                background: CRIME.red,
                height: 10 * u,
                marginTop: 14 * u,
                transform: `scaleX(${fill})`,
                transformOrigin: "left center",
              }}
            />
          </div>
          {label !== "" && (
            <div
              style={{
                color: CRIME.text,
                fontFamily: CRIME.sans,
                fontSize: labelSize,
                letterSpacing: "0.22em",
                lineHeight: 1.2,
                marginTop: 40 * u,
                overflowWrap: "break-word",
                textTransform: "uppercase",
              }}
            >
              {label.slice(0, typedCharCount(frame, labelWindow, label.length))}
              <Cursor on={cursorOn(frame, fps, labelWindow, false)} size={labelSize} color={CRIME.red} />
            </div>
          )}
          {sublabel !== undefined && (
            <div
              style={{
                color: CRIME.muted,
                fontFamily: CRIME.serif,
                fontSize: 30 * u,
                lineHeight: 1.3,
                marginTop: 22 * u,
                opacity: easeOutCubic(windowProgress(frame, subWindow)),
                overflowWrap: "break-word",
                transform: `translateY(${(1 - easeOutCubic(windowProgress(frame, subWindow))) * 8 * u}px)`,
              }}
            >
              {sublabel}
            </div>
          )}
        </div>
      </AbsoluteFill>
    </StoryBackground>
  );
};

/** Manila dossier that slides in, a paper-clipped photo, fields typed one by one, then a stamp. */
export const CaseFile: React.FC<
  SceneProps & { title?: string; fields?: { label: string; value: string }[]; stamp?: string; photoLabel?: string }
> = (props) => {
  useCrimeFonts();
  const { title, fields, stamp, photoLabel, stampCueSeconds, stampCueSuppressed } = normalizeCaseFileProps(props);
  const { frame, fps, width, height, total, u } = useScene(props);
  const safe = safeInset(width);
  const padding = 56 * u;
  const dossierWidth = Math.min(width - 2 * safe, 1240 * u);
  const dossierHeight = Math.min(height * 0.92, 820 * u);
  const innerWidth = dossierWidth - 2 * padding;
  const columnWidth = innerWidth * 0.62 - padding;
  const enter = easeOutCubic(windowProgress(frame, shareWindow(total, 0, 0.2)));
  const titleWindow = shareWindow(total, 0.14, 0.26);
  const photoWindow = shareWindow(total, 0.06, 0.2);
  const captionWindow = shareWindow(total, 0.22, 0.3);
  const fieldWindows = cuedWindows(
    fields.map((field) => field.cueSeconds),
    total,
    fps,
    revealWindows(fields.length, total, 0.3, 0.6),
  );
  const stampAt = cueRevealFrame(stampCueSeconds, stampCueSuppressed, fps, total, Math.round(total * 0.64));
  const ink = "#0B0D10";
  const inkMuted = "#5A4A2F";
  const titleFit = fitTitle(title, columnWidth, 150 * u, 2);
  const titleSize = titleFit.size;
  const ruleSpace = 51 * u;
  const available = dossierHeight - 2 * padding - titleFit.lines * titleSize - ruleSpace;
  const sizes = caseFieldLayout(fields, columnWidth, available, 40 * u);

  return (
    <StoryBackground>
      <div
        style={{
          backgroundColor: CRIME.manila,
          backgroundImage: `repeating-linear-gradient(0deg, rgba(90, 60, 20, 0.05) 0px, rgba(90, 60, 20, 0.05) 1px, transparent 1px, transparent ${6 * u}px), linear-gradient(168deg, ${CRIME.paper} 0%, ${CRIME.manila} 100%)`,
          borderRadius: 6 * u,
          boxShadow: `0 ${30 * u}px ${90 * u}px rgba(0, 0, 0, 0.75)`,
          height: dossierHeight,
          left: "50%",
          marginLeft: -dossierWidth / 2,
          marginTop: -dossierHeight / 2,
          position: "absolute",
          top: "50%",
          transform: `translate(${(1 - enter) * width * 0.6}px, ${(1 - enter) * height * 0.08}px) rotate(${-1.2 + (1 - enter) * 10}deg)`,
          width: dossierWidth,
        }}
      >
        <div
          style={{
            background: CRIME.manila,
            borderRadius: `${12 * u}px ${12 * u}px 0 0`,
            height: 36 * u,
            left: 0,
            position: "absolute",
            top: -34 * u,
            width: "34%",
          }}
        />
        <div style={{ display: "flex", gap: padding, inset: padding, position: "absolute" }}>
          <div style={{ flex: "0 0 38%", opacity: windowProgress(frame, photoWindow) }}>
            <div
              style={{
                background: "#F1EEE6",
                boxShadow: `0 ${8 * u}px ${20 * u}px rgba(0, 0, 0, 0.35)`,
                padding: 14 * u,
                position: "relative",
                transform: "rotate(-3deg)",
              }}
            >
              <div
                style={{
                  aspectRatio: "3 / 4",
                  background: `radial-gradient(circle at 50% 40%, #3B4450 0%, ${CRIME.ink} 72%)`,
                  overflow: "hidden",
                }}
              >
                <svg viewBox="0 0 100 133" width="100%" height="100%" preserveAspectRatio="xMidYMid slice">
                  <circle cx="50" cy="48" r="20" fill="#05070A" />
                  <path d="M14 133 C14 96 28 80 50 80 C72 80 86 96 86 133 Z" fill="#05070A" />
                </svg>
              </div>
              <svg
                viewBox="0 0 40 60"
                width={34 * u}
                height={50 * u}
                style={{ left: "50%", marginLeft: -17 * u, position: "absolute", top: -26 * u }}
              >
                <path
                  d="M10 22 V44 A10 10 0 0 0 30 44 V12 A7 7 0 0 0 16 12 V40"
                  fill="none"
                  stroke="#B7BEC7"
                  strokeWidth={2.6}
                  strokeLinecap="round"
                />
              </svg>
              {photoLabel !== undefined && (
                <div
                  style={{
                    color: inkMuted,
                    fontFamily: CRIME.serif,
                    fontSize: 24 * u,
                    marginTop: 12 * u,
                    overflowWrap: "break-word",
                  }}
                >
                  {photoLabel.slice(0, typedCharCount(frame, captionWindow, photoLabel.length))}
                  <Cursor on={cursorOn(frame, fps, captionWindow, false)} size={24 * u} color={inkMuted} />
                </div>
              )}
            </div>
          </div>
          <div style={{ display: "flex", flex: 1, flexDirection: "column", minWidth: 0, position: "relative" }}>
            <div
              style={{
                color: ink,
                fontFamily: CRIME.condensed,
                fontSize: titleSize,
                letterSpacing: "0.04em",
                lineHeight: 1,
                overflowWrap: "break-word",
              }}
            >
              {title.slice(0, typedCharCount(frame, titleWindow, title.length))}
              <Cursor on={cursorOn(frame, fps, titleWindow, false)} size={titleSize} color={ink} />
            </div>
            <div style={{ background: ink, height: 3 * u, margin: `${18 * u}px 0 ${30 * u}px` }} />
            {fields.map((field, index) => {
              const window = fieldWindows[index];
              const isLast = index === fields.length - 1;
              const started = frame >= window.start;
              return (
                <div
                  key={`${field.label}-${index}`}
                  style={{ marginBottom: isLast ? 0 : sizes.gap, opacity: started ? 1 : 0 }}
                >
                  <div
                    style={{
                      color: inkMuted,
                      fontFamily: CRIME.serif,
                      fontSize: sizes.labelSize,
                      letterSpacing: "0.18em",
                      lineHeight: 1.25,
                      textTransform: "uppercase",
                    }}
                  >
                    {field.label}
                  </div>
                  <div
                    style={{
                      color: ink,
                      fontFamily: CRIME.serif,
                      fontSize: sizes.valueSize,
                      fontWeight: 700,
                      lineHeight: 1.25,
                      overflowWrap: "break-word",
                    }}
                  >
                    {field.value.slice(0, typedCharCount(frame, window, field.value.length))}
                    <Cursor
                      on={started && (frame < window.end || (isLast && blinkOn(frame, fps, 1)))}
                      size={sizes.valueSize}
                      color={ink}
                    />
                  </div>
                </div>
              );
            })}
          </div>
        </div>
        {stamp !== undefined && stampAt !== null && (
          <div
            style={{
              isolation: "isolate",
              left: `calc(${padding}px + 0.16 * (100% - ${2 * padding}px))`,
              position: "absolute",
              top: "46%",
              transform: "translate(-50%, -50%)",
            }}
          >
            <Stamp text={stamp} atFrame={stampAt} size={112 * u} rotate={-12} />
          </div>
        )}
      </div>
    </StoryBackground>
  );
};

/** Timeline that draws left to right. Each event pops, names its time, and types its label. The camera follows the newest event. */
export const Timeline: React.FC<SceneProps & { title?: string; events?: { time: string; label: string }[] }> = (props) => {
  useCrimeFonts();
  const { title, events } = normalizeTimelineProps(props);
  const { frame, fps, width, height, total, u } = useScene(props);
  const safe = safeInset(width);
  const view = width - 2 * safe;
  const count = events.length;
  const slot = timelineSlot(count, view);
  const lineY = height * 0.54;
  const eventWindows = cuedWindows(
    events.map((event) => event.cueSeconds),
    total,
    fps,
    revealWindows(count, total, 0.2, 0.6),
  );
  const camera = timelineCameraOffset(cameraIndexAt(frame, cameraWindows(eventWindows, fps)), count, slot, view);
  const line = interpolateKeys(frame, timelineLineKeys(eventWindows, fps));
  const dot = 36 * u;
  const ringFrames = Math.max(3, Math.round(0.6 * fps));
  const groupGap = 56 * u;
  const timeSize = 104 * u;
  const timeGap = 12 * u;
  const labelSize = 34 * u;
  const labelLines = timelineLabelLines(
    events.map((event) => event.label),
    slot * 0.9,
    labelSize,
  );
  const labelBoxHeight = labelLines * labelSize * 1.3;
  const groupHeight = timeSize + timeGap + labelBoxHeight;

  return (
    <StoryBackground>
      {title !== undefined && (
        <div
          style={{
            color: CRIME.text,
            fontFamily: CRIME.condensed,
            fontSize: condensedFontSize(title, view, 120 * u, 1),
            left: safe,
            letterSpacing: "0.05em",
            lineHeight: 1,
            opacity: windowProgress(frame, shareWindow(total, 0, 0.1)),
            position: "absolute",
            right: safe,
            textAlign: "center",
            textTransform: "uppercase",
            top: height * 0.08,
          }}
        >
          {title}
        </div>
      )}
      <div
        style={{
          height,
          left: 0,
          maskImage: `linear-gradient(90deg, transparent 0px, #000 ${safe}px, #000 ${width - safe}px, transparent ${width}px)`,
          overflow: "hidden",
          position: "absolute",
          top: 0,
          WebkitMaskImage: `linear-gradient(90deg, transparent 0px, #000 ${safe}px, #000 ${width - safe}px, transparent ${width}px)`,
          width,
        }}
      >
        <div
          style={{
            height,
            left: safe,
            position: "absolute",
            top: 0,
            transform: `translateX(${-camera}px)`,
            width: count * slot,
          }}
        >
          <div
            style={{
              background: `linear-gradient(90deg, ${CRIME.muted}, ${CRIME.text})`,
              height: 4 * u,
              left: 0,
              position: "absolute",
              top: lineY - 2 * u,
              transform: `scaleX(${line})`,
              transformOrigin: "left center",
              width: count * slot,
            }}
          />
          {events.map((event, index) => {
            const window = eventWindows[index];
            const isLast = index === count - 1;
            const x = slot * (index + 0.5);
            const pop = easeOutCubic(windowProgress(frame, window));
            const ring = windowProgress(frame, { start: window.start, end: window.start + ringFrames });
            const ringActive = frame >= window.start && ring < 1;
            const timeWindow = { start: window.start, end: window.start + Math.max(1, Math.round((window.end - window.start) * 0.4)) };
            const labelWindow = { start: timeWindow.end, end: window.end };
            const glow = isLast ? glowPulse(frame, window.end, fps) : 0;
            const above = index % 2 === 1;
            const groupWidth = slot * 0.9;
            const groupTop = above ? lineY - groupGap - groupHeight : lineY + groupGap;

            return (
              <div key={`${event.time}-${index}`}>
                {ringActive && (
                  <div
                    style={{
                      border: `${3 * u}px solid ${CRIME.red}`,
                      borderRadius: "50%",
                      height: dot,
                      left: x - dot / 2,
                      opacity: 1 - ring,
                      position: "absolute",
                      top: lineY - dot / 2,
                      transform: `scale(${1 + ring * 2.6})`,
                      width: dot,
                    }}
                  />
                )}
                <div
                  style={{
                    background: isLast ? CRIME.red : CRIME.ink,
                    border: `${4 * u}px solid ${isLast ? CRIME.red : CRIME.text}`,
                    borderRadius: "50%",
                    boxShadow: isLast ? `0 0 ${(20 + 40 * glow) * u}px rgba(229, 56, 59, ${0.5 + 0.5 * glow})` : undefined,
                    height: dot,
                    left: x - dot / 2,
                    position: "absolute",
                    top: lineY - dot / 2,
                    transform: `scale(${pop})`,
                    width: dot,
                  }}
                />
                <div
                  style={{
                    display: "flex",
                    flexDirection: "column",
                    height: groupHeight,
                    left: x - groupWidth / 2,
                    position: "absolute",
                    textAlign: "center",
                    top: groupTop,
                    width: groupWidth,
                  }}
                >
                  <div
                    style={{
                      color: CRIME.red,
                      fontFamily: CRIME.condensed,
                      fontSize: timeSize,
                      lineHeight: 1,
                      opacity: windowProgress(frame, timeWindow),
                      textShadow: isLast ? `0 0 ${36 * u}px rgba(229, 56, 59, ${0.4 + 0.6 * glow})` : undefined,
                    }}
                  >
                    {event.time}
                  </div>
                  <div
                    style={{
                      display: "flex",
                      flexDirection: "column",
                      height: labelBoxHeight,
                      justifyContent: above ? "flex-end" : "flex-start",
                      marginTop: timeGap,
                    }}
                  >
                    <div
                      style={{
                        color: CRIME.text,
                        fontFamily: CRIME.serif,
                        fontSize: labelSize,
                        lineHeight: 1.3,
                        overflowWrap: "break-word",
                      }}
                    >
                      {event.label.slice(0, typedCharCount(frame, labelWindow, event.label.length))}
                      <Cursor on={cursorOn(frame, fps, labelWindow, false)} size={labelSize} color={CRIME.text} />
                    </div>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      </div>
    </StoryBackground>
  );
};
