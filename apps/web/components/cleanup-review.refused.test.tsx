// @vitest-environment jsdom
// Edit inspector follow-up T13: a refused Remove clears the stored focus
// target, also when the user did not move the focus.
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_ACCEPTANCE, type CleanupProposal } from "@verbal/cleanup";
import { CleanupReview, type CleanupReviewProps } from "./CleanupReview";

afterEach(cleanup);

const proposals: CleanupProposal[] = [
  {
    id: "p1",
    category: "filler",
    fromIndex: 0,
    toIndex: 0,
    confidence: 0.9,
    reason: "filler",
    cover: "punch-in",
  },
];

function view(overrides: Partial<CleanupReviewProps> = {}) {
  return (
    <CleanupReview
      proposals={proposals}
      rows={[{ id: "p1", before: "so", words: "um", after: "today", atSeconds: 12 }]}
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

describe("CleanupReview refused Remove (T13)", () => {
  it("leaves a lost focus alone when the list comes back after a refusal", () => {
    let refuse: () => void = () => undefined;
    const onRemove = vi.fn((onRefused: () => void) => {
      refuse = onRefused;
    });
    const { rerender } = render(
      view({ acceptance: { ...DEFAULT_ACCEPTANCE, ids: ["p1"] }, removeCount: 1, onRemove }),
    );
    const remove = screen.getByRole("button", { name: "Remove 1" });
    remove.focus();
    fireEvent.click(remove);
    refuse();

    rerender(view({ proposals: [], rows: [], pending: true, onRemove }));
    (document.activeElement as HTMLElement).blur();
    rerender(view({ onRemove }));

    expect(document.activeElement).toBe(document.body);
  });
});
