// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { JobProvider } from "../hooks/use-job";
import { subscribePreviewReady } from "../lib/preview-ready";
import { PreviewVoicePanel } from "./PreviewVoicePanel";
import type { SpeechQuoteView } from "../lib/api-client";

const api = vi.hoisted(() => ({
  quotePreview: vi.fn(),
  confirmSpeech: vi.fn(),
  buildPreview: vi.fn(),
  getJob: vi.fn(),
  getRecordedSpeechCost: vi.fn(),
}));

vi.mock("../lib/api-client", () => api);

afterEach(cleanup);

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
      {
        ordinal: 1,
        requestKey: "key-2",
        characters: 6,
        priceCents: 0,
        cached: true,
        assetId: "asset-1",
        durationSeconds: 0.25,
      },
    ],
    characters: 12,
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
    beats: [
      { beatId: "b0", text: "Hello." },
      { beatId: "b1", text: "World." },
    ],
    ...overrides,
  };
}

function doneJob(id: string, kind: "speech" | "preview" = "speech") {
  return {
    id,
    kind,
    status: "done",
    createdAt: "2026-11-30T00:00:00.000Z",
    updatedAt: "2026-11-30T00:00:00.000Z",
    progress: 1,
    message: null,
    result: kind === "preview"
      ? { sourceId: "src-1", sequenceId: "seq-1", transcriptVersion: 2 }
      : null,
    error: null,
  };
}

function renderPanel(language: "th" | "en" | "auto" | null = "auto") {
  return render(
    <JobProvider>
      <PreviewVoicePanel root="/p" projectLanguage={language} />
    </JobProvider>,
  );
}

function descendants(root: Element, selector: string): Element[] {
  return Array.from(root.querySelectorAll(selector));
}

beforeEach(() => {
  for (const fn of Object.values(api)) fn.mockReset();
  api.getJob.mockImplementation(async (id: string) =>
    id === "preview-1" ? doneJob(id, "preview") : doneJob(id, "speech"),
  );
  api.getRecordedSpeechCost.mockResolvedValue({ recordedPriceCents: 0 });
});

