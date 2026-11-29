import { useId, useState } from "react";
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
}: {
  value: ProjectLanguage | null;
  onSave: (language: ProjectLanguage) => Promise<void>;
  disabled?: boolean;
  description?: string;
}) {
  // The parent owns the saved value. The pending choice shows only while a
  // save runs, so a change made in another view always shows here.
  const [pending, setPending] = useState<ProjectLanguage>();
  const selected = pending ?? value;
  const reasonId = useId();
  const [error, setError] = useState<string | null>(null);
  const [announcement, setAnnouncement] = useState("");
  async function choose(language: ProjectLanguage) {
    if (disabled || language === selected) return;
    setPending(language);
    setError(null);
    setAnnouncement("");
    try {
      await onSave(language);
      setAnnouncement(`Spoken language: ${choices.find((choice) => choice.value === language)?.label}`);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not save the spoken language.");
    } finally {
      setPending(undefined);
    }
  }

  return (
    <div className="spoken-language">
      <span className="field__label">Spoken language</span>
      <div
        className="segmented"
        role="radiogroup"
        aria-label="Spoken language"
        aria-disabled={disabled}
        aria-describedby={description && disabled ? reasonId : undefined}
      >
        {choices.map((choice, index) => (
          <button
            key={choice.value}
            type="button"
            role="radio"
            aria-checked={selected === choice.value}
            className="segmented__option"
            tabIndex={selected === choice.value || (selected === null && index === 0) ? 0 : -1}
            disabled={disabled}
            onClick={() => void choose(choice.value)}
            onKeyDown={(event) => {
              const direction = event.key === "ArrowRight" || event.key === "ArrowDown" ? 1 :
                event.key === "ArrowLeft" || event.key === "ArrowUp" ? -1 : 0;
              if (direction === 0) return;
              event.preventDefault();
              const next = choices[(index + direction + choices.length) % choices.length]!;
              void choose(next.value);
              event.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>('[role="radio"]')[choices.indexOf(next)]?.focus();
            }}
          >
            {choice.label}
          </button>
        ))}
      </div>
      {value === null && <p className="muted">Not set. Transcription uses the system setting.</p>}
      {description && disabled && <p id={reasonId} className="muted">{description}</p>}
      {error && <p className="pane-alert__message" role="alert">{error}</p>}
      <span className="sr-only" role="status" aria-live="polite">{announcement}</span>
    </div>
  );
}
