import { useEffect, useRef, type RefObject } from "react";
import type { ProjectLanguage } from "@verbal/core/project-db";
import { notifyPreviewReady } from "../lib/preview-ready";
import { usePreview, type PreviewSpeechLanguage } from "../hooks/use-preview";

export type PreviewVoicePanelProps = {
  root: string;
  projectLanguage: ProjectLanguage | null | undefined;
};

const LANGUAGE_LABEL: Record<PreviewSpeechLanguage, string> = {
  th: "Thai",
  en: "English",
};

function formatPrice(priceCents: number): string {
  return `$${(priceCents / 100).toFixed(2)}`;
}

function formatRecorded(priceCents: number | null): string {
  return priceCents === null ? "unknown" : formatPrice(priceCents);
}

/** The reached loudness when the build could not hit its target, else null. */
function loudnessCopy(capped: boolean, lufs: number | null): string | null {
  if (!capped) {
    return null;
  }
  if (lufs === null) {
    return "Loudness: below the measurable range (target -16; limited to avoid clipping)";
  }
  return `Loudness: ${lufs.toFixed(1)} LUFS (target -16; limited to avoid clipping)`;
}

/**
 * The preview-with-voice action: language, quote, one paid confirm, build.
 *
 * The quote is shown before any confirm. Nothing confirms without the
 * creator pressing the confirm button; an all-cached quote skips the paid
 * confirm and builds at once.
 */
export function PreviewVoicePanel({ root, projectLanguage }: PreviewVoicePanelProps) {
  const { state, busy, start, chooseLanguage, confirm, retry, reset } = usePreview({
    root,
    projectLanguage,
  });
  const quoteRef = useRef<HTMLElement | null>(null);
  const errorRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (state.stage === "quote") {
      quoteRef.current?.focus();
    }
  }, [state.stage]);

  useEffect(() => {
    if (state.stage === "error") {
      errorRef.current?.focus();
    }
  }, [state.stage]);

  useEffect(() => {
    if (state.stage === "ready") {
      notifyPreviewReady(root);
    }
  }, [state.stage, root]);

  return (
    <section className="card" aria-label="Preview with my voice">
      <h3>Preview with my voice</h3>

      {state.stage === "idle" && (
        <>
          <p className="muted">Hear the planned video read by your cloned voice.</p>
          <div className="toolbar">
            <button
              type="button"
              className="button button--primary"
              onClick={() => void start()}
            >
              Preview with my voice
            </button>
          </div>
        </>
      )}

      {state.stage === "choosing-language" && (
        <>
          <p className="muted">Choose the language to speak. Nothing is detected.</p>
          <div className="toolbar" role="group" aria-label="Preview language">
            <button
              type="button"
              className="button button--ghost"
              onClick={() => void chooseLanguage("th")}
            >
              Thai
            </button>
            <button
              type="button"
              className="button button--ghost"
              onClick={() => void chooseLanguage("en")}
            >
              English
            </button>
          </div>
        </>
      )}

      {state.stage === "quoting" && <p className="muted">Getting the price…</p>}

      {state.stage === "quote" && (
        <QuoteView
          ref={quoteRef}
          language={state.language}
          state={state.quote.state}
          beats={state.quote.beats?.length ?? state.quote.parts.length}
          characters={state.quote.characters}
          priceCents={state.quote.priceCents}
          model={state.quote.model}
          voiceId={state.quote.voiceId}
          pricingRevision={state.quote.pricingRevision}
          expiresAt={state.quote.expiresAt}
          cachedParts={state.quote.parts.filter((part) => part.cached).length}
          partCount={state.quote.parts.length}
          busy={busy}
          onConfirm={() => void confirm()}
          onCancel={reset}
        />
      )}

      {state.stage === "confirming" && <p className="muted">Confirming the quote…</p>}

      {state.stage === "generating" && (
        <div className="export-busy">
          <span className="export-busy__label">Generating the voice…</span>
          <progress aria-label="Voice generation progress" max={100} />
          <p className="muted">{`Confirmed ${formatPrice(state.confirmedPriceCents)}`}</p>
        </div>
      )}

      {state.stage === "building" && (
        <div className="export-busy">
          <span className="export-busy__label">Building the preview…</span>
          <progress aria-label="Preview build progress" max={100} />
          <p className="muted">{`Confirmed ${formatPrice(state.confirmedPriceCents)} · Recorded: ${formatRecorded(state.recordedPriceCents)}`}</p>
        </div>
      )}

      {state.stage === "ready" && (
        <>
          <p className="muted">Preview (synthetic voice) is ready.</p>
          <p className="muted">{`Confirmed ${formatPrice(state.confirmedPriceCents)} · Recorded: ${formatRecorded(state.recordedPriceCents)}`}</p>
          {loudnessCopy(state.loudnessCapped, state.loudnessLufs) !== null && (
            <p className="muted">{loudnessCopy(state.loudnessCapped, state.loudnessLufs)}</p>
          )}
          <div className="toolbar">
            <button type="button" className="button button--ghost" onClick={reset}>
              Preview again
            </button>
          </div>
        </>
      )}

      {state.stage === "error" && (
        <div
          ref={errorRef}
          className="pane-alert"
          role="alert"
          tabIndex={-1}
        >
          <p className="pane-alert__message">{state.message}</p>
          {(state.confirmedPriceCents !== undefined ||
            state.recordedPriceCents !== undefined) && (
            <p className="muted">
              {state.confirmedPriceCents !== undefined &&
                `Confirmed ${formatPrice(state.confirmedPriceCents)}`}
              {state.confirmedPriceCents !== undefined &&
                state.recordedPriceCents !== undefined &&
                " · "}
              {state.recordedPriceCents !== undefined &&
                `Recorded: ${formatRecorded(state.recordedPriceCents)}`}
            </p>
          )}
          <details className="export-error__detail">
            <summary>Error detail</summary>
            <pre className="pane-alert__detail">{state.detail}</pre>
          </details>
          <div className="toolbar">
            <button
              type="button"
              className="button button--primary"
              onClick={() => void retry()}
            >
              Get a new quote
            </button>
            <button type="button" className="button button--ghost" onClick={reset}>
              Start over
            </button>
          </div>
        </div>
      )}
    </section>
  );
}

