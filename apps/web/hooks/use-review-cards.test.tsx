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
}));

vi.mock("../lib/api-client", () => api);

const card: Card = {
  id: { takeId: "take-1", scriptRevision: "rev-1", beatId: "b2" },
  beatIndex: 2,
  reasons: ["number", "no-good-attempt"],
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
    }],
    cut: { targets: [{ itemId: "c0", inSeconds: 0, outSeconds: 1 }] },
  },
};

function makeDeps(overrides: Partial<ReviewCardsDeps> = {}): ReviewCardsDeps {
  return {
    root: "/p",
    revision: 1,
    applyPrepared: vi.fn<(op: unknown, subject: string, options?: IntentOptions) => void>(),
    onRevised: vi.fn(async () => undefined),
    ...overrides,
  };
}

beforeEach(() => {
  cleanup();
  for (const fn of Object.values(api)) fn.mockReset();
  api.getSequence.mockResolvedValue({ sourceId: "src_1" });
  api.listTakes.mockResolvedValue({
    takes: [{ id: "take-1", fileName: "take-1.mp4", draft: { sourceId: "src_1", step: "drafted" } }],
  });
  api.getTakeCards.mockResolvedValue({ takeId: "take-1", cards: [card] });
  api.keepCard.mockResolvedValue({
    takeId: "take-1",
    cards: [{ ...card, open: false, closedBy: "keep" }],
  });
});

afterEach(cleanup);

describe("useReviewCards", () => {
  it("loads the cards of the take that owns the active source", async () => {
    const { result } = renderHook(() => useReviewCards(makeDeps()));

    await waitFor(() => expect(result.current.takeId).toBe("take-1"));
    expect(api.getTakeCards).toHaveBeenCalledWith("/p", "take-1");
    expect(result.current.cards).toEqual([card]);
    expect(result.current.hasDraft).toBe(true);
  });

  it("refreshes when the sequence revision changes", async () => {
    const deps = makeDeps();
    const { result, rerender } = renderHook((props: ReviewCardsDeps) => useReviewCards(props), {
      initialProps: deps,
    });
    await waitFor(() => expect(api.getTakeCards).toHaveBeenCalledTimes(1));

    rerender({ ...deps, revision: 2 });

    await waitFor(() => expect(api.getTakeCards).toHaveBeenCalledTimes(2));
    expect(result.current.cards).toEqual([card]);
  });

  it("shows nothing when no take owns the active source", async () => {
    api.listTakes.mockResolvedValue({
      takes: [{ id: "take-2", draft: { sourceId: "src_other", step: "drafted" } }],
    });
    const { result } = renderHook(() => useReviewCards(makeDeps()));

    await waitFor(() => expect(api.listTakes).toHaveBeenCalled());
    expect(result.current.takeId).toBeNull();
    expect(result.current.cards).toEqual([]);
    expect(result.current.hasDraft).toBe(false);
    expect(api.getTakeCards).not.toHaveBeenCalled();
  });

  it("sends a Keep and updates the cards from the answer", async () => {
    const deps = makeDeps();
    const { result } = renderHook(() => useReviewCards(deps));
    await waitFor(() => expect(result.current.cards).toHaveLength(1));

    await act(async () => {
      await result.current.keep(card);
    });

    expect(api.keepCard).toHaveBeenCalledWith("/p", card.id);
    expect(result.current.cards[0]).toMatchObject({ open: false, closedBy: "keep" });
    expect(result.current.announcement).toBe("Beat 3 kept.");
  });

  it("sends the exact swap operation with the card identity", async () => {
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
        card: card.id,
      },
      "Swap beat 3",
      expect.objectContaining({ onFail: expect.any(Function) }),
    );
    const options = vi.mocked(deps.applyPrepared).mock.calls[0]?.[2] as IntentOptions;
    await act(async () => { options.onAck?.(); });
    expect(result.current.announcement).toBe("Beat 3 swapped to attempt 2.");
  });

  it("reloads the cards when a prepared operation fails", async () => {
    const deps = makeDeps();
    const { result } = renderHook(() => useReviewCards(deps));
    await waitFor(() => expect(result.current.cards).toHaveLength(1));

    await act(async () => {
      await result.current.cut(card, card.options.cut!.targets);
    });
    const before = api.getTakeCards.mock.calls.length;
    const options = vi.mocked(deps.applyPrepared).mock.calls[0]?.[2] as IntentOptions;
    await act(async () => {
      options.onFail?.();
      await Promise.resolve();
    });

    expect(api.getTakeCards.mock.calls.length).toBeGreaterThan(before);
  });

  it("sends the exact cut operation with the card identity", async () => {
    const deps = makeDeps();
    const { result } = renderHook(() => useReviewCards(deps));
    await waitFor(() => expect(result.current.cards).toHaveLength(1));

    await act(async () => {
      await result.current.cut(card, card.options.cut!.targets);
    });

    expect(deps.applyPrepared).toHaveBeenCalledWith(
      { kind: "cut", targets: card.options.cut!.targets, card: card.id },
      "Cut beat 3",
      expect.objectContaining({ onFail: expect.any(Function) }),
    );
    const options = vi.mocked(deps.applyPrepared).mock.calls[0]?.[2] as IntentOptions;
    await act(async () => { options.onAck?.(); });
    expect(result.current.announcement).toBe("Beat 3 cut.");
  });
});
