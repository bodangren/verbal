// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import type { JobRecord } from "@verbal/core/browser";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { JobProvider } from "./use-job";
import { usePreview } from "./use-preview";
import type { SpeechConfirmView, SpeechQuoteView } from "../lib/api-client";

const api = vi.hoisted(() => ({
  quotePreview: vi.fn(),
  confirmSpeech: vi.fn(),
  buildPreview: vi.fn(),
  getJob: vi.fn(),
  getRecordedSpeechCost: vi.fn(),
}));

vi.mock("../lib/api-client", () => api);

afterEach(cleanup);

function jobRecord(overrides: Partial<JobRecord> = {}): JobRecord {
  return {
    id: "job-1",
    kind: "speech",
    status: "done",
    createdAt: "2026-11-30T00:00:00.000Z",
    updatedAt: "2026-11-30T00:00:00.000Z",
    progress: 1,
    message: null,
    result: null,
    error: null,
    ...overrides,
  };
}

function quote(overrides: Partial<SpeechQuoteView> = {}): SpeechQuoteView {
  return {
    quoteId: "quote-1",
    state: "quoted",
    parts: [
      {
        ordinal: 0,
        requestKey: "key-1",
        characters: 6,
        priceCents: 60,
        cached: false,
        assetId: null,
        durationSeconds: null,
      },
    ],
    characters: 6,
    priceCents: 60,
    priceUsd: 0.6,
    currency: "USD",
    pricingRevision: 3,
    voiceConsentAt: "2026-11-30T00:00:00.000Z",
    expiresAt: "2026-11-30T00:15:00.000Z",
    cached: false,
    liveEnabled: false,
    liveNotice: "Live speech is off. The owner must enable it.",
    breakdown: null,
    model: "speech-2.8-hd",
    voiceId: "walkthrough-voice",
    scriptRevision: "rev-1",
    beats: [{ beatId: "b0", text: "Hello." }],
    ...overrides,
  };
}

function wrapper({ children }: { children: ReactNode }) {
  return <JobProvider>{children}</JobProvider>;
}

beforeEach(() => {
  for (const fn of Object.values(api)) fn.mockReset();
  api.getJob.mockImplementation(async (id: string) =>
    jobRecord({
      id,
      result: { sourceId: "src-1", sequenceId: "seq-1", transcriptVersion: 2 },
    }),
  );
  api.getRecordedSpeechCost.mockResolvedValue({ recordedPriceCents: 0 });
});

