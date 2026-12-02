import { useCallback, useEffect, useRef, useState } from "react";
import type { JobRecord } from "@verbal/core/browser";
import type { ProjectLanguage } from "@verbal/core/project-db";
import {
  buildPreview,
  confirmSpeech,
  getRecordedSpeechCost,
  quotePreview,
  type SpeechQuoteView,
} from "../lib/api-client";
import { notifyPreviewBuild } from "../lib/preview-ready";
import { useJobActions } from "./use-job";

/** The recorded cost of one speech job, or null when it is unknown. */
async function readRecordedCost(root: string, jobId: string): Promise<number | null> {
  const recorded = await getRecordedSpeechCost(root, jobId).catch(() => null);
  return recorded === null ? null : recorded.recordedPriceCents;
}

/**
 * Maps a finished speech job that is not done to one sentence with a next
 * step. Only a done job continues to the build.
 */
function speechOutcomeCopy(finished: JobRecord): PreviewFlowError {
  if (finished.status === "cancelled") {
    return {
      message: "Speech generation was cancelled.",
      detail: finished.error ?? "Speech generation was cancelled.",
    };
  }
  if (finished.status === "failed") {
    return previewErrorCopy(new Error(finished.error ?? "Speech generation failed."));
  }
  return {
    message: "Speech generation did not finish.",
    detail: finished.error ?? "Speech generation did not finish.",
  };
}

/** The spoken language of one preview quote. Auto never reaches the server. */
export type PreviewSpeechLanguage = "th" | "en";

/** The preview the build job published, with its reached loudness. */
export type PreviewReady = {
  sourceId: string;
  sequenceId: string;
  transcriptVersion: number;
  /** True when the build could not reach its loudness target. */
  loudnessCapped: boolean;
  /** The reached loudness in LUFS, or null when it was not measured. */
  loudnessLufs: number | null;
};

export type PreviewFlowState =
  | { stage: "idle" }
  | { stage: "choosing-language" }
  | { stage: "quoting" }
  | { stage: "quote"; quote: SpeechQuoteView; language: PreviewSpeechLanguage }
  | { stage: "confirming" }
  | { stage: "generating"; confirmedPriceCents: number }
  | { stage: "building"; confirmedPriceCents: number; recordedPriceCents: number | null }
  | {
      stage: "ready";
      preview: PreviewReady;
      language: PreviewSpeechLanguage;
      confirmedPriceCents: number;
      recordedPriceCents: number | null;
      loudnessCapped: boolean;
      loudnessLufs: number | null;
    }
  | {
      stage: "error";
      message: string;
      detail: string;
      confirmedPriceCents?: number;
      recordedPriceCents?: number | null;
    };

export type PreviewFlowError = { message: string; detail: string };

/**
 * Maps a quote, confirm or build failure to one sentence with a next step.
 *
 * The raw text stays in `detail` for the error panel; the message never
 * repeats server internals the creator cannot act on.
 */
export function previewErrorCopy(cause: unknown): PreviewFlowError {
  const detail = cause instanceof Error ? cause.message : String(cause);
  const text = detail.toLowerCase();

  if (text.includes("live speech is off")) {
    return {
      message: "Live speech is off. The owner must enable it before a preview with your voice.",
      detail,
    };
  }
  if (text.includes("no owner pricing")) {
    return { message: "The owner has not set speech pricing.", detail };
  }
  if (text.includes("set the project voice")) {
    return { message: "Set the project voice in Ingest settings first.", detail };
  }
  if (text.includes("own-voice")) {
    return {
      message: "Accept the own-voice sentence in the project settings first.",
      detail,
    };
  }
  if (text.includes("not approved this live language")) {
    return { message: "The owner has not approved this language for live speech.", detail };
  }
  if (text.includes("not approved this exact thai text")) {
    return { message: "The owner has not approved this Thai text for live speech.", detail };
  }
  if (text.includes("api key")) {
    return { message: "No speech engine is set up. Try again, or check the server log.", detail };
  }
  if (text.includes("no saved editor snapshot") || text.includes("no beats to speak")) {
    return { message: "There is no script to preview yet. Save a script first.", detail };
  }
  if (text.includes("already running")) {
    return {
      message: "A speech request is already running. Wait for it, then make a new quote.",
      detail,
    };
  }
  if (text.includes("not ready")) {
    return { message: "Some speech parts are not ready. Make a new quote.", detail };
  }
  if (text.includes("preview building is not available")) {
    return { message: "Preview building is not available in this runtime.", detail };
  }
  if (
    text.includes("quote") &&
    (text.includes("changed") ||
      text.includes("stale") ||
      text.includes("expired") ||
      text.includes("already used") ||
      text.includes("belongs to another project") ||
      text.includes("not available for this project"))
  ) {
    const first = detail.split(".")[0] ?? detail;
    return { message: `${first}. Make a new quote.`, detail };
  }
  if (text.includes("script changed") || text.includes("script or settings changed")) {
    return { message: "The script changed. Make a new quote.", detail };
  }
  return { message: "Something went wrong. Try again, or check the server log.", detail };
}

