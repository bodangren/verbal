// @vitest-environment jsdom
// Edit inspector follow-ups: focus after Remove and Retry, the 24 px checkbox
// target, and the row start time (T13, T14, T16, T17).
import { readFileSync } from "node:fs";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_ACCEPTANCE, type CleanupProposal } from "@verbal/cleanup";
import { CleanupReview, type CleanupRowView } from "./CleanupReview";

afterEach(cleanup);

function proposal(
  id: string,
  category: CleanupProposal["category"],
  confidence = 0.9,
): CleanupProposal {
  return {
    id,
    category,
    fromIndex: 0,
    toIndex: 0,
    confidence,
    reason: `reason ${id}`,
    cover: "punch-in",
  };
}

const proposals: CleanupProposal[] = [proposal("p1", "filler"), proposal("p2", "stutter")];

const rows: CleanupRowView[] = [
  { id: "p1", before: "so", words: "um", after: "today", atSeconds: 12.4 },
  { id: "p2", before: "we", words: "uh", after: "go", atSeconds: 65 },
];

type Overrides = Partial<Parameters<typeof CleanupReview>[0]>;

function view(overrides: Overrides = {}) {
  return (
    <CleanupReview
      proposals={proposals}
      rows={rows}
      audioFixes={[]}
      acceptance={DEFAULT_ACCEPTANCE}
      onAcceptanceChange={vi.fn()}
      removeCount={0}
      onRemove={vi.fn()}
      onSelectRow={vi.fn()}
      {...overrides}
    />
  );
}

function openCategory(label: string) {
  fireEvent.click(screen.getByRole("button", { name: new RegExp(`^review ${label}$`, "i") }));
}

const UM_ROW = /remove .um. at 0:12/i;

describe("CleanupReview focus after Remove (T13)", () => {
  it("keeps a refused Remove from pulling focus to a Review toggle", () => {
    const onRemove = vi.fn();
    const checked = { ...DEFAULT_ACCEPTANCE, ids: ["p1"] };
    const { rerender } = render(
      view({ acceptance: checked, removeCount: 1, onRemove }),
    );
    openCategory("Filler Words");
    const remove = screen.getByRole("button", { name: "Remove 1" });
    remove.focus();
    fireEvent.click(remove);
    expect(onRemove).toHaveBeenCalledTimes(1);

    // A refused removal clears the answer and reads the list again: the hook
    // drops the checked ids, and the review is pending.
    rerender(
      view({
        proposals: [],
        rows: [],
        acceptance: DEFAULT_ACCEPTANCE,
        removeCount: 0,
        pending: true,
        onRemove,
      }),
    );
    expect(document.activeElement).toBe(remove);

    // The user moves focus. The refreshed list must not move it back.
    const slider = screen.getByRole("slider", { name: /aggressiveness/i });
    slider.focus();
    rerender(view({ acceptance: DEFAULT_ACCEPTANCE, removeCount: 0, onRemove }));
    expect(document.activeElement).toBe(slider);
  });

  it("moves focus to the first Review toggle after an accepted Remove when the pressed button loses focus", () => {
    const onRemove = vi.fn();
    const { rerender } = render(
      view({
        acceptance: { ...DEFAULT_ACCEPTANCE, ids: ["p1"] },
        removeCount: 1,
        onRemove,
      }),
    );
    openCategory("Filler Words");
    const remove = screen.getByRole("button", { name: "Remove 1" });
    remove.focus();
    fireEvent.click(remove);

    // The acknowledged removal disables the pressed button. A disabled
    // button cannot keep focus, so focus moves to the first Review toggle.
    rerender(
      view({
        proposals: [proposal("p2", "stutter")],
        rows: [rows[1]!],
        removeCount: 0,
        onRemove,
      }),
    );
    expect((document.activeElement as HTMLElement | null)?.textContent).toMatch(
      /Review Stutters/i,
    );
  });

  it("keeps the user's focus after an accepted Remove when it is not lost", () => {
    const onRemove = vi.fn();
    const { rerender } = render(
      view({
        acceptance: { ...DEFAULT_ACCEPTANCE, ids: ["p1"] },
        removeCount: 1,
        onRemove,
      }),
    );
    openCategory("Filler Words");
    fireEvent.click(screen.getByRole("button", { name: "Remove 1" }));
    const slider = screen.getByRole("slider", { name: /aggressiveness/i });
    slider.focus();

    rerender(
      view({
        proposals: [proposal("p2", "stutter")],
        rows: [rows[1]!],
        removeCount: 0,
        onRemove,
      }),
    );
    expect(document.activeElement).toBe(slider);
  });
});

