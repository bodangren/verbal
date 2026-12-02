import { useCallback, useRef, useState } from "react";
import type { ProjectLanguage } from "@verbal/core/project-db";
import {
  buildPreview,
  confirmSpeech,
  quotePreview,
  type SpeechQuoteView,
} from "../lib/api-client";
import { useJobActions } from "./use-job";

/** The spoken language of one preview quote. Auto never reaches the server. */
export type PreviewSpeechLanguage = "th" | "en";

/** The preview the build job published. */
export type PreviewReady = {
  sourceId: string;
  sequenceId: string;
  transcriptVersion: number;
};

export type PreviewFlowState =
  | { stage: "idle" }
  | { stage: "choosing-language" }
  | { stage: "quoting" }
  | { stage: "quote"; quote: SpeechQuoteView; language: PreviewSpeechLanguage }
  | { stage: "confirming" }
  | { stage: "building" }
  | { stage: "ready"; preview: PreviewReady; language: PreviewSpeechLanguage }
  | { stage: "error"; message: string; detail: string };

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
  return {
    sourceId: record.sourceId,
    sequenceId: record.sequenceId,
    transcriptVersion: record.transcriptVersion,
  };
}

/**
 * The preview-with-voice flow: language, quote, one paid confirm, build.
 *
 * Each step waits for the creator; the quote is shown before any confirm, and
 * only the confirm button starts the paid confirm. Job waits go through the
 * shared poller, never through a timer in a component.
 */
export function usePreview({ root, projectLanguage }: UsePreviewOptions): UsePreview {
  const { pollJob } = useJobActions();
  const [state, setState] = useState<PreviewFlowState>({ stage: "idle" });
  const runRef = useRef(0);
  const quoteRef = useRef<{ quote: SpeechQuoteView; language: PreviewSpeechLanguage } | null>(null);

  /** Drops a reply for an older project once another project is open. */
  function isStaleRun(run: number): boolean {
    return runRef.current !== run;
  }

  const requestQuote = useCallback(
    async (language: PreviewSpeechLanguage, run: number): Promise<void> => {
      quoteRef.current = null;
      setState({ stage: "quoting" });
      try {
        const quoted = await quotePreview({ root, language });
        if (isStaleRun(run)) return;
        quoteRef.current = { quote: quoted, language };
        setState({ stage: "quote", quote: quoted, language });
      } catch (cause) {
        if (isStaleRun(run)) return;
        setState({ stage: "error", ...previewErrorCopy(cause) });
      }
    },
    [root],
  );

  const start = useCallback(async (): Promise<void> => {
    const run = runRef.current + 1;
    runRef.current = run;
    quoteRef.current = null;
    if (projectLanguage === "th" || projectLanguage === "en") {
      await requestQuote(projectLanguage, run);
      return;
    }
    setState({ stage: "choosing-language" });
  }, [projectLanguage, requestQuote]);

  const chooseLanguage = useCallback(
    async (language: PreviewSpeechLanguage): Promise<void> => {
      const run = runRef.current + 1;
      runRef.current = run;
      await requestQuote(language, run);
    },
    [requestQuote],
  );

  const startBuild = useCallback(
    async (
      quoted: SpeechQuoteView,
      language: PreviewSpeechLanguage,
      quoteId: string | "all-cached",
      run: number,
    ): Promise<void> => {
      if (quoted.scriptRevision === null || quoted.beats === null) {
        setState({
          stage: "error",
          ...previewErrorCopy(new Error("The quote is missing its script. Make a new quote.")),
        });
        return;
      }
      setState({ stage: "building" });
      try {
        const { jobId } = await buildPreview({
          root,
          quoteId,
          language,
          scriptRevision: quoted.scriptRevision,
          beats: quoted.beats,
        });
        const finished = await pollJob(jobId);
        if (isStaleRun(run)) return;
        if (finished.status === "failed") {
          setState({
            stage: "error",
            ...previewErrorCopy(new Error(finished.error ?? "The preview build failed.")),
          });
          return;
        }
        setState({ stage: "ready", preview: readyPreview(finished.result), language });
      } catch (cause) {
        if (isStaleRun(run)) return;
        setState({ stage: "error", ...previewErrorCopy(cause) });
      }
    },
    [pollJob, root],
  );

  const confirm = useCallback(async (): Promise<void> => {
    const run = runRef.current;
    const quoted = quoteRef.current;
    if (quoted === null) return;
    if (quoted.quote.state === "all-cached") {
      await startBuild(quoted.quote, quoted.language, "all-cached", run);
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
        root,
        quoteId,
        crypto.randomUUID(),
      );
      if (isStaleRun(run)) return;
      if ("ready" in confirmed) {
        await startBuild(quoted.quote, quoted.language, quoteId, run);
        return;
      }
      const finished = await pollJob(confirmed.jobId);
      if (isStaleRun(run)) return;
      if (finished.status === "failed") {
        setState({
          stage: "error",
          ...previewErrorCopy(new Error(finished.error ?? "Speech generation failed.")),
        });
        return;
      }
      await startBuild(quoted.quote, quoted.language, quoteId, run);
    } catch (cause) {
      if (isStaleRun(run)) return;
      setState({ stage: "error", ...previewErrorCopy(cause) });
    }
  }, [pollJob, root, startBuild]);

  const retry = useCallback(async (): Promise<void> => {
    const run = runRef.current + 1;
    runRef.current = run;
    quoteRef.current = null;
    if (projectLanguage === "th" || projectLanguage === "en") {
      await requestQuote(projectLanguage, run);
      return;
    }
    setState({ stage: "choosing-language" });
  }, [projectLanguage, requestQuote]);

  const reset = useCallback((): void => {
    runRef.current += 1;
    quoteRef.current = null;
    setState({ stage: "idle" });
  }, []);

  const busy = state.stage === "quoting" || state.stage === "confirming" || state.stage === "building";

  return { state, busy, start, chooseLanguage, confirm, retry, reset };
}
