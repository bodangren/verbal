// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SequenceOperationResult } from "../lib/api-client";
import { JobProvider } from "../hooks/use-job";
import { PunchInPanel, type PunchInPanelProps } from "./PunchInPanel";
import type { SpeechQuoteView } from "../lib/api-client";

const api = vi.hoisted(() => ({
  quoteSpeech: vi.fn(),
  confirmSpeech: vi.fn(),
  hearSpeech: vi.fn(),
  getJob: vi.fn(),
  getRecordedSpeechCost: vi.fn(),
  speechAssetUrl: (root: string, assetId: string) => `/api/media/speech/${assetId}?root=${root}`,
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
        characters: 11,
        priceCents: 60,
        cached: false,
        assetId: null,
        durationSeconds: null,
      },
    ],
    characters: 11,
    priceCents: 60,
    priceUsd: 0.6,
    currency: "USD",
    pricingRevision: 0,
    model: "speech-2.8-hd",
    voiceId: "voice-1",
    voiceConsentAt: "2026-11-30T00:00:00.000Z",
    expiresAt: "2026-12-01T00:00:00.000Z",
    cached: false,
    liveEnabled: false,
    liveNotice: null,
    breakdown: null,
    scriptRevision: null,
    beats: null,
    ...overrides,
  };
}

function doneJob(id: string, result: unknown = null) {
  return {
    id,
    kind: "speech",
    status: "done",
    createdAt: "2026-11-30T00:00:00.000Z",
    updatedAt: "2026-11-30T00:00:00.000Z",
    progress: 1,
    message: null,
    result,
    error: null,
  };
}

function props(overrides: Partial<PunchInPanelProps> = {}): PunchInPanelProps {
  return {
    root: "/p",
    language: "en",
    card: { takeId: "take-1", scriptRevision: "rev-1", beatId: "b0" },
    fix: {
      targets: [{ itemId: "c0", inSeconds: 0.5, outSeconds: 0.9 }],
      text: "fixed words",
    },
    sequenceId: "seq-1",
    expectedRevision: 2,
    transcriptVersion: 1,
    onInsert: async (): Promise<SequenceOperationResult> => ({ ok: true, view: {} as never }),
    onClose: vi.fn(),
    onInserted: vi.fn(),
    ...overrides,
  };
}

function renderPanel(overrides: Partial<PunchInPanelProps> = {}) {
  const onInsert =
    overrides.onInsert ??
    (vi.fn(async (): Promise<SequenceOperationResult> => ({ ok: true, view: {} as never })) as PunchInPanelProps["onInsert"]);
  const onInserted = overrides.onInserted ?? vi.fn();
  const onClose = overrides.onClose ?? vi.fn();
  render(
    <JobProvider>
      <PunchInPanel {...props({ onInsert, onInserted, onClose, ...overrides })} />
    </JobProvider>,
  );
  return { onInsert: onInsert as ReturnType<typeof vi.fn>, onInserted: onInserted as ReturnType<typeof vi.fn>, onClose: onClose as ReturnType<typeof vi.fn> };
}

beforeEach(() => {
  for (const fn of Object.values(api)) {
    if (typeof (fn as { mockReset?: unknown }).mockReset === "function") {
      (fn as { mockReset: () => void }).mockReset();
    }
  }
  api.getRecordedSpeechCost.mockResolvedValue({ recordedPriceCents: 55 });
});

