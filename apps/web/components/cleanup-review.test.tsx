// @vitest-environment jsdom
// The Cleanup review as category cards and a review list (FR3, F4): counts,
// row names, confidence words, the slider value, and the checked-row states.
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_ACCEPTANCE, type Acceptance, type CleanupProposal } from "@verbal/cleanup";
import { CleanupReview, type CleanupRowView } from "./CleanupReview";

afterEach(cleanup);

function proposal(
  id: string,
  category: CleanupProposal["category"],
  confidence: number,
  cover: CleanupProposal["cover"] = "punch-in",
): CleanupProposal {
  return { id, category, fromIndex: 0, toIndex: 0, confidence, reason: `reason ${id}`, cover };
}

const proposals: CleanupProposal[] = [
  proposal("p1", "filler", 0.95),
  proposal("p2", "filler", 0.8),
  proposal("p3", "filler", 0.5, "slide"),
  proposal("p4", "stutter", 0.9),
  proposal("p5", "repetition", 0.8, "cutaway"),
];

const rows: CleanupRowView[] = [
  { id: "p1", before: "so", words: "um", after: "today", atSeconds: 12.4 },
  { id: "p2", before: "and", words: "uh", after: "then", atSeconds: 65 },
  { id: "p3", before: "well", words: "er", after: "yes", atSeconds: 3 },
  { id: "p4", before: "we", words: "the", after: "plan", atSeconds: 20 },
  { id: "p5", before: "so", words: "I think", after: "we", atSeconds: 30 },
];

const audioFixes = [{ id: "a1", kind: "hum" as const, reason: "50 Hz hum" }];

type Overrides = Partial<Parameters<typeof CleanupReview>[0]> & {
  initial?: Acceptance;
  onChange?: (next: Acceptance) => void;
};

/** Holds the acceptance the way the workspace does, so clicks change what renders. */
function Harness({ initial = DEFAULT_ACCEPTANCE, onChange, ...overrides }: Overrides) {
  const [acceptance, setAcceptance] = useState(initial);
  return (
    <CleanupReview
      proposals={proposals}
      rows={rows}
      audioFixes={audioFixes}
      acceptance={acceptance}
      onAcceptanceChange={(next) => {
        setAcceptance(next);
        onChange?.(next);
      }}
      removeCount={acceptance.ids.length}
      onRemove={vi.fn()}
      onSelectRow={vi.fn()}
      {...overrides}
    />
  );
}

function openCategory(label: string) {
  fireEvent.click(screen.getByRole("button", { name: new RegExp(`^review ${label}$`, "i") }));
}

function rowCheckbox(name: string): HTMLInputElement {
  return screen.getByRole("checkbox", { name }) as HTMLInputElement;
}

function categoryCheckbox(label: string): HTMLInputElement {
  return screen.getByRole("checkbox", {
    name: new RegExp(`^select all ${label}$`, "i"),
  }) as HTMLInputElement;
}

const UM = "Remove “um” at 0:12";
const UH = "Remove “uh” at 1:05";
const ER = "Remove “er” at 0:03";

