// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import type { Card } from "@verbal/takes";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useReviewCards, type ReviewCardsDeps } from "./use-review-cards";
import type { IntentOptions } from "./use-sequence";

const api = vi.hoisted(() => ({
  getSequence: vi.fn(),
  listTakes: vi.fn(),
  getTakeCards: vi.fn(),
  keepCard: vi.fn(),
  postSequenceOperation: vi.fn(),
}));

vi.mock("../lib/api-client", () => api);

const card: Card = {
  id: { takeId: "take-1", scriptRevision: "rev-1", beatId: "b2" },
  beatIndex: 2,
  reasons: ["number"],
  open: true,
  closedBy: null,
  options: {
    keep: true,
    swap: [{
      attemptIndex: 2,
      coverage: 0.92,
      status: "good",
      restore: [{ itemId: "c1", inSeconds: 1, outSeconds: 2 }],
      cut: [{ itemId: "c0", inSeconds: 0, outSeconds: 1 }],
      playback: { start: 1, end: 2 },
    }],
    cut: { targets: [{ itemId: "c0", inSeconds: 0, outSeconds: 1 }] },
  },
} as Card;

function cardsResult(overrides: Partial<{ takeId: string; sourceId: string; sequenceId: string; revision: number; cards: Card[]; language: "th" | "en" | null; transcriptVersion: number | null }> = {}) {
  return {
    takeId: "take-1",
    sourceId: "src_1",
    sequenceId: "seq-1",
    revision: 4,
    language: "en" as const,
    transcriptVersion: 1,
    cards: [card],
    ...overrides,
  };
}

function makeDeps(overrides: Partial<ReviewCardsDeps> = {}): ReviewCardsDeps {
  return {
    root: "/p",
    revision: 1,
    sequenceId: "seq-1",
    queueIdle: () => true,
    applyPrepared: vi.fn<(op: unknown, subject: string, options?: IntentOptions) => void>(),
    onRevised: vi.fn(async () => undefined),
    ...overrides,
  };
}

function opts(deps: ReviewCardsDeps, call = 0): IntentOptions {
  return vi.mocked(deps.applyPrepared).mock.calls[call]?.[2] as IntentOptions;
}

beforeEach(() => {
  cleanup();
  for (const fn of Object.values(api)) fn.mockReset();
  api.getSequence.mockResolvedValue({ sourceId: "src_1" });
  api.listTakes.mockResolvedValue({
    takes: [{ id: "take-1", draft: { sourceId: "src_1", step: "drafted" } }],
  });
  api.getTakeCards.mockResolvedValue(cardsResult());
  api.keepCard.mockResolvedValue(cardsResult({
    cards: [{ ...card, open: false, closedBy: "keep" }],
  }));
});

afterEach(cleanup);