describe("CleanupReview focus after Retry (T14)", () => {
  it("moves focus to the cleanup region when the Retry button goes away", () => {
    const onRetry = vi.fn();
    const { rerender } = render(view({ refreshFailed: true, onRetry }));
    const retry = screen.getByRole("button", { name: "Retry" });
    retry.focus();
    fireEvent.click(retry);
    expect(onRetry).toHaveBeenCalledTimes(1);

    // The press starts a run, so the alert and its button are gone.
    rerender(view({ refreshFailed: false, onRetry }));
    const section = screen.getByRole("region", { name: "Cleanup review" });
    expect(document.activeElement).toBe(section);
  });
});

describe("CleanupReview checkbox targets (T16)", () => {
  it("gives each cleanup checkbox label a 24 by 24 px minimum", () => {
    // jsdom has no layout. Read the contract from the page style instead:
    // every checkbox label of the review declares a minimum of 24 by 24 px.
    const style = document.createElement("style");
    style.textContent = readFileSync("apps/web/styles/globals.css", "utf8");
    document.head.append(style);
    render(view());
    openCategory("Filler Words");

    const labels = [
      screen.getByRole("checkbox", { name: UM_ROW }).closest("label"),
      screen.getByRole("checkbox", { name: /^select all filler words$/i }).closest("label"),
    ];
    const targets = labels.filter((label): label is HTMLLabelElement => label !== null);
    expect(targets).toHaveLength(2);
    const sizes = targets.map((target) => {
      const computed = window.getComputedStyle(target);
      const size = (value: string) => {
        const parsed = Number.parseFloat(value);
        return Number.isFinite(parsed) ? parsed : 0;
      };
      return { width: size(computed.minWidth), height: size(computed.minHeight) };
    });
    style.remove();
    for (const size of sizes) {
      expect(size.width).toBeGreaterThanOrEqual(24);
      expect(size.height).toBeGreaterThanOrEqual(24);
    }
  });
});

describe("CleanupReview row time (T17)", () => {
  it("shows each row start time and names it on the row control", () => {
    render(
      view({
        proposals: [proposal("p1", "filler"), proposal("p3", "filler")],
        rows: [
          { id: "p1", before: "", words: "um", after: "", atSeconds: 12.4 },
          { id: "p3", before: "", words: "er", after: "", atSeconds: 3725 },
        ],
      }),
    );
    openCategory("Filler Words");

    const removeBoxes = screen
      .getAllByRole("checkbox")
      .filter((box) => (box.getAttribute("aria-label") ?? "").startsWith("Remove "));
    expect(removeBoxes).toHaveLength(2);

    const first = removeBoxes[0]!.closest("li") as HTMLElement;
    expect(within(first).getByText("0:12")).toBeTruthy();
    expect(removeBoxes[0]!.getAttribute("aria-label")).toContain("0:12");

    // From one hour the time reads h:mm:ss.
    const hour = removeBoxes[1]!.closest("li") as HTMLElement;
    expect(within(hour).getByText("1:02:05")).toBeTruthy();
    expect(removeBoxes[1]!.getAttribute("aria-label")).toContain("1:02:05");
  });
});
