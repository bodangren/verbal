import { useEffect, useRef, type Ref } from "react";
import type { JobRecord } from "@verbal/core/browser";
import { errorCopyFor } from "../lib/error-copy";
import {
  jobOutputPath,
  jobResultText,
  jobStartText,
  jobStatusText,
  jobWarnings,
} from "./job-status";

export type ExportControlsProps = {
  disabled: boolean;
  reason?: string | null;
  job: JobRecord | null;
  /** A failed export request, shown in the same slot as a failed job. */
  requestError?: { message: string; detail?: string } | null;
  onExport: () => void;
  running?: boolean;
  progressPercent?: number;
  onPreview?: (() => void) | null;
  previewDisabled?: boolean;
  onAnnounce?: (message: string) => void;
  /** The Export button, so the panel can give it the focus back. */
  buttonRef?: Ref<HTMLButtonElement>;
  /** Cancels the running job. */
  onCancel?: (() => void) | null;
  /** The project of the running job, when it is not the open project. */
  runningProject?: string | null;
  /** Why the running job cannot be cancelled any more. */
  cancelRefusal?: string | null;
  /** True when the server gave no answer about the running job for a long time. */
  noAnswer?: boolean;
};

const NO_ANSWER_MESSAGE =
  "Verbal does not answer. Check that it still runs. This panel tries again by itself.";

const noAnnounce = () => {};

/** Export action with its busy state and the current job's status. */
export function ExportControls({
  disabled,
  reason = null,
  job,
  requestError = null,
  onExport,
  running = false,
  progressPercent,
  onPreview = null,
  previewDisabled = false,
  onAnnounce = noAnnounce,
  buttonRef,
  onCancel = null,
  runningProject = null,
  cancelRefusal = null,
  noAnswer = false,
}: ExportControlsProps) {
  const status = jobStatusText(job);
  const percent = progressPercent ?? (job === null ? 0 : Math.round(job.progress * 100));
  const failed = job !== null && job.status === "failed";
  const done = job !== null && job.status === "done";
  const outputPath = job !== null && done ? jobOutputPath(job) : null;
  const fileName =
    outputPath === null ? null : (outputPath.split("/").filter(Boolean).slice(-1)[0] ?? null);
  const warnings = jobWarnings(job);
  const failure =
    requestError ?? (failed && job !== null ? errorCopyFor(job.error) : null);
  const announced = useRef<string | null>(null);

  useEffect(() => {
    if (job === null) {
      announced.current = null;
      return;
    }

    // One start announcement per job: queued to running must not repeat.
    const started = jobStartText(job);
    const key = started !== null ? `start:${job.id}` : `${job.id}:${job.status}`;
    if (announced.current === key) {
      return;
    }
    announced.current = key;

    const text = started ?? jobResultText(job);
    if (text !== null) {
      // The status line shows the first line only: the panel shows the warnings.
      onAnnounce([text, ...jobWarnings(job)].join("\n"));
    }
  }, [job, onAnnounce]);

  // The panel shows the sentence, so the status line only reads it out.
  const silent = running && noAnswer;
  useEffect(() => {
    if (silent) onAnnounce(`\n${NO_ANSWER_MESSAGE}`);
  }, [silent, onAnnounce]);

  return (
    <>
      <button
        ref={buttonRef}
        type="button"
        className="button button--primary"
        onClick={onExport}
        disabled={disabled || running}
      >
        {running ? "Exporting…" : "Export Video"}
      </button>
      {onPreview !== null && (
        <button
          type="button"
          className="button button--ghost"
          onClick={onPreview}
          disabled={previewDisabled || running}
        >
          Preview
        </button>
      )}
      {running && (
        <div className="export-busy">
          <span className="export-busy__label">Exporting · {percent}%</span>
          <progress aria-label="Export progress" value={percent} max={100} />
        </div>
      )}
      {running && job !== null && job.message !== null && <p className="muted">{job.message}</p>}
      {running && cancelRefusal !== null && <p className="muted">{cancelRefusal}</p>}
      {silent && <p className="muted">{NO_ANSWER_MESSAGE}</p>}
      {running && onCancel !== null && (
        <div className="export-cancel">
          {cancelRefusal === null && (
            <button type="button" className="button button--ghost" onClick={onCancel}>
              Cancel Export
            </button>
          )}
          {runningProject !== null && <span className="muted">{`Exporting ${runningProject}`}</span>}
        </div>
      )}
      {reason !== null && <p className="muted">{reason}</p>}
      {failure !== null && (
        <div className="pane-alert export-error" role="alert">
          <p className="pane-alert__message">{failure.message}</p>
          <details className="export-error__detail">
            <summary>Error detail</summary>
            <pre className="pane-alert__detail">{failure.detail}</pre>
          </details>
        </div>
      )}
      {done && (
        <p className="muted export-done">
          Export finished
          {outputPath !== null && fileName !== null ? (
            <>
              : <strong>{fileName}</strong> <span className="export-done__path">{outputPath}</span>
            </>
          ) : null}
        </p>
      )}
      {warnings.map((warning, index) => (
        <p className="status export-done__warning" key={index}>
          {warning}
        </p>
      ))}
      {status !== null && !running && !failed && !done && (
        <p className="muted">{job?.status === "cancelled" ? "Export cancelled" : status}</p>
      )}
    </>
  );
}