describe("useReviewCards", () => {
  it("loads the cards of the take that owns the active source", async () => {
    const { result } = renderHook(() => useReviewCards(makeDeps()));

    await waitFor(() => expect(result.current.cards).toEqual([card]));
    expect(api.getTakeCards).toHaveBeenCalledWith("/p", "take-1");
    expect(result.current.hasDraft).toBe(true);
  });

  it("keeps no cards while loading and drops a response from an earlier source", async () => {
    const deferred: Record<string, (value: unknown) => void> = {};
    api.getSequence
      .mockResolvedValueOnce({ sourceId: "src_1" })
      .mockResolvedValue({ sourceId: "src_2" });
    api.listTakes.mockResolvedValue({
      takes: [
        { id: "take-1", draft: { sourceId: "src_1", step: "drafted" } },
        { id: "take-2", draft: { sourceId: "src_2", step: "drafted" } },
      ],
    });
    api.getTakeCards.mockImplementation((_root: string, takeId: string) =>
      takeId === "take-2"
        ? Promise.resolve(cardsResult({ takeId: "take-2", sourceId: "src_2", cards: [] }))
        : new Promise((resolve) => { deferred[takeId] = resolve; }),
    );
    const deps = makeDeps();
    const { result, rerender } = renderHook((props: ReviewCardsDeps) => useReviewCards(props), {
      initialProps: deps,
    });

    await waitFor(() => expect(typeof deferred["take-1"]).toBe("function"));
    expect(result.current.cards).toEqual([]);
    expect(result.current.takeId).toBeNull();

    rerender({ ...deps, revision: 2 });
    await waitFor(() => expect(result.current.takeId).toBe("take-2"));

    await act(async () => {
      deferred["take-1"]!(cardsResult());
    });
    expect(result.current.takeId).toBe("take-2");
    expect(result.current.cards).toEqual([]);
  });

  it("binds Swap to the cards' sequence and revision and never retries it", async () => {
    const deps = makeDeps();
    const { result } = renderHook(() => useReviewCards(deps));
    await waitFor(() => expect(result.current.cards).toHaveLength(1));

    await act(async () => {
      await result.current.swap(card, card.options.swap[0]!);
    });

    expect(deps.applyPrepared).toHaveBeenCalledWith(
      {
        kind: "swap",
        restore: card.options.swap[0]!.restore,
        cut: card.options.swap[0]!.cut,
        card: { ...card.id, attemptIndex: 2 },
      },
      "Swap beat 3",
      expect.objectContaining({ bound: { sequenceId: "seq-1", revision: 4 } }),
    );
    await act(async () => { opts(deps).onAck?.(); });
    expect(result.current.announcement).toBe("Beat 3 swapped to attempt 2.");
  });

  it("reloads and announces a changed draft when a card op fails", async () => {
    const deps = makeDeps();
    const { result } = renderHook(() => useReviewCards(deps));
    await waitFor(() => expect(result.current.cards).toHaveLength(1));

    await act(async () => {
      await result.current.cut(card, card.options.cut!.targets);
    });
    const before = api.getTakeCards.mock.calls.length;
    await act(async () => {
      opts(deps).onFail?.();
      await Promise.resolve();
    });

    expect(result.current.announcement).toBe("The draft changed. Check the card again.");
    expect(api.getTakeCards.mock.calls.length).toBeGreaterThan(before);
  });

  it("waits for the edit queue before posting Keep with the cards' revision", async () => {
    let idle = false;
    const deps = makeDeps({ queueIdle: () => idle });
    const { result } = renderHook(() => useReviewCards(deps));
    await waitFor(() => expect(result.current.cards).toHaveLength(1));

    const pending = result.current.keep(card);
    await act(async () => { await Promise.resolve(); });
    expect(api.keepCard).not.toHaveBeenCalled();

    idle = true;
    await act(async () => { await pending; });

    expect(api.keepCard).toHaveBeenCalledWith("/p", {
      takeId: "take-1",
      scriptRevision: "rev-1",
      beatId: "b2",
      sequenceId: "seq-1",
      expectedRevision: 4,
    });
    expect(result.current.cards[0]).toMatchObject({ closedBy: "keep" });
    expect(result.current.announcement).toBe("Beat 3 kept.");
  });

  it("announces and reloads when Keep is refused", async () => {
    api.keepCard.mockRejectedValueOnce(new Error("conflict"));
    const deps = makeDeps();
    const { result } = renderHook(() => useReviewCards(deps));
    await waitFor(() => expect(result.current.cards).toHaveLength(1));
    const before = api.getTakeCards.mock.calls.length;

    await act(async () => { await result.current.keep(card); });

    expect(result.current.announcement).toBe("The draft changed. Check the card again.");
    expect(api.getTakeCards.mock.calls.length).toBeGreaterThan(before);
    expect(result.current.cards).toHaveLength(1);
  });

  it("reloads on a sequence change at the same revision and ignores a late old response", async () => {
    const deferred: Record<string, (value: unknown) => void> = {};
    api.getTakeCards.mockImplementation((_root: string, takeId: string) =>
      new Promise((resolve) => { deferred[`${takeId}:${api.getTakeCards.mock.calls.length}`] = resolve; }),
    );
    const deps = makeDeps();
    const { result, rerender } = renderHook((props: ReviewCardsDeps) => useReviewCards(props), {
      initialProps: deps,
    });

    await waitFor(() => expect(Object.keys(deferred).length).toBe(1));
    const firstKey = Object.keys(deferred)[0]!;
    expect(result.current.cards).toEqual([]);

    rerender({ ...deps, sequenceId: "seq-2" });
    await waitFor(() => expect(Object.keys(deferred).length).toBe(2));
    const secondKey = Object.keys(deferred).find((key) => key !== firstKey)!;

    await act(async () => {
      deferred[secondKey]!(cardsResult({ sequenceId: "seq-2", cards: [] }));
    });
    await waitFor(() => expect(api.getTakeCards).toHaveBeenCalledTimes(2));
    await act(async () => {
      deferred[firstKey]!(cardsResult({ sequenceId: "seq-1", cards: [card] }));
    });

    expect(result.current.cards).toEqual([]);
    expect(result.current.takeId).toBe("take-1");
  });

  it("shows nothing when no take owns the active source", async () => {
    api.listTakes.mockResolvedValue({
      takes: [{ id: "take-2", draft: { sourceId: "src_other", step: "drafted" } }],
    });
    const { result } = renderHook(() => useReviewCards(makeDeps()));

    await waitFor(() => expect(api.listTakes).toHaveBeenCalled());
    expect(result.current.takeId).toBeNull();
    expect(result.current.cards).toEqual([]);
    expect(api.getTakeCards).not.toHaveBeenCalled();
  });
});

