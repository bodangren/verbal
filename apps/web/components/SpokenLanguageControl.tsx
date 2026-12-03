import { useId, useRef, useState } from "react";
import type { ProjectLanguage } from "@verbal/core/project-db";

const choices: { value: ProjectLanguage; label: string }[] = [
  { value: "th", label: "Thai" },
  { value: "en", label: "English" },
  { value: "auto", label: "Automatic" },
];

export function SpokenLanguageControl({
  value,
  onSave,
  disabled = false,
  description,
  loadError,
  announce = true,
  onAnnounce,
}: {
  value: ProjectLanguage | null | undefined;
  onSave: (language: ProjectLanguage) => Promise<void | boolean>;
  disabled?: boolean;
  description?: string;
  loadError?: string | null;
  /** False leaves the live region to the caller's one announcer. */
  announce?: boolean;
  /** Receives each announcement, for a caller that owns the announcer. */
  onAnnounce?: (text: string) => void;
}) {
  const [pending, setPending] = useState<{ language: ProjectLanguage; request: number }>();
  const selected = pending?.language ?? value;
  const reasonId = useId();
  const labelId = useId();
  const [error, setError] = useState<{ value: ProjectLanguage | null | undefined; message: string } | null>(null);
  const [announcement, setAnnouncement] = useState("");
  const [focusIndex, setFocusIndex] = useState(0);
  const radios = useRef<(HTMLButtonElement | null)[]>([]);
  const requestId = useRef(0);
  async function choose(language: ProjectLanguage) {
    if (disabled || language === selected || pending?.language === language) return;
    const request = ++requestId.current;
    setPending({ language, request });
    setError(null);
    setAnnouncement("");
    try {
      const saved = await onSave(language);
      if (request !== requestId.current || saved === false) return;
      setError(null);
      const text = `Spoken language set to ${choices.find((choice) => choice.value === language)?.label}.`;
      setAnnouncement(text);
      onAnnounce?.(text);
    } catch {
      if (request !== requestId.current) return;
      setError({ value, message: "Could not save the spoken language. Try again." });
      const selectedIndex = choices.findIndex((choice) => choice.value === value);
      radios.current[selectedIndex === -1 ? focusIndex : selectedIndex]?.focus();
    } finally {
      if (request === requestId.current) setPending(undefined);
    }
  }

  return (
    <div className="field">
      <span id={labelId}>Spoken language</span>
      <div
        className="segmented"
        role="radiogroup"
        aria-labelledby={labelId}
        aria-disabled={disabled}
      >
        {choices.map((choice, index) => (
          <button
            key={choice.value}
            ref={(element) => { radios.current[index] = element; }}
            type="button"
            role="radio"
            aria-checked={selected === choice.value}
            aria-disabled={disabled || undefined}
            aria-describedby={description && disabled ? reasonId : undefined}
            className="segmented__option"
            tabIndex={selected === choice.value || (selected == null && index === focusIndex) ? 0 : -1}
            onClick={() => void choose(choice.value)}
            onFocus={() => setFocusIndex(index)}
            onKeyDown={(event) => {
              const direction = event.key === "ArrowRight" || event.key === "ArrowDown" ? 1 :
                event.key === "ArrowLeft" || event.key === "ArrowUp" ? -1 : 0;
              if (direction !== 0) {
                event.preventDefault();
                const nextIndex = (index + direction + choices.length) % choices.length;
                setFocusIndex(nextIndex);
                radios.current[nextIndex]?.focus();
                if (selected !== null && selected !== undefined) void choose(choices[nextIndex]!.value);
                return;
              }
              if (event.key === " " || event.key === "Enter") {
                event.preventDefault();
                void choose(choice.value);
              }
            }}
          >
            {choice.label}
          </button>
        ))}
      </div>
      {value === undefined && !loadError && <p className="muted">Loading spoken language…</p>}
      {value === null && !loadError && <p className="muted">Not set. Transcription uses the system setting.</p>}
      {description && disabled && <p id={reasonId} className="muted">{description}</p>}
      {loadError && <p className="pane-alert__message" role="alert">{loadError}</p>}
      {error && error.value === value && <p className="pane-alert__message" role="alert">{error.message}</p>}
      <span
        className="sr-only"
        role={announce ? "status" : undefined}
        aria-live={announce ? "polite" : undefined}
      >
        {announcement}
      </span>
    </div>
  );
}
