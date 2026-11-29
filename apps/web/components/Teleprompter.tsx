import { useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent } from "react";
import type { Beat } from "@verbal/takes";
import {
  clampFontSize,
  clampWpm,
  FONT_STEP,
  LINE_HEIGHT_EM,
  lineForWord,
  offsetPixels,
  pixelsForOffset,
  steppedPixelsForOffset,
  WPM_STEP,
  WORDS_PER_LINE,
} from "./prompter-clock";

export type TeleprompterProps = {
  beats: readonly Beat[];
  offsetWords: number;
  wpm: number;
  fontSize: number;
  mirror: boolean;
  playing: boolean;
  reducedMotion?: boolean;
  dimmedBeatIds?: readonly string[];
  onTogglePlay: () => void;
  onWpmChange: (wpm: number) => void;
  onFontSizeChange: (size: number) => void;
  onToggleMirror: () => void;
  onReset: () => void;
  /** True while a take records: Reset would desynchronize the beat markers. */
  resetDisabled?: boolean;
};

/**
 * The top-center prompter.
 *
 * The scrolling text is decorative (`aria-hidden`); the script textarea in the
 * Studio is the accessible copy. Controls and scoped keys drive the parent,
 * which owns the clock and the offset.
 */
export function Teleprompter({
  beats,
  offsetWords,
  wpm,
  fontSize,
  mirror,
  playing,
  reducedMotion = false,
  dimmedBeatIds = [],
  onTogglePlay,
  onWpmChange,
  onFontSizeChange,
  onToggleMirror,
  onReset,
  resetDisabled = false,
}: TeleprompterProps) {
  const size = clampFontSize(fontSize);
  const viewportRef = useRef<HTMLDivElement>(null);
  const beatsRef = useRef<HTMLDivElement>(null);
  const [layout, setLayout] = useState<{ top: number; height: number }[]>([]);
  const [guideTop, setGuideTop] = useState(0);
  // The parent rebuilds `beats` on every clock tick, so the layout is measured
  // again only when the text changes, not 10 times a second.
  const beatsKey = beats.map((beat) => `${beat.id}\u0000${beat.text}`).join("\n");
  useLayoutEffect(() => {
    const measure = () => {
      const parent = beatsRef.current;
      if (!parent) return;
      // Every position is measured from the top of the beats container.
      // Chrome makes the container (will-change: transform) the offset parent
      // of the beats; elsewhere their offset parent is the viewport.
      const next = Array.from(parent.querySelectorAll<HTMLElement>("[data-beat-id]"), (beat) => ({
        top: beat.offsetParent === parent ? beat.offsetTop : beat.offsetTop - parent.offsetTop,
        height: beat.offsetHeight,
      }));
      setLayout((current) =>
        current.length === next.length &&
        current.every((beat, index) => beat.top === next[index]!.top && beat.height === next[index]!.height)
          ? current
          : next,
      );
      // The guide and the container share the viewport as offset parent, and
      // offsetTop ignores the scroll transform.
      const guide = viewportRef.current?.querySelector<HTMLElement>(".teleprompter__guide");
      if (guide) {
        setGuideTop(guide.offsetTop - parent.offsetTop);
      }
    };
    measure();
    const observer = typeof ResizeObserver === "undefined"
      ? null
      : new ResizeObserver(measure);
    if (viewportRef.current) observer?.observe(viewportRef.current);
    if (beatsRef.current) observer?.observe(beatsRef.current);
    return () => observer?.disconnect();
  }, [beatsKey, size]);
  const dimmed = new Set(dimmedBeatIds);
  const fallback = reducedMotion
    ? lineForWord(offsetWords, WORDS_PER_LINE) * size * LINE_HEIGHT_EM
    : offsetPixels(offsetWords, size);
  const beatsLayout = beats.map((beat, index) => ({
    wordCount: beat.wordCount,
    ...(layout[index] ?? { top: 0, height: 0 }),
  }));
  // Reduced motion moves in whole lines, measured from the beat's top, so a
  // beat jump lands on the guide in both modes.
  const target = reducedMotion
    ? steppedPixelsForOffset(offsetWords, beatsLayout, fallback, size * LINE_HEIGHT_EM)
    : pixelsForOffset(offsetWords, beatsLayout, fallback);
  const shift = Math.max(0, target - guideTop);

  function handleKey(event: KeyboardEvent<HTMLElement>) {
    const tag = (event.target as HTMLElement).tagName;
    if (tag === "BUTTON" || tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") {
      return;
    }

    switch (event.key) {
      case " ":
      case "Spacebar":
        event.preventDefault();
        onTogglePlay();
        break;
      case "ArrowUp":
        event.preventDefault();
        onWpmChange(clampWpm(wpm + WPM_STEP));
        break;
      case "ArrowDown":
        event.preventDefault();
        onWpmChange(clampWpm(wpm - WPM_STEP));
        break;
      case "+":
      case "=":
        event.preventDefault();
        onFontSizeChange(clampFontSize(size + FONT_STEP));
        break;
      case "-":
        event.preventDefault();
        onFontSizeChange(clampFontSize(size - FONT_STEP));
        break;
      case "m":
      case "M":
        event.preventDefault();
        onToggleMirror();
        break;
      case "Home":
        event.preventDefault();
        onReset();
        break;
      default:
        break;
    }
  }

  return (
    <section
      className="teleprompter"
      aria-label="Teleprompter"
      aria-describedby="prompter-keys"
      tabIndex={0}
      onKeyDown={handleKey}
    >
      <div
        ref={viewportRef}
        className="teleprompter__viewport"
        data-testid="prompter-viewport"
        aria-hidden="true"
        data-mirror={mirror ? "true" : "false"}
        style={
          {
            "--prompter-font-size": `${size}px`,
            transform: mirror ? "scaleX(-1)" : undefined,
          } as CSSProperties
        }
      >
        <div
          ref={beatsRef}
          className="teleprompter__beats"
          data-testid="prompter-beats"
          style={{ transform: `translateY(-${shift}px)` }}
        >
          {beats.map((beat) => (
            <p
              key={beat.id}
              className={`teleprompter__beat${dimmed.has(beat.id) ? " is-dimmed" : ""}`}
              data-beat-id={beat.id}
              data-dimmed={dimmed.has(beat.id) ? "true" : "false"}
            >
              {beat.text}
            </p>
          ))}
        </div>
        <div className="teleprompter__guide" aria-hidden="true" />
      </div>

      <div className="toolbar teleprompter__controls">
        <button type="button" className="button button--primary" onClick={onTogglePlay}>
          {playing ? "Pause" : "Play"}
        </button>
        <button
          type="button"
          className="button button--ghost"
          onClick={() => onWpmChange(clampWpm(wpm - WPM_STEP))}
        >
          Slower
        </button>
        <span className="muted">
          <span aria-hidden="true">{wpm} WPM</span>
          <span className="sr-only">{wpm} words per minute</span>
        </span>
        <button
          type="button"
          className="button button--ghost"
          onClick={() => onWpmChange(clampWpm(wpm + WPM_STEP))}
        >
          Faster
        </button>
        <button
          type="button"
          className="button button--ghost"
          onClick={() => onFontSizeChange(clampFontSize(size - FONT_STEP))}
        >
          Smaller
        </button>
        <button
          type="button"
          className="button button--ghost"
          onClick={() => onFontSizeChange(clampFontSize(size + FONT_STEP))}
        >
          Larger
        </button>
        <button
          type="button"
          className="button button--ghost"
          aria-pressed={mirror}
          onClick={onToggleMirror}
        >
          Mirror
        </button>
        <button type="button" className="button button--ghost" onClick={onReset} disabled={resetDisabled}>
          Reset
        </button>
      </div>

      <p className="sr-only" id="prompter-keys">
        Space plays or pauses. Up and Down change speed. Plus and minus change size. M
        mirrors. Home resets.
      </p>
    </section>
  );
}