describe("PreviewVoicePanel", () => {
  it("shows the language choice for an auto project and quotes only after a pick", async () => {
    api.quotePreview.mockResolvedValue(quote());
    renderPanel("auto");

    const start = screen.getByRole("button", { name: "Preview with my voice" });
    fireEvent.click(start);

    expect(await screen.findByRole("group", { name: "Preview language" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Thai" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "English" })).toBeTruthy();
    expect(api.quotePreview).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "English" }));

    await waitFor(() => expect(api.quotePreview).toHaveBeenCalledTimes(1));
    expect(api.quotePreview).toHaveBeenCalledWith({ root: "/p", language: "en" });
  });

  it("quotes at once for a Thai project without a language choice", async () => {
    api.quotePreview.mockResolvedValue(quote());
    renderPanel("th");

    fireEvent.click(screen.getByRole("button", { name: "Preview with my voice" }));

    await waitFor(() => expect(api.quotePreview).toHaveBeenCalledWith({ root: "/p", language: "th" }));
    expect(screen.queryByRole("group", { name: "Preview language" })).toBeNull();
    const quoteRegion = await screen.findByRole("region", { name: "Preview quote" });
    expect(quoteRegion.textContent).toContain("Thai");
  });

  it("labels an English project quote in English", async () => {
    api.quotePreview.mockResolvedValue(quote());
    renderPanel("en");

    fireEvent.click(screen.getByRole("button", { name: "Preview with my voice" }));

    await waitFor(() => expect(api.quotePreview).toHaveBeenCalledWith({ root: "/p", language: "en" }));
    const quoteRegion = await screen.findByRole("region", { name: "Preview quote" });
    expect(quoteRegion.textContent).toContain("English");
  });

  it("shows the cost, the beat count and the cache note before any confirm", async () => {
    api.quotePreview.mockResolvedValue(quote());
    renderPanel("th");

    fireEvent.click(screen.getByRole("button", { name: "Preview with my voice" }));

    const quoteRegion = await screen.findByRole("region", { name: "Preview quote" });
    expect(quoteRegion.textContent).toContain("$0.60");
    expect(quoteRegion.textContent).toContain("2 beats");
    expect(quoteRegion.textContent).toContain("1 of 2 parts are cached and cost nothing");
    expect(api.confirmSpeech).not.toHaveBeenCalled();
    expect(api.buildPreview).not.toHaveBeenCalled();
  });

  it("moves focus to the quote when it appears", async () => {
    api.quotePreview.mockResolvedValue(quote());
    renderPanel("th");

    fireEvent.click(screen.getByRole("button", { name: "Preview with my voice" }));

    const quoteRegion = await screen.findByRole("region", { name: "Preview quote" });
    await waitFor(() => expect(quoteRegion.contains(document.activeElement)).toBe(true));
  });

  it("calls confirm only after the user presses the confirm button", async () => {
    api.quotePreview.mockResolvedValue(quote());
    api.confirmSpeech.mockResolvedValue({
      jobId: "speech-1",
      requestKeys: ["key-1"],
      confirmedPriceCents: 60,
    });
    api.buildPreview.mockResolvedValue({ jobId: "preview-1" });
    renderPanel("th");

    fireEvent.click(screen.getByRole("button", { name: "Preview with my voice" }));
    await screen.findByRole("region", { name: "Preview quote" });
    expect(api.confirmSpeech).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Confirm $0.60" }));

    await waitFor(() => expect(api.confirmSpeech).toHaveBeenCalledTimes(1));
    expect(api.confirmSpeech).toHaveBeenCalledWith("/p", "quote-1", expect.any(String));
    expect(await screen.findByText("Preview (synthetic voice) is ready.")).toBeTruthy();
  });

  it("skips the paid confirm for an all-cached quote and builds at once", async () => {
    api.quotePreview.mockResolvedValue(
      quote({ quoteId: null, state: "all-cached", priceCents: 0, priceUsd: 0 }),
    );
    api.buildPreview.mockResolvedValue({ jobId: "preview-1" });
    renderPanel("en");

    fireEvent.click(screen.getByRole("button", { name: "Preview with my voice" }));
    await screen.findByRole("region", { name: "Preview quote" });

    fireEvent.click(screen.getByRole("button", { name: "Build preview" }));

    await waitFor(() => expect(api.buildPreview).toHaveBeenCalledTimes(1));
    expect(api.confirmSpeech).not.toHaveBeenCalled();
    expect(await screen.findByText("Preview (synthetic voice) is ready.")).toBeTruthy();
  });

  it("moves focus to the error and names the next step when no voice is set", async () => {
    api.quotePreview.mockRejectedValue(
      new Error("Set the project voice before speech generation."),
    );
    renderPanel("th");

    fireEvent.click(screen.getByRole("button", { name: "Preview with my voice" }));

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Set the project voice in Ingest settings first.");
    await waitFor(() => expect(alert.contains(document.activeElement)).toBe(true));
  });

  it("asks for a new quote when the script changed after the quote", async () => {
    api.quotePreview.mockResolvedValue(quote());
    api.confirmSpeech.mockRejectedValue(new Error("The script changed. Make a new quote."));
    renderPanel("th");

    fireEvent.click(screen.getByRole("button", { name: "Preview with my voice" }));
    await screen.findByRole("region", { name: "Preview quote" });
    fireEvent.click(screen.getByRole("button", { name: "Confirm $0.60" }));

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Make a new quote.");
    expect(screen.getByRole("button", { name: "Get a new quote" })).toBeTruthy();
  });

  it("keeps every control reachable by keyboard with an accessible name", async () => {
    api.quotePreview.mockResolvedValue(quote());
    const { container } = renderPanel("auto");

    fireEvent.click(screen.getByRole("button", { name: "Preview with my voice" }));
    fireEvent.click(await screen.findByRole("button", { name: "English" }));
    await screen.findByRole("region", { name: "Preview quote" });

    const controls = descendants(container, "button, [href], input, select, textarea");
    expect(controls.length).toBeGreaterThan(0);
    for (const control of controls) {
      const element = control as HTMLElement;
      expect(element.tabIndex).not.toBe(-1);
      const name = element.getAttribute("aria-label") ?? element.textContent?.trim() ?? "";
      expect(name.length).toBeGreaterThan(0);
    }
  });

  it("shows the live-disabled step without starting any job", async () => {
    api.quotePreview.mockRejectedValue(
      new Error("Live speech is off. The owner must enable it."),
    );
    renderPanel("th");

    fireEvent.click(screen.getByRole("button", { name: "Preview with my voice" }));

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Live speech is off.");
    expect(api.confirmSpeech).not.toHaveBeenCalled();
    expect(api.buildPreview).not.toHaveBeenCalled();
  });

  it("notifies Deliver when the preview is ready", async () => {
    api.quotePreview.mockResolvedValue(quote());
    api.confirmSpeech.mockResolvedValue({ ready: true, parts: [] });
    api.buildPreview.mockResolvedValue({ jobId: "preview-1" });
    const heard: string[] = [];
    const stopOther = subscribePreviewReady("/other", () => {
      heard.push("other");
    });
    const stop = subscribePreviewReady("/p", () => {
      heard.push("ready");
    });
    render(
      <JobProvider>
        <PreviewVoicePanel root="/p" projectLanguage="th" />
      </JobProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "Preview with my voice" }));
    await screen.findByRole("region", { name: "Preview quote" });
    fireEvent.click(screen.getByRole("button", { name: "Confirm $0.60" }));

    await screen.findByText("Preview (synthetic voice) is ready.");
    // The panel sends the notice from a passive effect, after the text shows.
    await waitFor(() => expect(heard).toEqual(["ready"]));
    stop();
    stopOther();
  });

  it("labels the quote estimate and lists its characters, model, voice, revision, and expiry", async () => {
    api.quotePreview.mockResolvedValue(quote());
    renderPanel("th");

    fireEvent.click(screen.getByRole("button", { name: "Preview with my voice" }));
    const quoteRegion = await screen.findByRole("region", { name: "Preview quote" });

    expect(quoteRegion.textContent).toContain("Estimated");
    expect(quoteRegion.textContent).toContain("12 characters");
    expect(quoteRegion.textContent).toContain("speech-2.8-hd");
    expect(quoteRegion.textContent).toContain("walkthrough-voice");
    expect(quoteRegion.textContent).toContain("3");
    expect(quoteRegion.textContent).toContain("2026-11-30T00:15:00.000Z");
  });

  it("shows the confirmed amount while building and both amounts when ready", async () => {
    api.quotePreview.mockResolvedValue(quote());
    api.confirmSpeech.mockResolvedValue({
      jobId: "speech-1",
      requestKeys: ["key-1"],
      confirmedPriceCents: 60,
    });
    api.getRecordedSpeechCost.mockResolvedValue({ recordedPriceCents: 5 });
    let resolveBuild!: (value: { jobId: string }) => void;
    api.buildPreview.mockReturnValue(
      new Promise<{ jobId: string }>((resolve) => {
        resolveBuild = resolve;
      }),
    );
    renderPanel("th");

    fireEvent.click(screen.getByRole("button", { name: "Preview with my voice" }));
    await screen.findByRole("region", { name: "Preview quote" });
    fireEvent.click(screen.getByRole("button", { name: "Confirm $0.60" }));

    await screen.findByText("Building the preview…");
    expect(screen.getByText(/Confirmed \$0\.60/)).toBeTruthy();

    await waitFor(() => resolveBuild({ jobId: "preview-1" }));
    expect(await screen.findByText("Preview (synthetic voice) is ready.")).toBeTruthy();
    expect(screen.getByText(/Confirmed \$0\.60/)).toBeTruthy();
    expect(screen.getByText(/Recorded: \$0\.05/)).toBeTruthy();
  });

  it("shows Recorded unknown while building when the recorded read fails", async () => {    api.quotePreview.mockResolvedValue(quote());
    api.confirmSpeech.mockResolvedValue({
      jobId: "speech-1",
      requestKeys: ["key-1"],
      confirmedPriceCents: 60,
    });
    api.getRecordedSpeechCost.mockRejectedValue(new Error("cost store is down"));
    let resolveBuild!: (value: { jobId: string }) => void;
    api.buildPreview.mockReturnValue(
      new Promise<{ jobId: string }>((resolve) => {
        resolveBuild = resolve;
      }),
    );
    renderPanel("th");

    fireEvent.click(screen.getByRole("button", { name: "Preview with my voice" }));
    await screen.findByRole("region", { name: "Preview quote" });
    fireEvent.click(screen.getByRole("button", { name: "Confirm $0.60" }));

    await screen.findByText("Building the preview…");
    expect(screen.getByText(/Confirmed \$0\.60/)).toBeTruthy();
    expect(screen.getByText(/Recorded: unknown/)).toBeTruthy();

    await waitFor(() => resolveBuild({ jobId: "preview-1" }));
    expect(await screen.findByText("Preview (synthetic voice) is ready.")).toBeTruthy();
    expect(screen.getByText(/Recorded: unknown/)).toBeTruthy();
    expect(screen.queryByText(/Recorded \$0\.00/)).toBeNull();
  });

  it("keeps the confirmed amount on a speech failure and never shows Recorded zero", async () => {
    api.quotePreview.mockResolvedValue(quote());
    api.confirmSpeech.mockResolvedValue({
      jobId: "speech-1",
      requestKeys: ["key-1"],
      confirmedPriceCents: 60,
    });
    api.getJob.mockImplementation(async (id: string) =>
      id === "speech-1"
        ? { ...doneJob(id, "speech"), status: "failed", error: "no voice" }
        : doneJob(id, "speech"),
    );
    api.getRecordedSpeechCost.mockRejectedValue(new Error("cost store is down"));
    renderPanel("th");

    fireEvent.click(screen.getByRole("button", { name: "Preview with my voice" }));
    await screen.findByRole("region", { name: "Preview quote" });
    fireEvent.click(screen.getByRole("button", { name: "Confirm $0.60" }));

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Confirmed $0.60");
    expect(alert.textContent).toContain("Recorded: unknown");
    expect(alert.textContent).not.toContain("$0.00");
  });

  it("names the reached loudness when the preview could not hit its target", async () => {
    api.quotePreview.mockResolvedValue(
      quote({ quoteId: null, state: "all-cached", priceCents: 0, priceUsd: 0 }),
    );
    api.confirmSpeech.mockResolvedValue({ ready: true, parts: [] });
    api.buildPreview.mockResolvedValue({ jobId: "preview-1" });
    api.getJob.mockImplementation(async (id: string) =>
      id === "preview-1"
        ? {
            ...doneJob(id, "preview"),
            result: {
              sourceId: "src-1",
              sequenceId: "seq-1",
              transcriptVersion: 2,
              loudnessCapped: true,
              loudnessLufs: -19.2,
            },
          }
        : doneJob(id, "speech"),
    );
    renderPanel("th");

    fireEvent.click(screen.getByRole("button", { name: "Preview with my voice" }));
    await screen.findByRole("region", { name: "Preview quote" });
    fireEvent.click(screen.getByRole("button", { name: "Build preview" }));

    expect(await screen.findByText("Preview (synthetic voice) is ready.")).toBeTruthy();
    expect(
      screen.getByText("Loudness: -19.2 LUFS (target -16; limited to avoid clipping)"),
    ).toBeTruthy();
  });

  it("stays silent on loudness when the build reached its target", async () => {
    api.quotePreview.mockResolvedValue(
      quote({ quoteId: null, state: "all-cached", priceCents: 0, priceUsd: 0 }),
    );
    api.confirmSpeech.mockResolvedValue({ ready: true, parts: [] });
    api.buildPreview.mockResolvedValue({ jobId: "preview-1" });
    renderPanel("th");

    fireEvent.click(screen.getByRole("button", { name: "Preview with my voice" }));
    await screen.findByRole("region", { name: "Preview quote" });
    fireEvent.click(screen.getByRole("button", { name: "Build preview" }));

    expect(await screen.findByText("Preview (synthetic voice) is ready.")).toBeTruthy();
    expect(screen.queryByText(/Loudness:/)).toBeNull();
  });
});