describe("CleanupReview cards", () => {
  it("shows one card per category with a count", () => {
    render(<Harness />);

    expect(screen.getByRole("region", { name: /cleanup review/i })).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Filler Words · 3 Found" })).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Stutters · 1 Found" })).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Repetitions · 1 Found" })).toBeTruthy();
    expect(screen.queryByRole("heading", { name: /dead air/i })).toBeNull();
  });

  it("names the other categories and counts a single find", () => {
    render(
      <Harness
        proposals={[proposal("d1", "dead-air", 0.9), proposal("f1", "false-start", 0.9)]}
        rows={[
          { id: "d1", before: "", words: "…", after: "so", atSeconds: 1 },
          { id: "f1", before: "", words: "wh", after: "what", atSeconds: 2 },
        ]}
      />,
    );

    expect(screen.getByRole("heading", { name: "Dead Air · 1 Found" })).toBeTruthy();
    expect(screen.getByRole("heading", { name: "False Starts · 1 Found" })).toBeTruthy();
  });

  it("lists no row until a category is reviewed", () => {
    render(<Harness />);

    expect(screen.queryByRole("checkbox", { name: /^Remove “/ })).toBeNull();
    openCategory("Filler Words");

    expect(screen.getAllByRole("checkbox", { name: /^Remove “/ })).toHaveLength(3);
  });

  it("shows one category at a time", () => {
    render(<Harness />);

    openCategory("Filler Words");
    expect(screen.queryByRole("checkbox", { name: "Remove “the” at 0:20" })).toBeNull();

    openCategory("Stutters");

    expect(screen.getByRole("checkbox", { name: "Remove “the” at 0:20" })).toBeTruthy();
    expect(screen.queryByRole("checkbox", { name: UM })).toBeNull();
  });

  it("keeps the audio fixes list", () => {
    render(<Harness />);

    expect(screen.getByText("50 Hz hum")).toBeTruthy();
  });

  it("no longer offers per-proposal accept labels or a count of accepted proposals", () => {
    render(<Harness />);
    openCategory("Filler Words");

    expect(screen.queryByLabelText(/accept proposal/i)).toBeNull();
    expect(screen.queryByLabelText(/accept all/i)).toBeNull();
    expect(screen.queryByText(/proposals accepted/i)).toBeNull();
    expect(screen.queryByRole("button", { name: /remove accepted/i })).toBeNull();
  });
});

describe("CleanupReview rows", () => {
  it("names each checkbox by its struck words and start time", () => {
    render(<Harness />);
    openCategory("Filler Words");

    expect(rowCheckbox(UM)).toBeTruthy();
    expect(rowCheckbox(UH)).toBeTruthy();
    expect(rowCheckbox(ER)).toBeTruthy();
  });

  it("names a multi-word proposal by all of its words", () => {
    render(<Harness />);
    openCategory("Repetitions");

    expect(rowCheckbox("Remove “I think” at 0:30")).toBeTruthy();
  });

  it("shows the words in context with the proposal struck through", () => {
    render(<Harness />);
    openCategory("Filler Words");

    const row = rowCheckbox(UM).closest("li") as HTMLElement;
    const struck = within(row).getByText("um");
    expect(struck.tagName).toBe("S");
    expect(row.textContent).toContain("so");
    expect(row.textContent).toContain("today");
    expect(row.querySelectorAll("s")).toHaveLength(1);
  });

  it("shows confidence as a word and no percentage", () => {
    render(<Harness />);
    openCategory("Filler Words");

    const high = rowCheckbox(UM).closest("li") as HTMLElement;
    const medium = rowCheckbox(UH).closest("li") as HTMLElement;
    const low = rowCheckbox(ER).closest("li") as HTMLElement;
    expect(within(high).getByText("High")).toBeTruthy();
    expect(within(medium).getByText("Medium")).toBeTruthy();
    expect(within(low).getByText("Low")).toBeTruthy();
    expect(high.textContent).not.toMatch(/95\s*%/);
  });

  it("moves the proposal id and the cover to a details line", () => {
    render(<Harness />);
    openCategory("Filler Words");

    const row = rowCheckbox(ER).closest("li") as HTMLElement;
    const details = row.querySelector(".cleanup__details");
    expect(details).not.toBeNull();
    expect(details?.textContent).toContain("p3");
    expect(details?.textContent).toContain("Cover: slide");
    const main = (row.textContent ?? "").replace(details?.textContent ?? "", "");
    expect(main).not.toContain("Cover");
    expect(main).not.toContain("p3");
  });

  it("selects the row's words when the row is clicked, not when its checkbox is", () => {
    const onSelectRow = vi.fn();
    render(<Harness onSelectRow={onSelectRow} />);
    openCategory("Filler Words");

    fireEvent.click(rowCheckbox(UM));
    expect(onSelectRow).not.toHaveBeenCalled();

    fireEvent.click(within(rowCheckbox(UH).closest("li") as HTMLElement).getByText("uh"));
    expect(onSelectRow).toHaveBeenCalledTimes(1);
    expect(onSelectRow).toHaveBeenCalledWith("p2");
  });
});