type QuoteViewProps = {
  language: PreviewSpeechLanguage;
  state: "quoted" | "all-cached";
  beats: number;
  characters: number;
  priceCents: number;
  model: string;
  voiceId: string;
  pricingRevision: number;
  expiresAt: string | null;
  cachedParts: number;
  partCount: number;
  busy: boolean;
  onConfirm: () => void;
  onCancel: () => void;
  ref: RefObject<HTMLElement | null>;
};

function QuoteView({
  language,
  state,
  beats,
  characters,
  priceCents,
  model,
  voiceId,
  pricingRevision,
  expiresAt,
  cachedParts,
  partCount,
  busy,
  onConfirm,
  onCancel,
  ref,
}: QuoteViewProps) {
  const allCached = state === "all-cached";
  return (
    <article ref={ref} className="preview-quote" role="region" aria-label="Preview quote" tabIndex={-1}>
      <p className="muted">
        {LANGUAGE_LABEL[language]} · {beats} {beats === 1 ? "beat" : "beats"} ·{" "}
        Estimated {allCached ? "No charge." : formatPrice(priceCents)}
      </p>
      <p className="muted">
        {characters} {characters === 1 ? "character" : "characters"} · model {model} · voice{" "}
        {voiceId} · pricing revision {pricingRevision}
      </p>
      <p className="muted">{expiresAt === null ? "No expiry." : `Expires ${expiresAt}.`}</p>
      {cachedParts > 0 && (
        <p className="muted">
          {cachedParts} of {partCount} parts are cached and cost nothing.
        </p>
      )}
      <div className="toolbar">
        <button
          type="button"
          className="button button--primary"
          disabled={busy}
          onClick={onConfirm}
        >
          {allCached ? "Build preview" : `Confirm ${formatPrice(priceCents)}`}
        </button>
        <button
          type="button"
          className="button button--ghost"
          disabled={busy}
          onClick={onCancel}
        >
          Cancel
        </button>
      </div>
    </article>
  );
}