describe("PunchInPanel", () => {
  it("quotes on open, shows the estimate, and confirms only on click", async () => {
    api.quoteSpeech.mockResolvedValue(quote());
    renderPanel();

    expect(await screen.findByText(/Estimated \$0\.60/)).toBeTruthy();
    expect((screen.getByRole("textbox", { name: "Correct text" }) as HTMLInputElement).value).toBe(
      "fixed words",
    );
    expect(api.quoteSpeech).toHaveBeenCalledWith({
      root: "/p",
      purpose: "punch-in",
      language: "en",
      text: "fixed words",
      sequenceId: "seq-1",
      expectedRevision: 2,
      transcriptVersion: 1,
      targets: [{ itemId: "c0", inSeconds: 0.5, outSeconds: 0.9 }],
      card: { takeId: "take-1", scriptRevision: "rev-1", beatId: "b0" },
    });
    expect(api.confirmSpeech).not.toHaveBeenCalled();

    api.confirmSpeech.mockResolvedValue({ jobId: "speech-1", requestKeys: ["key-1"], confirmedPriceCents: 60 });
    api.getJob.mockResolvedValue(doneJob("speech-1"));
    fireEvent.click(screen.getByRole("button", { name: "Confirm $0.60" }));

    await waitFor(() => expect(api.confirmSpeech).toHaveBeenCalledTimes(1));
    expect(api.confirmSpeech).toHaveBeenCalledWith("/p", "quote-1", expect.any(String));
    expect(await screen.findByRole("button", { name: "Hear it" })).toBeTruthy();
    expect(screen.getByText(/Confirmed \$0\.60/)).toBeTruthy();
    expect(screen.getByText(/Recorded: \$0\.55/)).toBeTruthy();
  });

  it("re-quotes when the text changed instead of confirming a stale quote", async () => {
    api.quoteSpeech.mockResolvedValue(quote());
    renderPanel();

    await screen.findByRole("button", { name: /Confirm/ });
    fireEvent.change(screen.getByRole("textbox", { name: "Correct text" }), {
      target: { value: "fixed words here" },
    });
    fireEvent.click(screen.getByRole("button", { name: /Confirm/ }));

    await waitFor(() => expect(api.quoteSpeech).toHaveBeenCalledTimes(2));
    expect(api.quoteSpeech).toHaveBeenLastCalledWith(expect.objectContaining({ text: "fixed words here" }));
    expect(api.confirmSpeech).not.toHaveBeenCalled();
  });

  it("hears, listens, and inserts with the matched asset id", async () => {
    api.quoteSpeech.mockResolvedValue(quote());
    api.confirmSpeech.mockResolvedValue({ jobId: "speech-1", requestKeys: ["key-1"], confirmedPriceCents: 60 });
    api.getJob.mockImplementation(async (id: string) =>
      id === "speech-1"
        ? doneJob(id)
        : doneJob(id, { heardId: id, assetId: "matched-1", durationSeconds: 1.2 }),
    );
    api.hearSpeech.mockResolvedValue({ jobId: "hear-1", heardId: "hear-1", heardSettingsHash: "hash-1" });
    const { onInsert, onInserted } = renderPanel();

    fireEvent.click(await screen.findByRole("button", { name: /Confirm/ }));
    fireEvent.click(await screen.findByRole("button", { name: "Hear it" }));

    await waitFor(() => expect(api.hearSpeech).toHaveBeenCalledTimes(1));
    expect(api.hearSpeech).toHaveBeenCalledWith({
      root: "/p",
      targets: [{ itemId: "c0", inSeconds: 0.5, outSeconds: 0.9 }],
      expectedRevision: 2,
      sequenceId: "seq-1",
      transcriptVersion: 1,
      card: { takeId: "take-1", scriptRevision: "rev-1", beatId: "b0" },
      language: "en",
      text: "fixed words",
    });
    const audio = (await screen.findByLabelText("Heard clip")) as HTMLAudioElement;
    expect(audio.getAttribute("src")).toContain("/api/media/speech/matched-1");

    fireEvent.click(screen.getByRole("button", { name: "Insert the fix" }));
    await waitFor(() => expect(onInsert).toHaveBeenCalledTimes(1));
    expect(onInsert).toHaveBeenCalledWith({
      kind: "punchIn",
      targets: [{ itemId: "c0", inSeconds: 0.5, outSeconds: 0.9 }],
      assetId: "matched-1",
      heardId: "hear-1",
      transcriptVersion: 1,
      heardSettingsHash: "hash-1",
      text: "fixed words",
      cover: "auto",
    });
    await waitFor(() => expect(onInserted).toHaveBeenCalledTimes(1));
  });

  it("shows a heard refusal at once and makes a new Hear only on click", async () => {
    api.quoteSpeech.mockResolvedValue(quote());
    api.confirmSpeech.mockResolvedValue({ jobId: "speech-1", requestKeys: ["key-1"], confirmedPriceCents: 60 });
    api.getJob.mockResolvedValue(doneJob("speech-1"));
    api.hearSpeech.mockRejectedValue(
      new Error("The Hear expired. Make a new Hear."),
    );
    renderPanel();

    fireEvent.click(await screen.findByRole("button", { name: /Confirm/ }));
    fireEvent.click(await screen.findByRole("button", { name: "Hear it" }));

    expect(await screen.findByText("The Hear expired. Make a new Hear.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Make a new Hear" })).toBeTruthy();
    expect(api.hearSpeech).toHaveBeenCalledTimes(1);

    api.hearSpeech.mockRejectedValue(
      new Error("The Hear expired. Make a new Hear."),
    );
    fireEvent.click(screen.getByRole("button", { name: "Make a new Hear" }));
    await waitFor(() => expect(api.hearSpeech).toHaveBeenCalledTimes(2));
  });

  it("shows the over-duration refusal with a new quote action", async () => {
    api.quoteSpeech.mockResolvedValue(quote());
    api.confirmSpeech.mockResolvedValue({ jobId: "speech-1", requestKeys: ["key-1"], confirmedPriceCents: 60 });
    api.getJob.mockResolvedValue(doneJob("speech-1"));
    api.hearSpeech.mockRejectedValue(
      new Error("This clip is 12.3 s. Shorten the text to 10 s or less."),
    );
    renderPanel();

    fireEvent.click(await screen.findByRole("button", { name: /Confirm/ }));
    fireEvent.click(await screen.findByRole("button", { name: "Hear it" }));

    expect(await screen.findByText("This clip is 12.3 s. Shorten the text to 10 s or less.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Make a new quote" })).toBeTruthy();
  });

  it("shows an insert refusal and keeps the heard clip", async () => {    api.quoteSpeech.mockResolvedValue(quote());
    api.confirmSpeech.mockResolvedValue({ jobId: "speech-1", requestKeys: ["key-1"], confirmedPriceCents: 60 });
    api.getJob.mockImplementation(async (id: string) =>
      id === "speech-1"
        ? doneJob(id)
        : doneJob(id, { heardId: id, assetId: "matched-1", durationSeconds: 1.2 }),
    );
    api.hearSpeech.mockResolvedValue({ jobId: "hear-1", heardId: "hear-1", heardSettingsHash: "hash-1" });
    const onInsert = vi.fn(async () => ({
      ok: false as const,
      status: 409 as const,
      code: "heard-mismatch" as const,
      message: "The Hear text changed. Make a new Hear.",
    }));
    renderPanel({ onInsert });

    fireEvent.click(await screen.findByRole("button", { name: /Confirm/ }));
    fireEvent.click(await screen.findByRole("button", { name: "Hear it" }));
    fireEvent.click(await screen.findByRole("button", { name: "Insert the fix" }));

    expect(await screen.findByText("The Hear text changed. Make a new Hear.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Make a new Hear" })).toBeTruthy();
  });

  it("offers a new Hear when the heard clip is missing", async () => {
    api.quoteSpeech.mockResolvedValue(quote());
    api.confirmSpeech.mockResolvedValue({ jobId: "speech-1", requestKeys: ["key-1"], confirmedPriceCents: 60 });
    api.getJob.mockImplementation(async (id: string) =>
      id === "speech-1"
        ? doneJob(id)
        : doneJob(id, { heardId: id, assetId: "matched-1", durationSeconds: 1.2 }),
    );
    api.hearSpeech.mockResolvedValue({ jobId: "hear-1", heardId: "hear-1", heardSettingsHash: "hash-1" });
    const onInsert = vi.fn(async () => ({
      ok: false as const,
      status: 409 as const,
      code: "asset-missing" as const,
      message: "The heard clip is missing. Make a new Hear.",
    }));
    renderPanel({ onInsert });

    fireEvent.click(await screen.findByRole("button", { name: /Confirm/ }));
    fireEvent.click(await screen.findByRole("button", { name: "Hear it" }));
    fireEvent.click(await screen.findByRole("button", { name: "Insert the fix" }));

    expect(await screen.findByText("The heard clip is missing. Make a new Hear.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Make a new Hear" })).toBeTruthy();
  });

  it("offers a new Hear when the transcript changed", async () => {
    api.quoteSpeech.mockResolvedValue(quote());
    api.confirmSpeech.mockResolvedValue({ jobId: "speech-1", requestKeys: ["key-1"], confirmedPriceCents: 60 });
    api.getJob.mockImplementation(async (id: string) =>
      id === "speech-1"
        ? doneJob(id)
        : doneJob(id, { heardId: id, assetId: "matched-1", durationSeconds: 1.2 }),
    );
    api.hearSpeech.mockResolvedValue({ jobId: "hear-1", heardId: "hear-1", heardSettingsHash: "hash-1" });
    const onInsert = vi.fn(async () => ({
      ok: false as const,
      status: 409 as const,
      code: "stale-transcript" as const,
      message: "The transcript changed.",
    }));
    renderPanel({ onInsert });

    fireEvent.click(await screen.findByRole("button", { name: /Confirm/ }));
    fireEvent.click(await screen.findByRole("button", { name: "Hear it" }));
    fireEvent.click(await screen.findByRole("button", { name: "Insert the fix" }));

    expect(await screen.findByText("The transcript changed.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Make a new Hear" })).toBeTruthy();
  });

  it("shows the full quote details from Story V1", async () => {
    api.quoteSpeech.mockResolvedValue(quote());
    renderPanel();

    expect(await screen.findByText(/11 characters/)).toBeTruthy();
    expect(screen.getByText(/Voice voice-1/)).toBeTruthy();
    expect(screen.getByText(/Model speech-2\.8-hd/)).toBeTruthy();
    expect(screen.getByText(/Pricing revision 0/)).toBeTruthy();
    expect(screen.getByText(/Expires 2026-12-01T00:00:00\.000Z/)).toBeTruthy();
  });

  it("refuses an over-limit English selection before any quote", async () => {
    const text = Array.from({ length: 26 }, (_, index) => `word${index}`).join(" ");
    renderPanel({ fix: { targets: [{ itemId: "c0", inSeconds: 0.5, outSeconds: 0.9 }], text } });

    expect(await screen.findByText("A punch-in holds at most 25 words. Shorten the text.")).toBeTruthy();
    expect(api.quoteSpeech).not.toHaveBeenCalled();
    expect((screen.getByRole("textbox", { name: "Correct text" }) as HTMLInputElement).value).toBe(text);
  });

  it("refuses an over-limit Thai selection before any quote", async () => {
    const text = Array.from({ length: 26 }, () => "สวัสดี").join(" ");
    renderPanel({
      language: "th",
      fix: { targets: [{ itemId: "c0", inSeconds: 0.5, outSeconds: 0.9 }], text },
    });

    expect(await screen.findByText("A punch-in holds at most 25 words. Shorten the text.")).toBeTruthy();
    expect(api.quoteSpeech).not.toHaveBeenCalled();
    expect((screen.getByRole("textbox", { name: "Correct text" }) as HTMLInputElement).value).toBe(text);
  });

  it("refuses a cached long clip with the two D11 recovery actions", async () => {
    api.quoteSpeech.mockResolvedValue(
      quote({
        state: "all-cached",
        parts: [
          {
            ordinal: 0,
            requestKey: "key-1",
            characters: 11,
            priceCents: 0,
            cached: true,
            assetId: "ready-1",
            durationSeconds: 12.3,
          },
        ],
      }),
    );
    renderPanel();

    fireEvent.click(await screen.findByRole("button", { name: /Confirm/ }));

    expect(await screen.findByText("This clip is 12.3 s. Shorten the text to 10 s or less.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Hear it" })).toBeNull();
    expect(screen.getByRole("button", { name: "Edit text" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Keep cached take" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Edit text" }));
    expect((await screen.findByRole("textbox", { name: "Correct text" }) as HTMLInputElement).value).toBe(
      "fixed words",
    );
    expect(screen.queryByRole("button", { name: /Confirm/ })).toBeNull();
    expect(screen.getByRole("button", { name: "Make a new quote" })).toBeTruthy();
  });

  it("gets a fresh quote from Edit text before confirming again", async () => {
    api.quoteSpeech
      .mockResolvedValueOnce(
        quote({
          state: "all-cached",
          parts: [
            {
              ordinal: 0,
              requestKey: "key-1",
              characters: 11,
              priceCents: 0,
              cached: true,
              assetId: "ready-1",
              durationSeconds: 12.3,
            },
          ],
        }),
      )
      .mockResolvedValue(quote());
    api.confirmSpeech.mockResolvedValue({ jobId: "speech-1", requestKeys: ["key-1"], confirmedPriceCents: 60 });
    api.getJob.mockResolvedValue(doneJob("speech-1", { assets: [{ durationSeconds: 1.2 }] }));
    api.getRecordedSpeechCost.mockResolvedValue({ recordedPriceCents: 55 });
    renderPanel();

    fireEvent.click(await screen.findByRole("button", { name: /Confirm/ }));
    expect(await screen.findByText("This clip is 12.3 s. Shorten the text to 10 s or less.")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Edit text" }));
    fireEvent.change(await screen.findByRole("textbox", { name: "Correct text" }), {
      target: { value: "short fix" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Make a new quote" }));

    fireEvent.click(await screen.findByRole("button", { name: /Confirm/ }));
    await waitFor(() => expect(api.quoteSpeech).toHaveBeenCalledTimes(2));
    expect(api.quoteSpeech).toHaveBeenLastCalledWith(expect.objectContaining({ text: "short fix" }));
    expect(await screen.findByRole("button", { name: "Hear it" })).toBeTruthy();
  });

  it("keeps a cached long clip and closes on Keep cached take", async () => {    api.quoteSpeech.mockResolvedValue(
      quote({
        state: "all-cached",
        parts: [
          {
            ordinal: 0,
            requestKey: "key-1",
            characters: 11,
            priceCents: 0,
            cached: true,
            assetId: "ready-1",
            durationSeconds: 12.3,
          },
        ],
      }),
    );
    const { onClose } = renderPanel();

    fireEvent.click(await screen.findByRole("button", { name: /Confirm/ }));

    expect(await screen.findByText("This clip is 12.3 s. Shorten the text to 10 s or less.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Keep cached take" }));
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  });
});

describe("PunchInPanel without a card", () => {
  const noCard = { card: undefined as never };

  it("shows the selected text and prefills the correct text", async () => {
    api.quoteSpeech.mockResolvedValue(quote());
    renderPanel(noCard);

    expect(screen.getByRole("heading", { name: "Punch in" })).toBeTruthy();
    expect(screen.getByRole("region", { name: "Punch in" })).toBeTruthy();
    expect(await screen.findByText("Selected text: fixed words")).toBeTruthy();
    expect((screen.getByRole("textbox", { name: "Correct text" }) as HTMLInputElement).value).toBe(
      "fixed words",
    );
  });

  it("quotes, hears and inserts without a card field", async () => {
    api.quoteSpeech.mockResolvedValue(quote());
    api.confirmSpeech.mockResolvedValue({ jobId: "speech-1", requestKeys: ["key-1"], confirmedPriceCents: 60 });
    api.getJob.mockImplementation(async (id: string) =>
      id === "speech-1"
        ? doneJob(id)
        : doneJob(id, { heardId: id, assetId: "matched-1", durationSeconds: 1.2 }),
    );
    api.hearSpeech.mockResolvedValue({ jobId: "hear-1", heardId: "hear-1", heardSettingsHash: "hash-1" });
    const { onInsert } = renderPanel(noCard);

    expect(await screen.findByRole("button", { name: /Confirm/ })).toBeTruthy();
    const quoted = api.quoteSpeech.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(quoted).toBeDefined();
    expect("card" in quoted).toBe(false);

    fireEvent.click(screen.getByRole("button", { name: /Confirm/ }));
    fireEvent.click(await screen.findByRole("button", { name: "Hear it" }));

    await waitFor(() => expect(api.hearSpeech).toHaveBeenCalledTimes(1));
    const heard = api.hearSpeech.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(heard).toBeDefined();
    expect("card" in heard).toBe(false);

    fireEvent.click(screen.getByRole("button", { name: "Insert the fix" }));
    await waitFor(() => expect(onInsert).toHaveBeenCalledTimes(1));
    const inserted = onInsert.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(inserted).toBeDefined();
    expect("card" in inserted).toBe(false);
  });
});

describe("PunchInPanel language choice", () => {
  it("asks Thai or English first and quotes nothing before the choice", async () => {
    renderPanel({ card: undefined as never, language: null });

    expect(await screen.findByText(/Choose Thai or English/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Thai" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "English" })).toBeTruthy();
    expect(api.quoteSpeech).not.toHaveBeenCalled();
  });

  it("quotes in Thai after the choice", async () => {
    api.quoteSpeech.mockResolvedValue(quote());
    renderPanel({ card: undefined as never, language: null });

    fireEvent.click(await screen.findByRole("button", { name: "Thai" }));

    await waitFor(() => expect(api.quoteSpeech).toHaveBeenCalledTimes(1));
    expect(api.quoteSpeech).toHaveBeenCalledWith(
      expect.objectContaining({ language: "th", text: "fixed words" }),
    );
    expect(api.quoteSpeech).not.toHaveBeenCalledWith(
      expect.objectContaining({ language: "en" }),
    );
  });
});
