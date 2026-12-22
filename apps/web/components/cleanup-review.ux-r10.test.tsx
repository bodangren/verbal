// @vitest-environment jsdom
// UX browser r10 (c0f3c2e) F1/F2: cleanup row words need spaces in context,
// and keyboard focus must not fall to body after Remove.
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_ACCEPTANCE, type Acceptance, type CleanupProposal } from "@verbal/cleanup";
import { CleanupReview, type CleanupRowView } from "./CleanupReview";

afterEach(cleanup);

function proposal(
  id: string,
  category: CleanupProposal["category"],
  confidence: number,
): CleanupProposal {
  return { id, category, fromIndex: 0, toIndex: 0, confidence, reason: `reason ${id}`, cover: "punch-in" };
}

const proposals: CleanupProposal[] = [
  proposal("p1", "filler", 0.95),
  proposal("p2", "stutter", 0.9),
];

const rows: CleanupRowView[] = [
  { id: "p1", before: "so", words: "um", after: "I", atSeconds: 12.4 },
  { id: "p2", before: "should", words: "uh", after: "go", atSeconds: 20 },
];

/** Harness that acknowledges removal by dropping the removed proposals/rows. */
function Harness({ initial = DEFAULT_ACCEPTANCE }: { initial?: Acceptance }) {
  const [acceptance, setAcceptance] = useState(initial);
  const [current, setCurrent] = useState(proposals);
  const [currentRows, setCurrentRows] = useState(rows);
  return (
    <CleanupReview
      proposals={current}
      rows={currentRows}
      audioFixes={[]}
      acceptance={acceptance}
      onAcceptanceChange={setAcceptance}
      removeCount={acceptance.ids.length}
      onRemove={() => {
        const removed = new Set(acceptance.ids);
        setCurrent((value) => value.filter((p) => !removed.has(p.id)));
        setCurrentRows((value) => value.filter((row) => !removed.has(row.id)));
        setAcceptance((value) => ({ ...value, ids: [] }));
      }}
      onSelectRow={() => undefined}
    />
  );
}

function openCategory(label: string) {
  fireEvent.click(screen.getByRole("button", { name: new RegExp(`^review ${label}$`, "i") }));
}

describe("CleanupReview UX r10", () => {
  it("F1: row button text and accessible name space before/words/after (no double spaces, no missing spaces)", () => {
    render(<Harness />);

    openCategory("Filler Words");
    // The context button (not the checkbox) names the row by its words.
    const row = screen.getByRole("button", { name: /um/i });
    // Visible text and accessible name must read the words in context.
    expect(row.textContent).toBe("so um I");
    expect(row.getAttribute("aria-label")).toBeNull(); // name comes from content
    expect(row.textContent).not.toContain("  ");

    openCategory("Stutters");
    const stutter = screen.getByRole("button", { name: /uh/i });
    expect(stutter.textContent).toBe("should uh go");
  });

  it("F1: empty before or after adds no leading/trailing space", () => {
    render(
      <CleanupReview
        proposals={[proposal("p1", "filler", 0.95)]}
        rows={[{ id: "p1", before: "", words: "um", after: "I", atSeconds: 1 }]}
        audioFixes={[]}
        acceptance={DEFAULT_ACCEPTANCE}
        onAcceptanceChange={() => undefined}
        removeCount={0}
        onRemove={() => undefined}
        onSelectRow={() => undefined}
      />,
    );

    openCategory("Filler Words");
    const row = screen.getByRole("button", { name: /um/i });
    expect(row.textContent).toBe("um I");
    expect(row.textContent?.startsWith(" ")).toBe(false);
    expect(row.textContent?.endsWith(" ")).toBe(false);
  });

  it("F2: after Remove is pressed and the removal is acknowledged, focus stays inside the cleanup card (not body)", () => {
    // Contract (Green must satisfy): after Remove, focus moves to the first
    // "Review <Category>" toggle button when any category card remains;
    // otherwise focus moves to the Cleanup Review section
    // (section[aria-label="Cleanup Review"], focusable via tabIndex={-1}).
    render(<Harness />);

    openCategory("Filler Words");
    fireEvent.click(screen.getByRole("checkbox", { name: /remove .um. at 0:12/i }));
    const remove = screen.getByRole("button", { name: /^remove 1$/i });
    remove.focus();
    expect(document.activeElement).toBe(remove);

    fireEvent.click(remove);

    const section = screen.getByRole("region", { name: /cleanup review/i });
    expect(document.activeElement).not.toBe(document.body);
    expect(section.contains(document.activeElement) || document.activeElement === section).toBe(true);
    // A remaining card exists (Stutters), so focus lands on its Review toggle.
    expect((document.activeElement as HTMLElement | null)?.textContent).toMatch(/Review Stutters/i);
  });
});
