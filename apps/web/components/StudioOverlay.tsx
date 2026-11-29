import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { splitBeats, type BeatStatus, type TakeAlignment } from "@verbal/takes";
import { TakeReview, type TakeReviewLlm } from "./TakeReview";
import { PaneAlert } from "./PaneAlert";
import { Teleprompter } from "./Teleprompter";
import { SpokenLanguageControl } from "./SpokenLanguageControl";
import type { DraftAnnouncement, DraftTakeStatus } from "../hooks/use-draft";
import type { ProjectLanguage } from "@verbal/core/project-db";

export type StudioTake = {
  id: string;
  fileName: string;
  createdAt: string;
  durationSeconds: number;
};

/** A take as the Studio renders it: the manifest entry plus its draft status. */
export type StudioTakeView = StudioTake & { draft?: DraftTakeStatus };

export type StudioDevice = {
  deviceId: string;
  label: string;
};

export type StudioTakeState = "idle" | "countdown" | "recording" | "uploading";

export type StudioCapture = {
  state: StudioTakeState;
  countdown: number | null;
  elapsedSeconds: number;
  markers: readonly { kind: "start" | "next" | "retry"; beatId: string; attempt: number; recordedSeconds: number }[];
  markerAnnouncement: string;
  jobId?: string;
  draftAnnouncement?: DraftAnnouncement;
  panelRequest?: number;
  onNextBeat: () => void;
  onRetryDraft?: (takeId: string) => void;
  onOpenDraft?: (takeId: string) => void;
  onRetryBeat: () => void;
  cameraAvailable: boolean;
  previewing: boolean;
  cameras: readonly StudioDevice[];
  microphones: readonly StudioDevice[];
  cameraId: string | null;
  microphoneId: string | null;
  takes: readonly StudioTakeView[];
  onStart: () => void;
  onStop: () => void;
  onStartPreview: () => void;
  onCameraChange: (id: string) => void;
  onMicrophoneChange: (id: string) => void;
};

export type StudioOverlayProps = {
  projectName: string | null;
  script: string;
  words: number;
  readTime: string;
  offsetWords: number;
  wpm: number;
  fontSize: number;
  mirror: boolean;
  playing: boolean;
  reducedMotion?: boolean;
  dimmedBeatIds?: readonly string[];
  videoRef: RefObject<HTMLVideoElement | null>;
  capture: StudioCapture;
  review: { takeId: string; alignment: TakeAlignment } | null;
  reviewing: boolean;
  reviewLlm: TakeReviewLlm;
  takeUrl?: string;
  onReview: (takeId: string) => void;
  onReread: (beatId: string) => void;
  onStatusChange: (beatId: string, status: BeatStatus) => void;
  onSeek: (seconds: number) => void;
  cut?: { ranges: number; durationSeconds: number; building: boolean };
  onBuildCut?: () => void;
  onRenderCut?: () => void;
  rendering?: boolean;
  error?: { message: string; detail: string } | null;
  onDismissError?: () => void;
  onClose: () => void;
  onScriptChange: (text: string) => void;
  onUseTranscript: () => void;
  onTogglePlay: () => void;
  onWpmChange: (wpm: number) => void;
  onFontSizeChange: (size: number) => void;
  onToggleMirror: () => void;
  onReset: () => void;
  jobMessage?: string;
  panelRequest?: number;
  language: ProjectLanguage | null | undefined;
  languageError?: string | null;
  onLanguageSave: (language: ProjectLanguage) => Promise<void | boolean>;
};

function formatElapsed(seconds: number): string {
  const total = Number.isFinite(seconds) && seconds > 0 ? Math.round(seconds) : 0;
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
}

/**
 * A full-screen Studio: the camera fills the window, the prompter floats over
 * the top center, and the script and capture settings live in a side panel.
 * Nothing scrolls.
 */