describe("useReviewCards punch-in binding", () => {
  it("exposes the take language and transcript version with the cards", async () => {
    const { result } = renderHook(() => useReviewCards(makeDeps()));

    await waitFor(() => expect(result.current.cards).toHaveLength(1));
    expect(result.current.language).toBe("en");
    expect(result.current.transcriptVersion).toBe(1);
  });

  it("posts a punch-in with the binding and the card identity", async () => {
    api.postSequenceOperation.mockResolvedValue({ ok: true, view: {} });
    const { result } = renderHook(() => useReviewCards(makeDeps()));

    await waitFor(() => expect(result.current.cards).toHaveLength(1));
    let outcome: unknown;
    await act(async () => {
      outcome = await result.current.punchIn(card, {
        kind: "punchIn",
        targets: [{ itemId: "c0", inSeconds: 0.5, outSeconds: 0.9 }],
        assetId: "asset-1",
        heardId: "hear-1",
        transcriptVersion: 1,
        heardSettingsHash: "hash-1",
        text: "fixed words",
        cover: "auto",
      });
    });

    expect(api.postSequenceOperation).toHaveBeenCalledTimes(1);
    expect(api.postSequenceOperation).toHaveBeenCalledWith({
      root: "/p",
      opId: expect.any(String),
      sequenceId: "seq-1",
      expectedRevision: 4,
      op: {
        kind: "punchIn",
        targets: [{ itemId: "c0", inSeconds: 0.5, outSeconds: 0.9 }],
        assetId: "asset-1",
        heardId: "hear-1",
        transcriptVersion: 1,
        heardSettingsHash: "hash-1",
        text: "fixed words",
        cover: "auto",
        card: card.id,
      },
    });
    expect(outcome).toEqual({ ok: true, view: {} });
  });

  it("refuses a punch-in without a loaded take", async () => {
    api.listTakes.mockResolvedValue({ takes: [] });
    const { result } = renderHook(() => useReviewCards(makeDeps()));

    await waitFor(() => expect(api.listTakes).toHaveBeenCalled());
    const outcome = await result.current.punchIn(card, {
      kind: "punchIn",
      targets: [{ itemId: "c0", inSeconds: 0.5, outSeconds: 0.9 }],
      assetId: "asset-1",
      heardId: "hear-1",
      transcriptVersion: 1,
      heardSettingsHash: "hash-1",
      text: "fixed words",
      cover: "auto",
    });
    expect(outcome).toEqual({
      ok: false,
      status: 422,
      code: "invalid-operation",
      message: "The draft changed. Check the card again.",
    });
    expect(api.postSequenceOperation).not.toHaveBeenCalled();
  });
});
