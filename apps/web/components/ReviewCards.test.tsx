// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import type { Card } from "@verbal/takes";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ReviewCards, type ReviewCardsProps } from "./ReviewCards";

afterEach(cleanup);

function card(overrides: Partial<Card> = {}): Card {
  return {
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
    fix: { kind: "off" },
    ...overrides,
  } as Card;
}

function props(overrides: Partial<ReviewCardsProps> = {}): ReviewCardsProps {
  return {
    cards: [card()],
    takeId: "take-1",
    hasDraft: true,
    announcement: "",
    onKeep: vi.fn(),
    onSwap: vi.fn(),
    onCut: vi.fn(),
    onFix: vi.fn(),
    onPlay: vi.fn(),
    ...overrides,
  };
}

function openItems(): HTMLElement[] {
  return Array.from(
    screen.getByRole("list", { name: "Open cards" }).querySelectorAll(":scope > li"),
  ) as HTMLElement[];
}

describe("ReviewCards", () => {
  it("lists open cards in beat order with plain reasons and badges", () => {
    const p = props({
      cards: [
        card({ id: { takeId: "take-1", scriptRevision: "rev-1", beatId: "b5" }, beatIndex: 4, reasons: ["skipped"] }),
        card({ id: { takeId: "take-1", scriptRevision: "rev-1", beatId: "b2" }, beatIndex: 1, reasons: ["two-good-attempts", "name"] }),
      ],
    });
    render(<ReviewCards {...p} />);

    const items = openItems();
    expect(items).toHaveLength(2);
    expect(items[0]?.textContent).toContain("Beat 2");
    expect(items[0]?.textContent).toContain("Two good attempts");
    expect(items[0]?.textContent).toContain("Wrong name");
    expect(items[1]?.textContent).toContain("Beat 5");
    expect(items[1]?.textContent).toContain("Beat skipped");
    expect(within(items[0]!).getByText("NEEDS A DECISION")).toBeTruthy();
  });

  it("sends Keep, Cut and a single-alternative Swap with the exact card", () => {
    const p = props();
    render(<ReviewCards {...p} />);
    const item = openItems()[0]!;

    fireEvent.click(within(item).getByRole("button", { name: "Keep" }));
    expect(p.onKeep).toHaveBeenCalledWith(p.cards[0]);
    fireEvent.click(within(item).getByRole("button", { name: "Cut" }));
    expect(p.onCut).toHaveBeenCalledWith(p.cards[0], p.cards[0]!.options.cut!.targets);
    fireEvent.click(within(item).getByRole("button", { name: "Swap" }));
    expect(p.onSwap).toHaveBeenCalledWith(p.cards[0], p.cards[0]!.options.swap[0]);
  });

  it("needs a pick before swapping when there are two alternatives", () => {
    const options = [
      { ...card().options.swap[0]!, attemptIndex: 2, coverage: 0.92 },
      { ...card().options.swap[0]!, attemptIndex: 3, coverage: 0.8 },
    ];
    const p = props({ cards: [card({ options: { ...card().options, swap: options } })] });
    render(<ReviewCards {...p} />);
    const item = openItems()[0]!;

    fireEvent.click(within(item).getByRole("button", { name: "Swap" }));
    expect(p.onSwap).not.toHaveBeenCalled();

    fireEvent.click(within(item).getByRole("radio", { name: "Attempt 3 — 80%" }));
    fireEvent.click(within(item).getByRole("button", { name: "Swap" }));
    expect(p.onSwap).toHaveBeenCalledWith(p.cards[0], options[1]);
  });

  it("plays an attempt's range", () => {
    const p = props();
    render(<ReviewCards {...p} />);

    fireEvent.click(within(openItems()[0]!).getByRole("button", { name: "Play attempt 2" }));
    expect(p.onPlay).toHaveBeenCalledWith(1, 2);
  });

  it("handles K, S and X only with focus in the list and no modifiers", () => {
    const p = props();
    render(<><input aria-label="Script" /><ReviewCards {...p} /></>);
    const item = openItems()[0]!;
    item.focus();

    fireEvent.keyDown(item, { key: "k" });
    expect(p.onKeep).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(item, { key: "x" });
    expect(p.onCut).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(item, { key: "s" });
    expect(p.onSwap).toHaveBeenCalledTimes(1);

    fireEvent.keyDown(item, { key: "k", ctrlKey: true });
    fireEvent.keyDown(item, { key: "k", repeat: true });
    expect(p.onKeep).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(screen.getByLabelText("Script"), { key: "k" });
    expect(p.onKeep).toHaveBeenCalledTimes(1);
  });

  it("focuses the picker with S when there are several alternatives", () => {
    const options = [
      { ...card().options.swap[0]!, attemptIndex: 2 },
      { ...card().options.swap[0]!, attemptIndex: 3 },
    ];
    const p = props({ cards: [card({ options: { ...card().options, swap: options } })] });
    render(<ReviewCards {...p} />);
    const item = openItems()[0]!;
    item.focus();

    fireEvent.keyDown(item, { key: "s" });

    expect(document.activeElement).toBe(
      within(openItems()[0]!).getByRole("radio", { name: "Attempt 2 — 92%" }),
    );
    expect(p.onSwap).not.toHaveBeenCalled();
  });

  it("collapses decided cards with the right wording", () => {
    const p = props({
      cards: [
        card({ id: { takeId: "take-1", scriptRevision: "rev-1", beatId: "b1" }, beatIndex: 0, open: false, closedBy: "keep" }),
        card({ id: { takeId: "take-1", scriptRevision: "rev-1", beatId: "b3" }, beatIndex: 2, open: false, closedBy: "cut" }),
        card({
          id: { takeId: "take-1", scriptRevision: "rev-1", beatId: "b5" },
          beatIndex: 4,
          open: false,
          closedBy: "swap",
          selectedAttempt: 2,
        } as Card),
      ],
    });
    render(<ReviewCards {...p} />);

    const decided = within(screen.getByRole("list", { name: "Decided cards" }));
    expect(decided.getByText("Beat 1 kept")).toBeTruthy();
    expect(decided.getByText("Beat 3 cut")).toBeTruthy();
    expect(decided.getByText("Beat 5 swapped to attempt 2")).toBeTruthy();
    expect(screen.queryByRole("list", { name: "Open cards" })).toBeNull();
  });

  it("offers Keep only for a skipped beat without material", () => {
    const p = props({
      cards: [card({
        reasons: ["skipped"],
        options: { keep: true, swap: [], cut: null },
      })],
    });
    render(<ReviewCards {...p} />);
    const item = openItems()[0]!;

    expect(within(item).getByRole("button", { name: "Keep" })).toBeTruthy();
    expect(within(item).queryByRole("button", { name: "Swap" })).toBeNull();
    expect(within(item).queryByRole("button", { name: "Cut" })).toBeNull();
  });

  it("shows the empty state and the polite announcement", () => {
    const p = props({ cards: [], announcement: "Beat 3 kept." });
    render(<ReviewCards {...p} />);

    expect(screen.getByText("The draft needs no decisions.")).toBeTruthy();
    const region = screen.getAllByRole("status").find((element) =>
      element.getAttribute("aria-live") === "polite",
    );
    expect(region?.textContent).toBe("Beat 3 kept.");
  });

  it("ignores Shift-modified shortcuts", () => {
    const p = props();
    render(<ReviewCards {...p} />);
    const item = openItems()[0]!;
    item.focus();

    fireEvent.keyDown(item, { key: "K", shiftKey: true });
    expect(p.onKeep).not.toHaveBeenCalled();
    fireEvent.keyDown(item, { key: "x", shiftKey: true });
    expect(p.onCut).not.toHaveBeenCalled();
  });

  it("keys attempt radios by the full card identity", () => {
    const twoOptions = { ...card().options, swap: [
      { ...card().options.swap[0]!, attemptIndex: 2 },
      { ...card().options.swap[0]!, attemptIndex: 3 },
    ] };
    const first = card({
      id: { takeId: "take-1", scriptRevision: "rev-1", beatId: "b1" },
      beatIndex: 0,
      options: twoOptions,
    });
    const second = card({
      id: { takeId: "take-1", scriptRevision: "rev-1", beatId: "b5" },
      beatIndex: 4,
      options: twoOptions,
    });
    const p = props({ cards: [first, second] });
    render(<ReviewCards {...p} />);
    const items = openItems();
    const radios = items.flatMap((item) => within(item).getAllByRole("radio"));
    expect(radios).toHaveLength(4);
    expect(radios[1]).not.toBe(radios[3]);

    items[1]!.focus();
    fireEvent.keyDown(items[1]!, { key: "s" });
    expect(document.activeElement).toBe(radios[2]);
  });

  it("plays the recorded playback extent, not the restore targets", () => {
    const option = {
      ...card().options.swap[0]!,
      restore: [{ itemId: "c1" }],
      playback: { start: 0.25, end: 3.5 },
    };
    const p = props({ cards: [card({ options: { ...card().options, swap: [option] } } as Card)] });
    render(<ReviewCards {...p} />);

    fireEvent.click(within(openItems()[0]!).getByRole("button", { name: "Play attempt 2" }));
    expect(p.onPlay).toHaveBeenCalledWith(0.25, 3.5);
  });

  it("renders nothing when no take owns the source", () => {
    render(<ReviewCards {...props({ takeId: null, cards: [] })} />);
    expect(screen.queryByText("The draft needs no decisions.")).toBeNull();
  });
});