describe("CleanupReview aggressiveness", () => {
  it("shows the value as a percentage and gives the slider its value text", () => {
    render(<Harness />);

    const slider = screen.getByRole("slider", { name: /aggressiveness/i });
    expect(slider.getAttribute("aria-valuetext")).toBe("50%");
    expect(screen.getByText("50%")).toBeTruthy();

    fireEvent.change(slider, { target: { value: "0.8" } });

    expect(slider.getAttribute("aria-valuetext")).toBe("80%");
    expect(screen.getByText("80%")).toBeTruthy();
    expect(screen.queryByText("50%")).toBeNull();
  });

  it("reports the new aggressiveness through the acceptance", () => {
    const onChange = vi.fn();
    render(<Harness onChange={onChange} />);

    fireEvent.change(screen.getByRole("slider", { name: /aggressiveness/i }), {
      target: { value: "0.8" },
    });

    expect(onChange).toHaveBeenCalledWith(expect.objectContaining({ aggressiveness: 0.8 }));
  });
});

describe("CleanupReview checked rows (F4)", () => {
  it("starts with every row unchecked and the category unchecked", () => {
    render(<Harness />);
    openCategory("Filler Words");

    expect(rowCheckbox(UM).checked).toBe(false);
    expect(rowCheckbox(UH).checked).toBe(false);
    expect(categoryCheckbox("Filler Words").checked).toBe(false);
    expect(categoryCheckbox("Filler Words").indeterminate).toBe(false);
  });

  it("checks every eligible row from the category and clears them on the next click", () => {
    render(<Harness />);
    openCategory("Filler Words");

    fireEvent.click(categoryCheckbox("Filler Words"));

    expect(rowCheckbox(UM).checked).toBe(true);
    expect(rowCheckbox(UH).checked).toBe(true);
    expect(rowCheckbox(ER).checked).toBe(true);
    expect(categoryCheckbox("Filler Words").checked).toBe(true);
    expect(screen.getByRole("button", { name: "Remove 3" })).toBeTruthy();

    fireEvent.click(categoryCheckbox("Filler Words"));

    expect(rowCheckbox(UM).checked).toBe(false);
    expect(rowCheckbox(ER).checked).toBe(false);
    expect(categoryCheckbox("Filler Words").checked).toBe(false);
  });

  it("shows a mixed state after one row is cleared and checks all eligible rows again", () => {
    render(<Harness />);
    openCategory("Filler Words");
    fireEvent.click(categoryCheckbox("Filler Words"));

    fireEvent.click(rowCheckbox(UH));

    expect(rowCheckbox(UH).checked).toBe(false);
    expect(rowCheckbox(UM).checked).toBe(true);
    expect(categoryCheckbox("Filler Words").indeterminate).toBe(true);

    fireEvent.click(categoryCheckbox("Filler Words"));

    expect(rowCheckbox(UH).checked).toBe(true);
    expect(categoryCheckbox("Filler Words").indeterminate).toBe(false);
  });

  it("changes only its own row when a row is toggled", () => {
    const onChange = vi.fn();
    render(<Harness onChange={onChange} />);
    openCategory("Filler Words");

    fireEvent.click(rowCheckbox(UH));

    expect(onChange).toHaveBeenLastCalledWith(
      expect.objectContaining({ ids: ["p2"], categories: [] }),
    );
    expect(rowCheckbox(UM).checked).toBe(false);
    expect(categoryCheckbox("Filler Words").indeterminate).toBe(true);
  });

  it("disables rows below the threshold and never checks them from the category", () => {
    render(<Harness initial={{ ...DEFAULT_ACCEPTANCE, aggressiveness: 0.15 }} />);
    openCategory("Filler Words");

    expect(rowCheckbox(UM).disabled).toBe(false);
    expect(rowCheckbox(UH).disabled).toBe(true);
    expect(rowCheckbox(ER).disabled).toBe(true);

    fireEvent.click(categoryCheckbox("Filler Words"));

    expect(rowCheckbox(UM).checked).toBe(true);
    expect(rowCheckbox(UH).checked).toBe(false);
    expect(rowCheckbox(ER).checked).toBe(false);
    expect(categoryCheckbox("Filler Words").checked).toBe(true);
  });

  it("disables the category and every row when no row is eligible", () => {
    render(<Harness initial={{ ...DEFAULT_ACCEPTANCE, aggressiveness: 0 }} />);
    openCategory("Filler Words");

    expect(categoryCheckbox("Filler Words").disabled).toBe(true);
    expect(rowCheckbox(UM).disabled).toBe(true);
    expect(rowCheckbox(UH).disabled).toBe(true);
    expect(rowCheckbox(ER).disabled).toBe(true);
  });

  it("drops ineligible choices when the slider tightens and leaves new rows unchecked when it loosens", () => {
    render(<Harness />);
    openCategory("Filler Words");
    fireEvent.click(categoryCheckbox("Filler Words"));
    const slider = screen.getByRole("slider", { name: /aggressiveness/i });

    fireEvent.change(slider, { target: { value: "0.15" } });

    expect(rowCheckbox(UM).checked).toBe(true);
    expect(rowCheckbox(UH).checked).toBe(false);
    expect(rowCheckbox(ER).checked).toBe(false);
    expect(screen.getByRole("button", { name: "Remove 1" })).toBeTruthy();

    fireEvent.change(slider, { target: { value: "0.5" } });

    expect(rowCheckbox(UM).checked).toBe(true);
    expect(rowCheckbox(UH).checked).toBe(false);
    expect(rowCheckbox(ER).checked).toBe(false);
    expect(rowCheckbox(UH).disabled).toBe(false);
  });

  it("keeps the checked ids when the open category changes", () => {
    render(<Harness />);
    openCategory("Filler Words");
    fireEvent.click(rowCheckbox(UM));

    openCategory("Stutters");
    fireEvent.click(screen.getByRole("checkbox", { name: "Remove “the” at 0:20" }));
    openCategory("Filler Words");

    expect(rowCheckbox(UM).checked).toBe(true);
    expect(rowCheckbox(UH).checked).toBe(false);
    expect(screen.getByRole("button", { name: "Remove 2" })).toBeTruthy();
  });
});