export type UsePreviewOptions = {
  root: string;
  projectLanguage: ProjectLanguage | null | undefined;
};

export type UsePreview = {
  state: PreviewFlowState;
  /** True while a quote, confirm or build runs. */
  busy: boolean;
  start: () => Promise<void>;
  chooseLanguage: (language: PreviewSpeechLanguage) => Promise<void>;
  confirm: () => Promise<void>;
  retry: () => Promise<void>;
  reset: () => void;
};

function readyPreview(result: unknown): PreviewReady {
  const record =
    typeof result === "object" && result !== null ? (result as Record<string, unknown>) : {};
  if (
    typeof record.sourceId !== "string" ||
    typeof record.sequenceId !== "string" ||
    typeof record.transcriptVersion !== "number"
  ) {
    throw new Error("The preview build finished without a preview source.");
  }
  const loudness = record["loudnessLufs"];
  return {
    sourceId: record.sourceId,
    sequenceId: record.sequenceId,
    transcriptVersion: record.transcriptVersion,
    loudnessCapped: record["loudnessCapped"] === true,
    loudnessLufs: typeof loudness === "number" && Number.isFinite(loudness) ? loudness : null,
  };
}

/**
 * The preview-with-voice flow: language, quote, one paid confirm, build.
 *
 * Each step waits for the creator; the quote is shown before any confirm, and
 * only the confirm button starts the paid confirm. Job waits go through the
 * shared poller, never through a timer in a component. The flow is keyed by
 * the project root: a root change drops every in-flight reply and resets.
 */