describe("PreviewVoicePanel when the server does not answer", () => {
  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it.each(["speech", "preview"] as const)(
    "shows the error after two minutes of the %s job, and goes on without a second consent",
    async (kind) => {
      api.quotePreview
        .mockResolvedValueOnce(quote())
        .mockResolvedValue(quote({ quoteId: null, state: "all-cached", priceCents: 0, priceUsd: 0 }));
      api.confirmSpeech.mockResolvedValue({
        jobId: "speech-1",
        requestKeys: ["key-1"],
        confirmedPriceCents: 60,
      });
      api.buildPreview.mockResolvedValue({ jobId: "preview-1" });
      let away = true;
      let reads = 0;
      api.getJob.mockImplementation(async (id: string) => {
        const job = doneJob(id, id === "preview-1" ? "preview" : "speech");
        if (!away || id !== `${kind}-1`) return job;
        reads += 1;
        if (reads > 1) throw new TypeError("Failed to fetch");
        return { ...job, status: "running", progress: 0.5, result: null };
      });
      renderPanel("th");
      fireEvent.click(screen.getByRole("button", { name: "Preview with my voice" }));
      await screen.findByRole("region", { name: "Preview quote" });
      fireEvent.click(screen.getByRole("button", { name: "Confirm $0.60" }));
      await waitFor(() => expect(reads).toBeGreaterThan(0));

      await act(async () => {
        await vi.advanceTimersByTimeAsync(3 * 60_000);
      });

      expect(screen.getByRole("alert").textContent).toContain("Confirmed $0.60");
      away = false;
      fireEvent.click(screen.getByRole("button", { name: "Get a new quote" }));
      fireEvent.click(await screen.findByRole("button", { name: "Build preview" }));
      expect(await screen.findByText("Preview (synthetic voice) is ready.")).toBeTruthy();
      expect(api.confirmSpeech).toHaveBeenCalledTimes(1);
    },
  );
});

describe("PreviewVoicePanel wrapper", () => {
  it("renders inside a plain tree", () => {
    const tree: ReactNode = (
      <JobProvider>
        <PreviewVoicePanel root="/p" projectLanguage={null} />
      </JobProvider>
    );
    expect(tree).toBeTruthy();
  });
});
