import { useCallback, useEffect, useRef, useState } from "react";
import type { JobRecord } from "@verbal/core/browser";
import type { PunchInOperation, Target } from "@verbal/sequence";
import { punchInTextError } from "@verbal/takes";
import {
  confirmSpeech,
  getRecordedSpeechCost,
  hearSpeech,
  quoteSpeech,
  speechAssetUrl,
  type HearSpeechResult,
  type SequenceOperationResult,
  type SpeechQuotePartView,
  type SpeechQuoteView,
} from "../lib/api-client";
import { useJobActions } from "../hooks/use-job";

export type PunchInFix = {
  targets: Target[];
  text: string;
};

export type PunchInCard = {
  takeId: string;
  scriptRevision: string;
  beatId: string;
};

export type PunchInPanelProps = {
  root: string;
  /** Null when the project language is unknown: the panel asks first and quotes nothing before the choice. */
  language: "th" | "en" | null;
  /** Absent for a transcript selection; the caller posts the op without a card. */
  card?: PunchInCard;
  fix: PunchInFix;
  sequenceId: string;
  expectedRevision: number;
  transcriptVersion: number;
  onInsert: (op: PunchInOperation) => Promise<SequenceOperationResult>;
  onClose: () => void;
  onInserted: () => void;
};

export type PunchInStage =
  | { stage: "choosing-language" }
  | { stage: "quoting" }
  | { stage: "quote"; quote: SpeechQuoteView }
  | { stage: "confirming"; quote: SpeechQuoteView }
  | { stage: "generating"; quote: SpeechQuoteView; confirmedPriceCents: number }
  | { stage: "ready-to-hear"; quote: SpeechQuoteView; confirmedPriceCents: number; recordedPriceCents: number | null; durationSeconds: number | null }
  | { stage: "hearing"; quote: SpeechQuoteView; confirmedPriceCents: number; recordedPriceCents: number | null }
  | {
      stage: "too-long";
      quote: SpeechQuoteView;
      durationSeconds: number;
      confirmedPriceCents: number;
      recordedPriceCents: number | null;
    }
  /** The used quote is set aside; a fresh quote is required before confirming. */
  | { stage: "editing" }
  | {
      stage: "listened";
      quote: SpeechQuoteView;
      confirmedPriceCents: number;
      recordedPriceCents: number | null;
      heard: HearSpeechResult & { assetId: string; durationSeconds: number };
    }
  | { stage: "inserting" }
  | {
      stage: "error";
      message: string;
      detail: string;
      action: "hear" | "quote" | "close";
      quote: SpeechQuoteView | null;
      confirmedPriceCents?: number;
      recordedPriceCents?: number | null;
    };

function formatPrice(priceCents: number): string {
  return `$${(priceCents / 100).toFixed(2)}`;
}

function formatRecorded(priceCents: number | null): string {
  return priceCents === null ? "unknown" : formatPrice(priceCents);
}

/**
 * Maps a quote, confirm, hear or insert failure to one sentence with a next
 * step. Heard refusals keep their server message and offer a new Hear; they
 * never retry on their own.
 */
export function punchInErrorCopy(cause: unknown): {
  message: string;
  detail: string;
  action: "hear" | "quote" | "close";
} {
  const detail = cause instanceof Error ? cause.message : String(cause);
  const text = detail.toLowerCase();
  if (text.includes("shorten the text")) {
    return { message: detail, detail, action: "quote" };
  }
  if (
    text.includes("heard-not-ready") ||
    text.includes("heard-expired") ||
    text.includes("heard-mismatch") ||
    text.includes("make a new hear") ||
    text.includes("the hear is not ready") ||
    text.includes("the hear expired") ||
    text.includes("the hear failed") ||
    text.includes("the heard clip")
  ) {
    const first = detail.split(".")[0] ?? detail;
    return { message: `${first}.`, detail, action: "hear" };
  }
  if (text.includes("at most 25 words")) {
    return { message: "A punch-in holds at most 25 words. Shorten the text.", detail, action: "quote" };
  }
  if (text.includes("one sentence")) {
    return { message: "A punch-in holds one sentence only.", detail, action: "quote" };
  }
  if (text.includes("the card")) {
    return { message: "The card changed. Check the card again.", detail, action: "close" };
  }
  if (text.includes("the sequence changed") || text.includes("stale revision")) {
    return { message: "The sequence changed. Close and start again.", detail, action: "close" };
  }
  if (text.includes("quote") && (text.includes("stale") || text.includes("expired") || text.includes("changed"))) {
    return { message: "The quote changed. Make a new quote.", detail, action: "quote" };
  }
  return { message: "Something went wrong. Try again, or check the server log.", detail, action: "quote" };
}