describe("CleanupReview removal", () => {
  it("names the button with the count and calls remove once", () => {
    const onRemove = vi.fn();
    render(<Harness onRemove={onRemove} removeCount={2} />);

    fireEvent.click(screen.getByRole("button", { name: "Remove 2" }));

    expect(onRemove).toHaveBeenCalledTimes(1);
  });

  it("disables removal with nothing checked and while an edit or refresh is pending", () => {
    const { rerender } = render(<Harness removeCount={0} />);
    expect((screen.getByRole("button", { name: "Remove 0" }) as HTMLButtonElement).disabled).toBe(true);

    rerender(<Harness removeCount={3} busy />);
    expect((screen.getByRole("button", { name: "Remove 3" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("shows the refresh failure with a retry and no removal", () => {
    const onRetry = vi.fn();
    render(<Harness removeCount={2} refreshFailed onRetry={onRetry} />);

    expect(screen.getByText("The transcript changed. Refresh Cleanup.")).toBeTruthy();
    expect((screen.getByRole("button", { name: "Remove 2" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it("shows no retry when the review is current", () => {
    render(<Harness />);

    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
    expect(screen.queryByText(/refresh cleanup/i)).toBeNull();
  });
});

describe("CleanupReview without freeze (Phase 3, FR5)", () => {
  // Freeze Master moves to the collapsed Advanced section of the inspector. The Cleanup card no
  // longer shows it, even when a caller still passes the old `onFreeze` prop.
  it("does not render Freeze Master in the cleanup card", () => {
    render(<Harness {...({ onFreeze: vi.fn() } as object)} />);

    expect(screen.queryByRole("button", { name: /freeze master/i })).toBeNull();
    expect(screen.queryByText(/freeze/i)).toBeNull();
  });

  it("does not render Freeze Master after the review opens", () => {
    render(<Harness {...({ onFreeze: vi.fn() } as object)} />);
    openCategory("Filler Words");

    expect(screen.queryByRole("button", { name: /freeze master/i })).toBeNull();
  });

  it("keeps Remove as the only action of the card", () => {
    render(<Harness />);

    const actions = document.querySelector(".cleanup__actions");
    expect(actions).not.toBeNull();
    expect(within(actions as HTMLElement).getAllByRole("button").map((button) => button.textContent)).toEqual([
      "Remove 0",
    ]);
  });
});