export function usePreview({ root, projectLanguage }: UsePreviewOptions): UsePreview {
  const { pollJob } = useJobActions();
  const [state, setState] = useState<PreviewFlowState>({ stage: "idle" });
  const runRef = useRef(0);
  const rootRef = useRef(root);
  const quoteRef = useRef<{ quote: SpeechQuoteView; language: PreviewSpeechLanguage } | null>(null);

  // A new project starts a new flow; a delayed reply for the old root is stale.
  useEffect(() => {
    if (rootRef.current === root) {
      return;
    }
    rootRef.current = root;
    runRef.current += 1;
    quoteRef.current = null;
    setState({ stage: "idle" });
  }, [root]);

  /** Drops a reply for an older run or an older project. */
  function isStaleRun(run: number, runRoot: string): boolean {
    return runRef.current !== run || rootRef.current !== runRoot;
  }

  const requestQuote = useCallback(
    async (language: PreviewSpeechLanguage, run: number, runRoot: string): Promise<void> => {
      quoteRef.current = null;
      setState({ stage: "quoting" });
      try {
        const quoted = await quotePreview({ root: runRoot, language });
        if (isStaleRun(run, runRoot)) return;
        quoteRef.current = { quote: quoted, language };
        setState({ stage: "quote", quote: quoted, language });
      } catch (cause) {
        if (isStaleRun(run, runRoot)) return;
        setState({ stage: "error", ...previewErrorCopy(cause) });
      }
    },
    [],
  );

  const start = useCallback(async (): Promise<void> => {
    const run = runRef.current + 1;
    runRef.current = run;
    quoteRef.current = null;
    const runRoot = rootRef.current;
    if (projectLanguage === "th" || projectLanguage === "en") {
      await requestQuote(projectLanguage, run, runRoot);
      return;
    }
    setState({ stage: "choosing-language" });
  }, [projectLanguage, requestQuote]);

  const chooseLanguage = useCallback(
    async (language: PreviewSpeechLanguage): Promise<void> => {
      const run = runRef.current + 1;
      runRef.current = run;
      await requestQuote(language, run, rootRef.current);
    },
    [requestQuote],
  );

  const startBuild = useCallback(
    async (input: {
      quoted: SpeechQuoteView;
      language: PreviewSpeechLanguage;
      quoteId: string | "all-cached";
      run: number;
      runRoot: string;
      confirmedPriceCents: number;
      recordedPriceCents: number | null;
    }): Promise<void> => {
      const { quoted, language, quoteId, run, runRoot, confirmedPriceCents, recordedPriceCents } =
        input;
      if (quoted.scriptRevision === null || quoted.beats === null) {
        setState({
          stage: "error",
          ...previewErrorCopy(new Error("The quote is missing its script. Make a new quote.")),
          confirmedPriceCents,
          recordedPriceCents,
        });
        return;
      }
      setState({ stage: "building", confirmedPriceCents, recordedPriceCents });
      try {
        const { jobId } = await buildPreview({
          root: runRoot,
          quoteId,
          language,
          scriptRevision: quoted.scriptRevision,
          beats: quoted.beats,
        });
        // Deliver watches this channel so a build that finishes in another
        // workspace still refetches the pointer.
        notifyPreviewBuild(runRoot, jobId);
        const finished = await pollJob(jobId);
        if (isStaleRun(run, runRoot)) return;
        if (finished.status === "failed") {
          setState({
            stage: "error",
            ...previewErrorCopy(new Error(finished.error ?? "The preview build failed.")),
            confirmedPriceCents,
            recordedPriceCents,
          });
          return;
        }
        const preview = readyPreview(finished.result);
        setState({
          stage: "ready",
          preview,
          language,
          confirmedPriceCents,
          recordedPriceCents,
          loudnessCapped: preview.loudnessCapped,
          loudnessLufs: preview.loudnessLufs,
        });
      } catch (cause) {
        if (isStaleRun(run, runRoot)) return;
        setState({
          stage: "error",
          ...previewErrorCopy(cause),
          confirmedPriceCents,
          recordedPriceCents,
        });
      }
    },
    [pollJob],
  );

  const confirm = useCallback(async (): Promise<void> => {
    const run = runRef.current;
    const runRoot = rootRef.current;
    const quoted = quoteRef.current;
    if (quoted === null) return;
    if (quoted.quote.state === "all-cached") {
      await startBuild({
        quoted: quoted.quote,
        language: quoted.language,
        quoteId: "all-cached",
        run,
        runRoot,
        confirmedPriceCents: 0,
        recordedPriceCents: 0,
      });
      return;
    }
    if (quoted.quote.quoteId === null) {
      setState({
        stage: "error",
        ...previewErrorCopy(new Error("The quote is missing its id. Make a new quote.")),
      });
      return;
    }
    const quoteId = quoted.quote.quoteId;
    setState({ stage: "confirming" });
    try {
      const confirmed = await confirmSpeech(
        runRoot,
        quoteId,
        crypto.randomUUID(),
      );
      if (isStaleRun(run, runRoot)) return;
      if ("ready" in confirmed) {
        await startBuild({
          quoted: quoted.quote,
          language: quoted.language,
          quoteId,
          run,
          runRoot,
          confirmedPriceCents: 0,
          recordedPriceCents: 0,
        });
        return;
      }
      const confirmedPriceCents = confirmed.confirmedPriceCents;
      setState({ stage: "generating", confirmedPriceCents });
      let finished: JobRecord;
      try {
        finished = await pollJob(confirmed.jobId);
      } catch {
        if (isStaleRun(run, runRoot)) return;
        const recorded = await readRecordedCost(runRoot, confirmed.jobId);
        if (isStaleRun(run, runRoot)) return;
        setState({
          stage: "error",
          ...previewErrorCopy(new Error("The speech generation poll failed. Try again.")),
          confirmedPriceCents,
          recordedPriceCents: recorded,
        });
        return;
      }
      if (isStaleRun(run, runRoot)) return;
      if (finished.status !== "done") {
        const recorded = await readRecordedCost(runRoot, confirmed.jobId);
        if (isStaleRun(run, runRoot)) return;
        setState({
          stage: "error",
          ...speechOutcomeCopy(finished),
          confirmedPriceCents,
          recordedPriceCents: recorded,
        });
        return;
      }
      const recorded = await readRecordedCost(runRoot, confirmed.jobId);
      if (isStaleRun(run, runRoot)) return;
      await startBuild({
        quoted: quoted.quote,
        language: quoted.language,
        quoteId,
        run,
        runRoot,
        confirmedPriceCents,
        recordedPriceCents: recorded,
      });
    } catch (cause) {
      if (isStaleRun(run, runRoot)) return;
      setState({ stage: "error", ...previewErrorCopy(cause) });
    }
  }, [pollJob, startBuild]);

  const retry = useCallback(async (): Promise<void> => {
    const run = runRef.current + 1;
    runRef.current = run;
    quoteRef.current = null;
    const runRoot = rootRef.current;
    if (projectLanguage === "th" || projectLanguage === "en") {
      await requestQuote(projectLanguage, run, runRoot);
      return;
    }
    setState({ stage: "choosing-language" });
  }, [projectLanguage, requestQuote]);

  const reset = useCallback((): void => {
    runRef.current += 1;
    quoteRef.current = null;
    setState({ stage: "idle" });
  }, []);

  const busy =
    state.stage === "quoting" ||
    state.stage === "confirming" ||
    state.stage === "generating" ||
    state.stage === "building";

  return { state, busy, start, chooseLanguage, confirm, retry, reset };
}