function heardAssetOf(result: unknown): { assetId: string; durationSeconds: number } | null {
  const record =
    typeof result === "object" && result !== null ? (result as Record<string, unknown>) : {};
  if (typeof record.assetId !== "string" || typeof record.durationSeconds !== "number") return null;
  return { assetId: record.assetId, durationSeconds: record.durationSeconds };
}

/** A generated clip runs longer than 10 s when the paid result stays cached (spec D11). */
const MAX_PUNCH_IN_CLIP_SECONDS = 10;

/** Sums the ready durations of quote parts, or null when any part has none. */
function quoteReadyDuration(parts: readonly SpeechQuotePartView[]): number | null {
  let total = 0;
  for (const part of parts) {
    if (typeof part.durationSeconds !== "number") return null;
    total += part.durationSeconds;
  }
  return total;
}

/** Sums the asset durations of one finished speech job, or null when any part has none. */
function speechResultDuration(result: unknown): number | null {
  const record =
    typeof result === "object" && result !== null ? (result as Record<string, unknown>) : {};
  const assets = record.assets;
  if (!Array.isArray(assets) || assets.length === 0) return null;
  let total = 0;
  for (const asset of assets) {
    const entry =
      typeof asset === "object" && asset !== null ? (asset as Record<string, unknown>) : {};
    if (typeof entry.durationSeconds !== "number") return null;
    total += entry.durationSeconds;
  }
  return total;
}

/** The D11 sentence for a generated clip over 10 s. */
function tooLongMessage(durationSeconds: number): string {
  return `This clip is ${durationSeconds.toFixed(1)} s. Shorten the text to 10 s or less.`;
}

async function readRecordedCost(root: string, jobId: string): Promise<number | null> {
  const recorded = await getRecordedSpeechCost(root, jobId).catch(() => null);
  return recorded === null ? null : recorded.recordedPriceCents;
}

/**
 * The Fix-with-my-voice flow: quote, explicit confirm on click only, Hear,
 * listen, then Insert. Each step waits for the creator; confirm and Hear run
 * only on their button. Heard refusals show at once with a "Make a new Hear"
 * action and never retry silently. The panel sends the matched asset id from
 * the Hear job result.
 */
