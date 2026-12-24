export type StatusBarProps = {
  jobText: string;
  mediaLabel: string;
  message: string | null;
  error: { message: string; detail?: string } | null;
  announce?: boolean;
  /** Clears the error. Shown as a Dismiss button only when it is set. */
  onDismissError?: () => void;
};

/** Status line for the job, media, and the latest message. */
export function StatusBar({
  jobText,
  mediaLabel,
  message,
  error,
  onDismissError,
  announce = true,
}: StatusBarProps) {
  const liveText = error?.message ?? message ?? "";
  // The lines after the first are on the screen in another place, so only
  // assistive technology reads them here.
  const [firstLine, ...spokenLines] = liveText.split("\n");
  // The summary already shows the same words, so the live copy stays for
  // assistive technology only.
  const shownElsewhere =
    liveText !== "" && (jobText === liveText || (error !== null && Boolean(error.detail)));

  return (
    <footer className="statusbar">
      <span className="statusbar__item">{jobText}</span>
      <span className="statusbar__item">{mediaLabel}</span>
      <span
        className={`statusbar__message${error !== null ? " is-error" : ""}${
          shownElsewhere ? " sr-only" : ""
        }`}
        role={announce ? "status" : undefined}
        aria-live={announce ? "polite" : undefined}
      >
        {firstLine}
        {spokenLines.length > 0 && (
          <span className="sr-only">{`${firstLine === "" ? "" : ". "}${spokenLines.join(". ")}`}</span>
        )}
      </span>
      {error !== null && onDismissError !== undefined ? (
        <button
          type="button"
          className="button button--ghost statusbar__dismiss"
          aria-label="Dismiss message"
          onClick={() => {
            onDismissError();
            // The button leaves the page with the message, so focus goes to the transcript.
            document
              .querySelector<HTMLElement>('[role="listbox"][aria-label="Transcript"]')
              ?.focus();
          }}
        >
          ×
        </button>
      ) : null}
      {error?.detail ? (
        <details className="statusbar__error statusbar__error--popover">
          <summary tabIndex={0}>Error: {error.message}</summary>
          <pre className="statusbar__detail">{error.detail}</pre>
        </details>
      ) : null}
    </footer>
  );
}