describe("usePreview", () => {
  it("starts idle and asks for a language only when the project language is auto", async () => {
    const { result } = renderHook(
      () => usePreview({ root: "/p", projectLanguage: "auto" }),
      { wrapper },
    );

    expect(result.current.state.stage).toBe("idle");

    await act(async () => {
      await result.current.start();
    });

    expect(result.current.state.stage).toBe("choosing-language");
    expect(api.quotePreview).not.toHaveBeenCalled();
  });

  it("quotes at once for a Thai project and never shows the language choice", async () => {
    api.quotePreview.mockResolvedValue(quote());
    const { result } = renderHook(
      () => usePreview({ root: "/p", projectLanguage: "th" }),
      { wrapper },
    );

    await act(async () => {
      await result.current.start();
    });

    await waitFor(() => expect(result.current.state.stage).toBe("quote"));
    expect(api.quotePreview).toHaveBeenCalledWith({ root: "/p", language: "th" });
  });

  it("quotes at once for an English project with the English language", async () => {
    api.quotePreview.mockResolvedValue(quote());
    const { result } = renderHook(
      () => usePreview({ root: "/p", projectLanguage: "en" }),
      { wrapper },
    );

    await act(async () => {
      await result.current.start();
    });

    await waitFor(() => expect(result.current.state.stage).toBe("quote"));
    expect(api.quotePreview).toHaveBeenCalledWith({ root: "/p", language: "en" });
  });

  it("quotes only after the user picks a language, without any detection", async () => {
    api.quotePreview.mockResolvedValue(quote());
    const { result } = renderHook(
      () => usePreview({ root: "/p", projectLanguage: "auto" }),
      { wrapper },
    );

    await act(async () => {
      await result.current.start();
    });
    expect(api.quotePreview).not.toHaveBeenCalled();

    await act(async () => {
      await result.current.chooseLanguage("en");
    });

    await waitFor(() => expect(result.current.state.stage).toBe("quote"));
    expect(api.quotePreview).toHaveBeenCalledTimes(1);
    expect(api.quotePreview).toHaveBeenCalledWith({ root: "/p", language: "en" });
  });

  it("never calls confirm before the user confirms the shown quote", async () => {
    api.quotePreview.mockResolvedValue(quote());
    api.confirmSpeech.mockResolvedValue({
      jobId: "speech-1",
      requestKeys: ["key-1"],
      confirmedPriceCents: 60,
    } satisfies SpeechConfirmView);
    api.buildPreview.mockResolvedValue({ jobId: "preview-1" });
    const { result } = renderHook(
      () => usePreview({ root: "/p", projectLanguage: "th" }),
      { wrapper },
    );

    await act(async () => {
      await result.current.start();
    });
    await waitFor(() => expect(result.current.state.stage).toBe("quote"));
    expect(api.confirmSpeech).not.toHaveBeenCalled();
    expect(api.buildPreview).not.toHaveBeenCalled();

    await act(async () => {
      await result.current.confirm();
    });

    await waitFor(() => expect(result.current.state.stage).toBe("ready"));
    expect(api.confirmSpeech).toHaveBeenCalledTimes(1);
  });

  it("builds at once for an all-cached quote without any paid confirm", async () => {
    api.quotePreview.mockResolvedValue(
      quote({ quoteId: null, state: "all-cached", priceCents: 0, priceUsd: 0 }),
    );
    api.buildPreview.mockResolvedValue({ jobId: "preview-1" });
    const { result } = renderHook(
      () => usePreview({ root: "/p", projectLanguage: "en" }),
      { wrapper },
    );

    await act(async () => {
      await result.current.start();
    });
    await waitFor(() => expect(result.current.state.stage).toBe("quote"));

    await act(async () => {
      await result.current.confirm();
    });

    await waitFor(() => expect(result.current.state.stage).toBe("ready"));
    expect(api.confirmSpeech).not.toHaveBeenCalled();
    expect(api.buildPreview).toHaveBeenCalledWith({
      root: "/p",
      quoteId: "all-cached",
      language: "en",
      scriptRevision: "rev-1",
      beats: [{ beatId: "b0", text: "Hello." }],
    });
  });

  it("reports the built preview source when the build job finishes", async () => {
    api.quotePreview.mockResolvedValue(quote());
    api.confirmSpeech.mockResolvedValue({ ready: true, parts: [] });
    api.buildPreview.mockResolvedValue({ jobId: "preview-1" });
    api.getJob.mockImplementation(async (id: string) =>
      jobRecord({
        id,
        kind: "preview",
        result: { sourceId: "src-1", sequenceId: "seq-1", transcriptVersion: 2 },
      }),
    );
    const { result } = renderHook(
      () => usePreview({ root: "/p", projectLanguage: "th" }),
      { wrapper },
    );

    await act(async () => {
      await result.current.start();
    });
    await waitFor(() => expect(result.current.state.stage).toBe("quote"));

    await act(async () => {
      await result.current.confirm();
    });

    await waitFor(() => expect(result.current.state.stage).toBe("ready"));
    expect(result.current.state).toMatchObject({
      stage: "ready",
      preview: { sourceId: "src-1", sequenceId: "seq-1", transcriptVersion: 2 },
    });
  });

  it("maps no voice set to a next step without the server detail", async () => {
    api.quotePreview.mockRejectedValue(new Error("Set the project voice before speech generation."));
    const { result } = renderHook(
      () => usePreview({ root: "/p", projectLanguage: "th" }),
      { wrapper },
    );

    await act(async () => {
      await result.current.start();
    });

    await waitFor(() => expect(result.current.state.stage).toBe("error"));
    expect(result.current.state).toMatchObject({
      stage: "error",
      message: "Set the project voice in Ingest settings first.",
    });
  });

  it("maps a stale quote to a new-quote step", async () => {
    api.quotePreview.mockResolvedValue(quote());
    api.confirmSpeech.mockRejectedValue(
      new Error("The script changed. Make a new quote."),
    );
    const { result } = renderHook(
      () => usePreview({ root: "/p", projectLanguage: "th" }),
      { wrapper },
    );

    await act(async () => {
      await result.current.start();
    });
    await waitFor(() => expect(result.current.state.stage).toBe("quote"));

    await act(async () => {
      await result.current.confirm();
    });

    await waitFor(() => expect(result.current.state.stage).toBe("error"));
    expect(result.current.state).toMatchObject({
      stage: "error",
      message: "The script changed. Make a new quote.",
    });
  });

  it("maps an empty script to the no-take step", async () => {
    api.quotePreview.mockRejectedValue(
      new Error("The script has no saved editor snapshot."),
    );
    const { result } = renderHook(
      () => usePreview({ root: "/p", projectLanguage: "en" }),
      { wrapper },
    );

    await act(async () => {
      await result.current.start();
    });

    await waitFor(() => expect(result.current.state.stage).toBe("error"));
    expect(result.current.state).toMatchObject({
      stage: "error",
      message: "There is no script to preview yet. Save a script first.",
    });
  });

  it("maps a stale preview build to a new-quote step", async () => {
    api.quotePreview.mockResolvedValue(quote());
    api.confirmSpeech.mockResolvedValue({ ready: true, parts: [] });
    api.buildPreview.mockRejectedValue(
      new Error("stale-preview-script: The script changed while the preview was building."),
    );
    const { result } = renderHook(
      () => usePreview({ root: "/p", projectLanguage: "th" }),
      { wrapper },
    );

    await act(async () => {
      await result.current.start();
    });
    await waitFor(() => expect(result.current.state.stage).toBe("quote"));

    await act(async () => {
      await result.current.confirm();
    });

    await waitFor(() => expect(result.current.state.stage).toBe("error"));
    const state = result.current.state;
    expect(state.stage).toBe("error");
    if (state.stage === "error") {
      expect(state.message).toContain("Make a new quote.");
    }
  });

  it("resets to idle and forgets the last quote", async () => {
    api.quotePreview.mockResolvedValue(quote());
    const { result } = renderHook(
      () => usePreview({ root: "/p", projectLanguage: "th" }),
      { wrapper },
    );

    await act(async () => {
      await result.current.start();
    });
    await waitFor(() => expect(result.current.state.stage).toBe("quote"));

    act(() => {
      result.current.reset();
    });

    expect(result.current.state.stage).toBe("idle");
  });

  it("carries the confirmed and recorded amounts from confirm to ready", async () => {
    api.quotePreview.mockResolvedValue(quote());
    api.confirmSpeech.mockResolvedValue({
      jobId: "speech-1",
      requestKeys: ["key-1"],
      confirmedPriceCents: 60,
    });
    api.getRecordedSpeechCost.mockResolvedValue({ recordedPriceCents: 5 });
    api.buildPreview.mockResolvedValue({ jobId: "preview-1" });
    const { result } = renderHook(
      () => usePreview({ root: "/p", projectLanguage: "th" }),
      { wrapper },
    );

    await act(async () => {
      await result.current.start();
    });
    await waitFor(() => expect(result.current.state.stage).toBe("quote"));

    await act(async () => {
      await result.current.confirm();
    });

    await waitFor(() => expect(result.current.state.stage).toBe("ready"));
    expect(api.getRecordedSpeechCost).toHaveBeenCalledWith("/p", "speech-1");
    expect(result.current.state).toMatchObject({
      stage: "ready",
      confirmedPriceCents: 60,
      recordedPriceCents: 5,
    });
  });

  it("ignores a delayed quote response after a project switch", async () => {
    let resolveQuote!: (value: SpeechQuoteView) => void;
    api.quotePreview.mockReturnValue(
      new Promise<SpeechQuoteView>((resolve) => {
        resolveQuote = resolve;
      }),
    );
    const { result, rerender } = renderHook(
      ({ root }: { root: string }) => usePreview({ root, projectLanguage: "th" }),
      { wrapper, initialProps: { root: "/p1" } },
    );

    let started!: Promise<void>;
    act(() => {
      started = result.current.start();
    });
    rerender({ root: "/p2" });
    await act(async () => {
      resolveQuote(quote());
      await started;
    });

    expect(result.current.state.stage).toBe("idle");
    expect(api.quotePreview).toHaveBeenCalledTimes(1);
    expect(api.quotePreview).toHaveBeenCalledWith({ root: "/p1", language: "th" });
  });

  it("shows the confirmed amount while the speech job runs", async () => {
    api.quotePreview.mockResolvedValue(quote());
    api.confirmSpeech.mockResolvedValue({
      jobId: "speech-1",
      requestKeys: ["key-1"],
      confirmedPriceCents: 60,
    });
    api.buildPreview.mockResolvedValue({ jobId: "preview-1" });
    let resolveSpeech!: (value: JobRecord) => void;
    const speechDone = new Promise<JobRecord>((resolve) => {
      resolveSpeech = resolve;
    });
    api.getJob.mockImplementation(async (id: string) => {
      if (id === "speech-1") {
        return speechDone;
      }
      return jobRecord({
        id,
        kind: "preview",
        result: { sourceId: "src-1", sequenceId: "seq-1", transcriptVersion: 2 },
      });
    });
    const { result } = renderHook(
      () => usePreview({ root: "/p", projectLanguage: "th" }),
      { wrapper },
    );

    await act(async () => {
      await result.current.start();
    });
    await waitFor(() => expect(result.current.state.stage).toBe("quote"));

    let confirmed: Promise<void>;
    await act(async () => {
      confirmed = result.current.confirm();
      await Promise.resolve();
    });
    await waitFor(() =>
      expect(result.current.state).toMatchObject({
        stage: "generating",
        confirmedPriceCents: 60,
      }),
    );

    await act(async () => {
      resolveSpeech(jobRecord({ id: "speech-1", kind: "speech" }));
      await confirmed!;
    });

    await waitFor(() => expect(result.current.state.stage).toBe("ready"));
  });

  it("reads the recorded amount after a speech failure and keeps both on the error", async () => {
    api.quotePreview.mockResolvedValue(quote());
    api.confirmSpeech.mockResolvedValue({
      jobId: "speech-1",
      requestKeys: ["key-1"],
      confirmedPriceCents: 60,
    });
    api.getJob.mockResolvedValue(
      jobRecord({ id: "speech-1", kind: "speech", status: "failed", error: "no voice" }),
    );
    api.getRecordedSpeechCost.mockResolvedValue({ recordedPriceCents: 5 });
    const { result } = renderHook(
      () => usePreview({ root: "/p", projectLanguage: "th" }),
      { wrapper },
    );

    await act(async () => {
      await result.current.start();
    });
    await waitFor(() => expect(result.current.state.stage).toBe("quote"));

    await act(async () => {
      await result.current.confirm();
    });

    await waitFor(() => expect(result.current.state.stage).toBe("error"));
    expect(api.getRecordedSpeechCost).toHaveBeenCalledWith("/p", "speech-1");
    expect(result.current.state).toMatchObject({
      stage: "error",
      confirmedPriceCents: 60,
      recordedPriceCents: 5,
    });
  });

  it("reports an unknown recorded cost when the recorded read fails", async () => {
    api.quotePreview.mockResolvedValue(quote());
    api.confirmSpeech.mockResolvedValue({
      jobId: "speech-1",
      requestKeys: ["key-1"],
      confirmedPriceCents: 60,
    });
    api.getRecordedSpeechCost.mockRejectedValue(new Error("cost store is down"));
    api.buildPreview.mockResolvedValue({ jobId: "preview-1" });
    const { result } = renderHook(
      () => usePreview({ root: "/p", projectLanguage: "th" }),
      { wrapper },
    );

    await act(async () => {
      await result.current.start();
    });
    await waitFor(() => expect(result.current.state.stage).toBe("quote"));

    await act(async () => {
      await result.current.confirm();
    });

    await waitFor(() => expect(result.current.state.stage).toBe("ready"));
    expect(result.current.state).toMatchObject({
      stage: "ready",
      confirmedPriceCents: 60,
      recordedPriceCents: null,
    });
  });

  it("keeps the confirmed amount when the speech job poll rejects", async () => {
    api.quotePreview.mockResolvedValue(quote());
    api.confirmSpeech.mockResolvedValue({
      jobId: "speech-1",
      requestKeys: ["key-1"],
      confirmedPriceCents: 60,
    });
    api.getJob.mockRejectedValue(new Error("network is down"));
    api.getRecordedSpeechCost.mockResolvedValue({ recordedPriceCents: 5 });
    const { result } = renderHook(
      () => usePreview({ root: "/p", projectLanguage: "th" }),
      { wrapper },
    );

    await act(async () => {
      await result.current.start();
    });
    await waitFor(() => expect(result.current.state.stage).toBe("quote"));

    await act(async () => {
      await result.current.confirm();
    });

    await waitFor(() => expect(result.current.state.stage).toBe("error"));
    expect(api.buildPreview).not.toHaveBeenCalled();
    expect(result.current.state).toMatchObject({
      stage: "error",
      confirmedPriceCents: 60,
      recordedPriceCents: 5,
    });
  });

  it("reports an unknown recorded cost when the poll and the cost read both fail", async () => {
    api.quotePreview.mockResolvedValue(quote());
    api.confirmSpeech.mockResolvedValue({
      jobId: "speech-1",
      requestKeys: ["key-1"],
      confirmedPriceCents: 60,
    });
    api.getJob.mockRejectedValue(new Error("network is down"));
    api.getRecordedSpeechCost.mockRejectedValue(new Error("cost store is down"));
    const { result } = renderHook(
      () => usePreview({ root: "/p", projectLanguage: "th" }),
      { wrapper },
    );

    await act(async () => {
      await result.current.start();
    });
    await waitFor(() => expect(result.current.state.stage).toBe("quote"));

    await act(async () => {
      await result.current.confirm();
    });

    await waitFor(() => expect(result.current.state.stage).toBe("error"));
    expect(result.current.state).toMatchObject({
      stage: "error",
      confirmedPriceCents: 60,
      recordedPriceCents: null,
    });
  });

  it("ends a cancelled speech job in an error without building", async () => {
    api.quotePreview.mockResolvedValue(quote());
    api.confirmSpeech.mockResolvedValue({
      jobId: "speech-1",
      requestKeys: ["key-1"],
      confirmedPriceCents: 60,
    });
    api.getJob.mockResolvedValue(
      jobRecord({ id: "speech-1", kind: "speech", status: "cancelled", error: "cancelled" }),
    );
    api.getRecordedSpeechCost.mockResolvedValue({ recordedPriceCents: 5 });
    const { result } = renderHook(
      () => usePreview({ root: "/p", projectLanguage: "th" }),
      { wrapper },
    );

    await act(async () => {
      await result.current.start();
    });
    await waitFor(() => expect(result.current.state.stage).toBe("quote"));

    await act(async () => {
      await result.current.confirm();
    });

    await waitFor(() => expect(result.current.state.stage).toBe("error"));
    expect(api.buildPreview).not.toHaveBeenCalled();
    expect(result.current.state).toMatchObject({
      stage: "error",
      message: "Speech generation was cancelled.",
      confirmedPriceCents: 60,
      recordedPriceCents: 5,
    });
  });

  it("waits for a speech job that is still queued after five minutes", async () => {
    api.quotePreview.mockResolvedValue(quote());
    api.confirmSpeech.mockResolvedValue({
      jobId: "speech-1",
      requestKeys: ["key-1"],
      confirmedPriceCents: 60,
    });
    api.getJob.mockResolvedValue(jobRecord({ id: "speech-1", kind: "speech", status: "queued" }));
    api.getRecordedSpeechCost.mockResolvedValue({ recordedPriceCents: null });
    const { result } = renderHook(
      () => usePreview({ root: "/p", projectLanguage: "th" }),
      { wrapper },
    );

    await act(async () => {
      await result.current.start();
    });
    await waitFor(() => expect(result.current.state.stage).toBe("quote"));

    vi.useFakeTimers();
    try {
      let confirmed!: Promise<void>;
      act(() => {
        confirmed = result.current.confirm();
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(300_000);
      });
      // The watch has no count of reads, so the flow is not in an error.
      expect(result.current.state.stage).not.toBe("error");
      expect(api.buildPreview).not.toHaveBeenCalled();

      api.getJob.mockResolvedValue(
        jobRecord({ id: "speech-1", kind: "speech", status: "failed", error: "no voice" }),
      );
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1_000);
        await confirmed;
      });
    } finally {
      vi.useRealTimers();
    }

    expect(result.current.state.stage).toBe("error");
    expect(api.buildPreview).not.toHaveBeenCalled();
    expect(result.current.state).toMatchObject({
      stage: "error",
      detail: "no voice",
      confirmedPriceCents: 60,
      recordedPriceCents: null,
    });
  });

  it("keeps the confirmed and recorded amounts when the preview build fails", async () => {
    api.quotePreview.mockResolvedValue(quote());
    api.confirmSpeech.mockResolvedValue({
      jobId: "speech-1",
      requestKeys: ["key-1"],
      confirmedPriceCents: 60,
    });
    api.getRecordedSpeechCost.mockResolvedValue({ recordedPriceCents: 5 });
    api.buildPreview.mockResolvedValue({ jobId: "preview-1" });
    api.getJob.mockImplementation(async (id: string) => {
      if (id === "preview-1") {
        return jobRecord({ id, kind: "preview", status: "failed", error: "render broke" });
      }
      return jobRecord({ id, kind: "speech" });
    });
    const { result } = renderHook(
      () => usePreview({ root: "/p", projectLanguage: "th" }),
      { wrapper },
    );

    await act(async () => {
      await result.current.start();
    });
    await waitFor(() => expect(result.current.state.stage).toBe("quote"));

    await act(async () => {
      await result.current.confirm();
    });

    await waitFor(() => expect(result.current.state.stage).toBe("error"));
    expect(result.current.state).toMatchObject({
      stage: "error",
      confirmedPriceCents: 60,
      recordedPriceCents: 5,
    });
  });

  it("carries the capped loudness of the preview build to the ready state", async () => {
    api.quotePreview.mockResolvedValue(quote());
    api.confirmSpeech.mockResolvedValue({ ready: true, parts: [] });
    api.buildPreview.mockResolvedValue({ jobId: "preview-1" });
    api.getJob.mockImplementation(async (id: string) =>
      jobRecord({
        id,
        kind: "preview",
        result: {
          sourceId: "src-1",
          sequenceId: "seq-1",
          transcriptVersion: 2,
          loudnessCapped: true,
          loudnessLufs: -19.2,
        },
      }),
    );
    const { result } = renderHook(
      () => usePreview({ root: "/p", projectLanguage: "th" }),
      { wrapper },
    );

    await act(async () => {
      await result.current.start();
    });
    await waitFor(() => expect(result.current.state.stage).toBe("quote"));

    await act(async () => {
      await result.current.confirm();
    });

    await waitFor(() => expect(result.current.state.stage).toBe("ready"));
    expect(result.current.state).toMatchObject({
      stage: "ready",
      loudnessCapped: true,
      loudnessLufs: -19.2,
    });
  });

  it("reads a build result without loudness fields as uncapped", async () => {
    api.quotePreview.mockResolvedValue(quote());
    api.confirmSpeech.mockResolvedValue({ ready: true, parts: [] });
    api.buildPreview.mockResolvedValue({ jobId: "preview-1" });
    const { result } = renderHook(
      () => usePreview({ root: "/p", projectLanguage: "th" }),
      { wrapper },
    );

    await act(async () => {
      await result.current.start();
    });
    await waitFor(() => expect(result.current.state.stage).toBe("quote"));

    await act(async () => {
      await result.current.confirm();
    });

    await waitFor(() => expect(result.current.state.stage).toBe("ready"));
    expect(result.current.state).toMatchObject({
      stage: "ready",
      loudnessCapped: false,
      loudnessLufs: null,
    });
  });
});