export function PunchInPanel({
  root,
  language,
  card,
  fix,
  sequenceId,
  expectedRevision,
  transcriptVersion,
  onInsert,
  onClose,
  onInserted,
}: PunchInPanelProps) {
  const { pollJob } = useJobActions();
  const [stage, setStage] = useState<PunchInStage>({ stage: "quoting" });
  const [text, setText] = useState(fix.text);
  const [cover, setCover] = useState<"auto" | "keep-picture">("auto");
  const [chosenLanguage, setChosenLanguage] = useState<"th" | "en" | null>(null);
  const quotedText = useRef(fix.text);
  const runRef = useRef(0);
  const insertedRef = useRef(false);
  const title = card === undefined ? "Punch in" : "Fix with my voice";

  const requestQuote = useCallback(
    async (quoteText: string) => {
      const activeLanguage = language ?? chosenLanguage;
      if (activeLanguage === null) {
        setStage({ stage: "choosing-language" });
        return;
      }
      const limit = punchInTextError(quoteText, activeLanguage);
      if (limit !== null) {
        setStage({ stage: "error", message: limit, detail: limit, action: "quote", quote: null });
        return;
      }
      const run = runRef.current + 1;
      runRef.current = run;
      quotedText.current = quoteText;
      setStage({ stage: "quoting" });
      try {
        const quoted = await quoteSpeech({
          root,
          purpose: "punch-in",
          language: activeLanguage,
          text: quoteText,
          sequenceId,
          expectedRevision,
          transcriptVersion,
          targets: fix.targets,
          ...(card === undefined
            ? {}
            : { card: { takeId: card.takeId, scriptRevision: card.scriptRevision, beatId: card.beatId } }),
        });
        if (runRef.current !== run) return;
        setStage({ stage: "quote", quote: quoted });
      } catch (cause) {
        if (runRef.current !== run) return;
        setStage({ stage: "error", ...punchInErrorCopy(cause), quote: null });
      }
    },
    [root, language, chosenLanguage, fix, sequenceId, expectedRevision, transcriptVersion, card],
  );

  const chooseLanguage = useCallback(
    (next: "th" | "en") => {
      setChosenLanguage(next);
    },
    [],
  );

  useEffect(() => {
    insertedRef.current = false;
    const run = runRef.current + 1;
    runRef.current = run;
    quotedText.current = fix.text;
    void (async () => {
      const activeLanguage = language ?? chosenLanguage;
      if (activeLanguage === null) {
        if (runRef.current !== run) return;
        setStage({ stage: "choosing-language" });
        return;
      }
      const limit = punchInTextError(fix.text, activeLanguage);
      if (limit !== null) {
        if (runRef.current !== run) return;
        setStage({ stage: "error", message: limit, detail: limit, action: "quote", quote: null });
        return;
      }
      try {
        const quoted = await quoteSpeech({
          root,
          purpose: "punch-in",
          language: activeLanguage,
          text: fix.text,
          sequenceId,
          expectedRevision,
          transcriptVersion,
          targets: fix.targets,
          ...(card === undefined
            ? {}
            : { card: { takeId: card.takeId, scriptRevision: card.scriptRevision, beatId: card.beatId } }),
        });
        if (runRef.current !== run) return;
        setStage({ stage: "quote", quote: quoted });
      } catch (cause) {
        if (runRef.current !== run) return;
        setStage({ stage: "error", ...punchInErrorCopy(cause), quote: null });
      }
    })();
  }, [root, language, chosenLanguage, fix, sequenceId, expectedRevision, transcriptVersion, card]);

  const confirm = useCallback(async () => {
    if (stage.stage !== "quote") return;
    const { quote } = stage;
    const activeLanguage = language ?? chosenLanguage;
    const limit =
      activeLanguage === null ? "Choose Thai or English. Nothing is quoted yet." : punchInTextError(text, activeLanguage);
    if (limit !== null) {
      setStage({
        stage: "error",
        message: limit,
        detail: limit,
        action: "quote",
        quote,
      });
      return;
    }
    if (text !== quotedText.current) {
      await requestQuote(text);
      return;
    }
    const ready = (
      durationSeconds: number | null,
      confirmedPriceCents: number,
      recordedPriceCents: number | null,
    ) => {
      if (durationSeconds !== null && durationSeconds > MAX_PUNCH_IN_CLIP_SECONDS) {
        setStage({ stage: "too-long", quote, durationSeconds, confirmedPriceCents, recordedPriceCents });
        return;
      }
      setStage({ stage: "ready-to-hear", quote, confirmedPriceCents, recordedPriceCents, durationSeconds });
    };
    if (quote.state === "all-cached") {
      ready(quoteReadyDuration(quote.parts), 0, 0);
      return;
    }
    if (quote.quoteId === null) {
      setStage({ stage: "error", ...punchInErrorCopy(new Error("The quote is missing its id.")), quote });
      return;
    }
    const quoteId = quote.quoteId;
    const run = runRef.current;
    setStage({ stage: "confirming", quote });
    try {
      const confirmed = await confirmSpeech(root, quoteId, crypto.randomUUID());
      if (runRef.current !== run) return;
      if ("ready" in confirmed) {
        ready(quoteReadyDuration(confirmed.parts), 0, 0);
        return;
      }
      const confirmedPriceCents = confirmed.confirmedPriceCents;
      setStage({ stage: "generating", quote, confirmedPriceCents });
      let finished: JobRecord;
      try {
        finished = await pollJob(confirmed.jobId);
      } catch {
        if (runRef.current !== run) return;
        const recorded = await readRecordedCost(root, confirmed.jobId);
        if (runRef.current !== run) return;
        setStage({
          stage: "error",
          ...punchInErrorCopy(new Error("The speech generation poll failed. Try again.")),
          quote,
          confirmedPriceCents,
          recordedPriceCents: recorded,
        });
        return;
      }
      if (runRef.current !== run) return;
      const recorded = await readRecordedCost(root, confirmed.jobId);
      if (runRef.current !== run) return;
      if (finished.status !== "done") {
        setStage({
          stage: "error",
          ...punchInErrorCopy(new Error(finished.error ?? "Speech generation failed.")),
          quote,
          confirmedPriceCents,
          recordedPriceCents: recorded,
        });
        return;
      }
      ready(speechResultDuration(finished.result) ?? quoteReadyDuration(quote.parts), confirmedPriceCents, recorded);
    } catch (cause) {
      if (runRef.current !== run) return;
      setStage({ stage: "error", ...punchInErrorCopy(cause), quote });
    }
  }, [stage, root, pollJob, text, requestQuote, language, chosenLanguage]);

  const hear = useCallback(async () => {
    const base =
      stage.stage === "ready-to-hear"
        ? {
            quote: stage.quote,
            confirmedPriceCents: stage.confirmedPriceCents,
            recordedPriceCents: stage.recordedPriceCents,
          }
        : stage.stage === "error" && stage.quote !== null
          ? {
              quote: stage.quote,
              confirmedPriceCents: stage.confirmedPriceCents ?? 0,
              recordedPriceCents: stage.recordedPriceCents ?? null,
            }
          : null;
    if (base === null) return;
    const { quote, confirmedPriceCents, recordedPriceCents } = base;
    const run = runRef.current;
    setStage({ stage: "hearing", quote, confirmedPriceCents, recordedPriceCents });
    try {
      const activeLanguage = language ?? chosenLanguage;
      if (activeLanguage === null) {
        setStage({ stage: "choosing-language" });
        return;
      }
      const heard = await hearSpeech({
        root,
        targets: fix.targets,
        expectedRevision,
        sequenceId,
        transcriptVersion,
        ...(card === undefined
          ? {}
          : { card: { takeId: card.takeId, scriptRevision: card.scriptRevision, beatId: card.beatId } }),
        language: activeLanguage,
        text,
      });
      if (runRef.current !== run) return;
      const finished = await pollJob(heard.jobId);
      if (runRef.current !== run) return;
      if (finished.status !== "done") {
        setStage({
          stage: "error",
          ...punchInErrorCopy(new Error(finished.error ?? "Hearing failed.")),
          quote,
          confirmedPriceCents,
          recordedPriceCents,
        });
        return;
      }
      const asset = heardAssetOf(finished.result);
      if (asset === null) {
        setStage({
          stage: "error",
          ...punchInErrorCopy(new Error("Hearing finished without a matched clip.")),
          quote,
          confirmedPriceCents,
          recordedPriceCents,
        });
        return;
      }
      setStage({
        stage: "listened",
        quote,
        confirmedPriceCents,
        recordedPriceCents,
        heard: { ...heard, ...asset },
      });
    } catch (cause) {
      if (runRef.current !== run) return;
      setStage({ stage: "error", ...punchInErrorCopy(cause), quote, confirmedPriceCents, recordedPriceCents });
    }
  }, [stage, root, pollJob, fix, expectedRevision, sequenceId, transcriptVersion, card, language, chosenLanguage, text]);

  const insert = useCallback(async () => {
    if (stage.stage !== "listened") return;
    const { quote, heard, confirmedPriceCents, recordedPriceCents } = stage;
    const run = runRef.current;
    setStage({ stage: "inserting" });
    const outcome = await onInsert({
      kind: "punchIn",
      targets: fix.targets,
      assetId: heard.assetId,
      heardId: heard.heardId,
      transcriptVersion,
      heardSettingsHash: heard.heardSettingsHash,
      text,
      cover,
    }).catch((cause: unknown) => ({
      ok: false as const,
      status: 0,
      message: cause instanceof Error ? cause.message : String(cause),
    }));
    if (runRef.current !== run) return;
    if (!outcome.ok) {
      // A missing heard clip, a heard mismatch and a changed transcript all
      // ask for a new Hear (Story V3); the server sentence is shown as given.
      if (
        outcome.status === 409 &&
        "code" in outcome &&
        (outcome.code === "asset-missing" ||
          outcome.code === "heard-mismatch" ||
          outcome.code === "stale-transcript")
      ) {
        setStage({
          stage: "error",
          message: outcome.message,
          detail: outcome.message,
          action: "hear",
          quote,
          confirmedPriceCents,
          recordedPriceCents,
        });
        return;
      }
      if (outcome.status === 409 && "code" in outcome && outcome.code !== "stale-revision") {
        setStage({
          stage: "error",
          ...punchInErrorCopy(new Error(outcome.message)),
          quote,
          confirmedPriceCents,
          recordedPriceCents,
        });
        return;
      }
      if (outcome.status === 409) {
        setStage({
          stage: "error",
          message: "The sequence changed. Close and start again.",
          detail: "The sequence changed while the panel was open.",
          action: "close",
          quote,
          confirmedPriceCents,
          recordedPriceCents,
        });
        return;
      }
      if (outcome.status === 422 && "code" in outcome && outcome.code === "limit-duration") {
        setStage({
          stage: "error",
          ...punchInErrorCopy(new Error(outcome.message)),
          quote,
          confirmedPriceCents,
          recordedPriceCents,
        });
        return;
      }
      const message = "message" in outcome ? outcome.message : "The insert failed.";
      setStage({
        stage: "error",
        message,
        detail: message,
        action: "close",
        quote,
        confirmedPriceCents,
        recordedPriceCents,
      });
      return;
    }
    if (insertedRef.current) return;
    insertedRef.current = true;
    onInserted();
  }, [stage, fix, text, cover, transcriptVersion, onInsert, onInserted]);

  const busy =
    stage.stage === "quoting" ||
    stage.stage === "confirming" ||
    stage.stage === "generating" ||
    stage.stage === "hearing" ||
    stage.stage === "inserting";

  return (
    <div className="punch-in-panel" role="region" aria-label={title}>
      <h4>{title}</h4>
      {stage.stage === "choosing-language" && (
        <div>
          <p className="muted">Choose Thai or English. Nothing is quoted yet.</p>
          <div role="group" aria-label="Punch-in language">
            <button type="button" className="button" onClick={() => chooseLanguage("th")}>
              Thai
            </button>
            <button type="button" className="button" onClick={() => chooseLanguage("en")}>
              English
            </button>
          </div>
        </div>
      )}
      {stage.stage === "quoting" && <p className="muted">Estimating the cost…</p>}
      {(stage.stage === "quote" || stage.stage === "confirming") && (
        <>
          <p className="muted">Selected text: {fix.text}</p>
          <p className="muted">Estimated {formatPrice(stage.quote.priceCents)}</p>
          <p className="muted">
            {stage.quote.characters} characters · Voice {stage.quote.voiceId} · Model {stage.quote.model}
          </p>
          <p className="muted">
            Pricing revision {stage.quote.pricingRevision} · Expires{" "}
            {stage.quote.expiresAt === null ? "on use" : stage.quote.expiresAt}
          </p>
          <label>
            Correct text
            <input
              type="text"
              aria-label="Correct text"
              value={text}
              disabled={busy}
              onChange={(event) => setText(event.target.value)}
            />
          </label>
          <label>
            Cover
            <select
              aria-label="Cover"
              value={cover}
              disabled={busy}
              onChange={(event) =>
                setCover(event.target.value === "keep-picture" ? "keep-picture" : "auto")
              }
            >
              <option value="auto">Automatic cover</option>
              <option value="keep-picture">Keep picture</option>
            </select>
          </label>
          <button
            type="button"
            className="button"
            onClick={() => void confirm()}
            disabled={busy || stage.stage !== "quote"}
          >
            Confirm {formatPrice(stage.quote.priceCents)}
          </button>
        </>
      )}
      {stage.stage === "generating" && (
        <p className="muted">Confirmed {formatPrice(stage.confirmedPriceCents)}. Generating the voice…</p>
      )}
      {(stage.stage === "ready-to-hear" || stage.stage === "hearing") && (
        <div>
          <p className="muted">
            Estimated {formatPrice(stage.quote.priceCents)} · Confirmed{" "}
            {formatPrice(stage.confirmedPriceCents)} · Recorded: {formatRecorded(stage.recordedPriceCents)}
          </p>
          <button type="button" className="button" onClick={() => void hear()} disabled={busy}>
            Hear it
          </button>
        </div>
      )}
      {stage.stage === "too-long" && (
        <div role="alert">
          <p>{tooLongMessage(stage.durationSeconds)}</p>
          <p className="muted">
            Estimated {formatPrice(stage.quote.priceCents)} · Confirmed{" "}
            {formatPrice(stage.confirmedPriceCents)} · Recorded: {formatRecorded(stage.recordedPriceCents)}
          </p>
          <button
            type="button"
            className="button"
            onClick={() => setStage({ stage: "editing" })}
            disabled={busy}
          >
            Edit text
          </button>
          <button type="button" className="button" onClick={onClose} disabled={busy}>
            Keep cached take
          </button>
        </div>
      )}
      {stage.stage === "editing" && (
        <>
          <p className="muted">Edit the text, then make a new quote. The used quote cannot be confirmed again.</p>
          <label>
            Correct text
            <input
              type="text"
              aria-label="Correct text"
              value={text}
              disabled={busy}
              onChange={(event) => setText(event.target.value)}
            />
          </label>
          <button type="button" className="button" onClick={() => void requestQuote(text)} disabled={busy}>
            Make a new quote
          </button>
        </>
      )}
      {stage.stage === "listened" && (
        <div>
          <p className="muted">
            Estimated {formatPrice(stage.quote.priceCents)} · Confirmed{" "}
            {formatPrice(stage.confirmedPriceCents)} · Recorded: {formatRecorded(stage.recordedPriceCents)}
          </p>
          <audio controls src={speechAssetUrl(root, stage.heard.assetId)} aria-label="Heard clip" />
          <button type="button" className="button" onClick={() => void insert()} disabled={busy}>
            Insert the fix
          </button>
        </div>
      )}
      {stage.stage === "inserting" && <p className="muted">Inserting the fix…</p>}
      {stage.stage === "error" && (
        <div role="alert">
          <p>{stage.message}</p>
          {stage.detail !== stage.message && <p className="muted">{stage.detail}</p>}
          {stage.action === "quote" && (
            <label>
              Correct text
              <input
                type="text"
                aria-label="Correct text"
                value={text}
                disabled={busy}
                onChange={(event) => setText(event.target.value)}
              />
            </label>
          )}
          {stage.action === "hear" ? (
            <button type="button" className="button" onClick={() => void hear()} disabled={busy}>
              Make a new Hear
            </button>
          ) : stage.action === "quote" ? (
            <button type="button" className="button" onClick={() => void requestQuote(text)} disabled={busy}>
              Make a new quote
            </button>
          ) : (
            <button type="button" className="button" onClick={onClose} disabled={busy}>
              Close
            </button>
          )}
        </div>
      )}
      <button type="button" className="button button--ghost" onClick={onClose} disabled={busy}>
        Close
      </button>
    </div>
  );
}