describe("ReviewCards fix with my voice", () => {
  it("offers the fix for a ready card and reports the card", () => {
    const ready = card({
      fix: {
        kind: "ready",
        targets: [{ itemId: "c0", inSeconds: 0.5, outSeconds: 0.9 }],
        text: "1999",
        span: { startSeconds: 0.5, endSeconds: 0.9, takeWordIds: ["w1"] },
      },
    });
    const p = props({ cards: [ready] });
    render(<ReviewCards {...p} />);
    fireEvent.click(within(openItems()[0]!).getByRole("button", { name: "Fix with my voice" }));
    expect(p.onFix).toHaveBeenCalledWith(ready);
  });

  it("disables the fix with its reason and keeps Keep, Swap and Cut", () => {
    const disabled = card({
      fix: { kind: "disabled", reason: "This beat plays more than one attempt. Keep one attempt before you fix a word." },
    });
    const p = props({ cards: [disabled] });
    render(<ReviewCards {...p} />);
    const item = openItems()[0]!;
    const button = within(item).getByRole("button", { name: "Fix with my voice" });
    expect((button as HTMLButtonElement).disabled).toBe(true);
    expect(within(item).getByText("This beat plays more than one attempt. Keep one attempt before you fix a word.")).toBeTruthy();
    fireEvent.click(button);
    expect(p.onFix).not.toHaveBeenCalled();
    expect(within(item).getByRole("button", { name: "Keep" })).toBeTruthy();
  });

  it("shows no fix control when the action is absent", () => {
    const p = props({ cards: [card({ fix: { kind: "off" } })] });
    render(<ReviewCards {...p} />);
    expect(within(openItems()[0]!).queryByRole("button", { name: "Fix with my voice" })).toBeNull();
  });
});