export function StudioOverlay({
  projectName,
  script,
  words,
  readTime,
  offsetWords,
  wpm,
  fontSize,
  mirror,
  playing,
  reducedMotion = false,
  dimmedBeatIds,
  videoRef,
  capture,
  review,
  reviewing,
  reviewLlm,
  takeUrl,
  onReview,
  onReread,
  onStatusChange,
  onSeek,
  cut,
  onBuildCut,
  onRenderCut,
  rendering,
  error,
  onDismissError,
  onClose,
  onScriptChange,
  onUseTranscript,
  onTogglePlay,
  onWpmChange,
  onFontSizeChange,
  onToggleMirror,
  onReset,
  jobMessage,
  panelRequest,
  language,
  languageError,
  onLanguageSave,
}: StudioOverlayProps) {
  const dialogRef = useRef<HTMLDivElement>(null);
  const stopButtonRef = useRef<HTMLButtonElement>(null);
  const captureRef = useRef(capture);
  const onCloseRef = useRef(onClose);
  const [scriptOpened, setScriptOpened] = useState(() => script.trim() === "");
  const [takesOpen, setTakesOpen] = useState(false);

  useEffect(() => {
    if (panelRequest === undefined || panelRequest === 0) return;
    queueMicrotask(() => {
      setScriptOpened(true);
      setTakesOpen(true);
    });
  }, [panelRequest]);

  useLayoutEffect(() => {
    captureRef.current = capture;
    onCloseRef.current = onClose;
  }, [capture, onClose]);

  useEffect(() => {
    dialogRef.current?.focus();
  }, []);

  useEffect(() => {
    function handleKey(event: KeyboardEvent) {
      if (event.key === "Escape") {
        onCloseRef.current();
        return;
      }
      const currentCapture = captureRef.current;
      const target = event.target;
      const editable = target instanceof HTMLElement && (
        target.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName)
      );
      if (
        currentCapture.state !== "recording" || event.repeat || event.ctrlKey || event.altKey ||
        event.metaKey || editable
      ) return;
      const key =
        event.code === "KeyN" ? "n" : event.code === "KeyR" ? "r" : event.key.toLowerCase();
      if (key === "n") {
        event.preventDefault();
        currentCapture.onNextBeat();
      } else if (key === "r") {
        event.preventDefault();
        currentCapture.onRetryBeat();
      }
    }
    window.addEventListener("keydown", handleKey);
    return () => window.removeEventListener("keydown", handleKey);
  }, []);

  const busy = capture.state === "countdown" || capture.state === "uploading";
  const draftText = capture.draftAnnouncement?.text ?? "";
  const rawAnnouncement = capture.state === "recording"
    ? capture.markerAnnouncement
    : draftText || capture.markerAnnouncement;
  const repeatMark = (capture.draftAnnouncement?.seq ?? 0) % 2 === 0 ? "" : "\u200b";
  const announcement = rawAnnouncement + repeatMark;

  return (
    <div
      ref={dialogRef}
      className="studio-overlay"
      role="dialog"
      aria-modal="true"
      aria-label="Studio"
      tabIndex={-1}
    >
      <video
        ref={videoRef}
        className="studio-overlay__video"
        data-testid="studio-video"
        muted
        playsInline
        aria-label="Camera preview"
      />

      {!capture.previewing && (
        <div className="studio-overlay__placeholder">
          <p>
            {capture.cameraAvailable
              ? "Camera preview is off"
              : "No camera available in this browser."}
          </p>
          {capture.cameraAvailable && (
            <button
              type="button"
              className="button button--primary"
              onClick={capture.onStartPreview}
            >
              Start Camera
            </button>
          )}
        </div>
      )}

      <div className="studio-overlay__top">
        <span className="studio-overlay__title">{projectName ?? "Studio"}</span>
        <button
          type="button"
          className="button button--ghost"
          aria-expanded={scriptOpened}
          aria-controls="studio-script"
          onClick={() => setScriptOpened((open) => !open)}
        >
          Script
        </button>
        <button type="button" className="button button--ghost" onClick={onClose}>
          Close
        </button>
      </div>

      {error !== undefined && error !== null && (
        <div className="studio-overlay__alert">
          <PaneAlert
            message={error.message}
            detail={error.detail}
            onDismiss={onDismissError ?? (() => undefined)}
          />
        </div>
      )}

      <div className="studio-overlay__prompter">
        <Teleprompter
          beats={splitBeats(script)}
          offsetWords={offsetWords}
          wpm={wpm}
          fontSize={fontSize}
          mirror={mirror}
          playing={playing}
          reducedMotion={reducedMotion}
          dimmedBeatIds={dimmedBeatIds}
          onTogglePlay={onTogglePlay}
          onWpmChange={onWpmChange}
          onFontSizeChange={onFontSizeChange}
          onToggleMirror={onToggleMirror}
          onReset={onReset}
          resetDisabled={capture.state === "recording"}
        />
      </div>

      {capture.countdown !== null && (
        <div className="studio-overlay__countdown" role="status" aria-live="assertive">
          {capture.countdown}
        </div>
      )}

      <div className="studio-overlay__transport">
        <button
          ref={stopButtonRef}
          type="button"
          className="button button--primary"
          onClick={capture.state === "recording" ? capture.onStop : capture.onStart}
          disabled={busy}
        >
          {capture.state === "recording"
            ? "Stop"
            : capture.state === "uploading"
              ? "Saving…"
              : "Record"}
        </button>
        {capture.state === "recording" && (
          <>
            <button type="button" className="button button--ghost" aria-keyshortcuts="N" onClick={() => {
              capture.onNextBeat();
              stopButtonRef.current?.focus();
            }}>Next beat <kbd aria-hidden="true">N</kbd></button>
            <button type="button" className="button button--ghost" aria-keyshortcuts="R" onClick={() => {
              capture.onRetryBeat();
              stopButtonRef.current?.focus();
            }}>Retry beat <kbd aria-hidden="true">R</kbd></button>
          </>
        )}
        <span className="sr-only" role="status" aria-live="polite">
          {announcement}
        </span>
        <span className="muted">{formatElapsed(capture.elapsedSeconds)}</span>
        {capture.state === "recording" && (
          <span className="muted studio-overlay__recording-label">Recording</span>
        )}
        {capture.state === "uploading" && (
          <span className="muted">{jobMessage ?? "Saving take…"}</span>
        )}
        {capture.takes.length > 0 && (
          <span className="muted">
            {capture.takes.length} {capture.takes.length === 1 ? "take" : "takes"}
          </span>
        )}
      </div>

      {scriptOpened && (
        <aside id="studio-script" className="studio-overlay__script" aria-label="Script panel">
          <div className="studio__head">
            <h3>Script</h3>
            <span className="muted">{words} words</span>
            <span className="muted">{readTime} read</span>
            <button type="button" className="button button--ghost" onClick={onUseTranscript}>
              Use Transcript
            </button>
            <button
              type="button"
              className="button button--ghost"
              onClick={() => setScriptOpened(false)}
            >
              Close Script
            </button>
          </div>
          <textarea
            className="editor studio__script"
            aria-label="Script"
            value={script}
            onChange={(event) => onScriptChange(event.target.value)}
            placeholder="Write or paste the script you will read…"
            spellCheck={false}
          />
          <SpokenLanguageControl
            value={language}
            loadError={languageError}
            onSave={onLanguageSave}
            disabled={capture.state === "recording" || capture.state === "uploading"}
            description="Spoken language cannot change while recording or uploading."
          />

          <details className="disclosure" open>
            <summary>Capture Settings</summary>
            <label className="field">
              Camera
              <select
                value={capture.cameraId ?? ""}
                onChange={(event) => capture.onCameraChange(event.target.value)}
              >
                <option value="">Default camera</option>
                {capture.cameras.map((device) => (
                  <option key={device.deviceId} value={device.deviceId}>
                    {device.label}
                  </option>
                ))}
              </select>
            </label>
            <label className="field">
              Microphone
              <select
                value={capture.microphoneId ?? ""}
                onChange={(event) => capture.onMicrophoneChange(event.target.value)}
              >
                <option value="">Default microphone</option>
                {capture.microphones.map((device) => (
                  <option key={device.deviceId} value={device.deviceId}>
                    {device.label}
                  </option>
                ))}
              </select>
            </label>
          </details>

          <details className="disclosure" open={takesOpen}>
            <summary>Takes</summary>
            {capture.takes.length === 0 ? (
              <p className="muted">No takes yet.</p>
            ) : (
              <ul className="studio-overlay__takes" aria-label="Takes">
                {capture.takes.map((take) => {
                  const draft = take.draft;
                  const canRetry = draft !== undefined && (
                    draft.retryable ||
                    (draft.detection && (language === "th" || language === "en"))
                  );
                  const hasSource = draft !== undefined && (
                    draft.sourceId !== null ||
                    draft.step === "registered" ||
                    draft.step === "transcribed"
                  );
                  const badge = draft === undefined
                    ? null
                    : draft.pending
                      ? "DRAFTING…"
                      : draft.state === "drafted"
                        ? "DRAFT READY"
                        : draft.state === "skipped"
                          ? "SKIPPED"
                          : "FAILED";
                  return (
                    <li key={take.id} className="studio-overlay__take">
                      <span className="studio-overlay__take-name">{take.fileName}</span>
                      <span className="muted">{formatElapsed(take.durationSeconds)}</span>
                      <div className="studio-overlay__take-details">
                        {badge !== null && (
                          <span className="studio-overlay__badge">{badge}</span>
                        )}
                        {draft?.state === "drafted" && draft.message !== null && (
                          <span className="muted">{draft.message}</span>
                        )}
                        {draft?.state === "drafted" && draft.ready && (
                          <button
                            type="button"
                            className="button button--ghost"
                            aria-label={`Open in Edit, ${take.fileName}`}
                            onClick={() => capture.onOpenDraft?.(take.id)}
                          >
                            Open in Edit
                          </button>
                        )}
                        {draft?.state === "skipped" && draft.message !== null && (
                          <span className="muted">{draft.message}</span>
                        )}
                        {draft?.state === "failed" && (
                          <>
                            <span className="muted">Draft failed. {draft.message ?? ""}</span>
                            {canRetry && (
                              <button
                                type="button"
                                className="button button--ghost"
                                aria-label={`Retry draft, ${take.fileName}`}
                                aria-disabled={draft.pending || undefined}
                                onClick={() => {
                                  if (draft.pending) return;
                                  capture.onRetryDraft?.(take.id);
                                }}
                              >
                                {draft.pending ? "Drafting…" : "Retry draft"}
                              </button>
                            )}
                            {draft.manual && hasSource && (
                              <button
                                type="button"
                                className="button button--ghost"
                                aria-label={`Edit take manually, ${take.fileName}`}
                                onClick={() => capture.onOpenDraft?.(take.id)}
                              >
                                Edit take manually
                              </button>
                            )}
                            {draft.detection && (
                              <>
                                <p className="muted">
                                  Set the project language, then retry the take.
                                </p>
                                <SpokenLanguageControl
                                  value={language}
                                  loadError={languageError}
                                  onSave={onLanguageSave}
                                />
                              </>
                            )}
                          </>
                        )}
                        <button
                          type="button"
                          className="button button--ghost"
                          onClick={() => onReview(take.id)}
                          disabled={reviewing}
                        >
                          {reviewing ? "Reviewing…" : "Review"}
                        </button>
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
          </details>

          {review !== null && (
            <details className="disclosure" open>
              <summary>Review</summary>
              <TakeReview
                beats={splitBeats(script)}
                alignment={review.alignment}
                takeUrl={takeUrl}
                onReread={onReread}
                onStatusChange={onStatusChange}
                onSeek={onSeek}
                llm={reviewLlm}
                cut={cut}
                onBuildCut={onBuildCut}
                onRenderCut={onRenderCut}
                rendering={rendering}
              />
            </details>
          )}
        </aside>
      )}
    </div>
  );
}
