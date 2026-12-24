// @vitest-environment jsdom
// The Undo history list of the Edit inspector (FR4, F6). Planned API for Green:
//
//   import { UndoHistory } from "./UndoHistory";
//   <UndoHistory
//     history={readonly HistoryEntry[]}   // newest first, from the server view
//     canUndo canRedo undoLabel redoLabel // the existing controller values
//     onUndo onRedo                       // one step each
//     onJump={(seq: number) => void}      // one jump to the state after that edit
//   />
//
// DOM contract: a region named "Undo history" holds the Undo and Redo buttons at the top, then an
// ordered list. Each entry is one list item with one button named by its label (and, when a time
// is known, "at m:ss" with the whole seconds). The current entry's button is disabled and has
// aria-current="true". Each list item has data-state="current" | "past" | "redo"; the name of a
// redo entry's button carries "(undone)".
// Undo and Redo keep their names ("Undo <label>") and put their shortcuts in their titles.
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import type { HistoryEntry } from "@verbal/sequence";
import { afterEach, describe, expect, it, vi } from "vitest";
import { UndoHistory } from "./UndoHistory";

afterEach(cleanup);

const HISTORY: HistoryEntry[] = [
  { seq: 9, label: "Removed 3 Cleanup Words", atSeconds: 12.4, state: "redo" },
  { seq: 7, label: "Moved “alpha beta” Earlier", atSeconds: 0.5, state: "current" },
  { seq: 6, label: "Inserted 1.0 s Silence", atSeconds: null, state: "past" },
  { seq: 3, label: "Deleted “charlie”", atSeconds: 65.9, state: "past" },
  { seq: 2, label: "Split Paragraph", atSeconds: 1, state: "past" },
];

type Props = Partial<Parameters<typeof UndoHistory>[0]>;

function renderHistory(props: Props = {}) {
  const handlers = { onUndo: vi.fn(), onRedo: vi.fn(), onJump: vi.fn() };
  render(
    <UndoHistory
      history={HISTORY}
      canUndo
      canRedo
      undoLabel='cut "alpha"'
      redoLabel='cut "bravo"'
      {...handlers}
      {...props}
    />,
  );
  return handlers;
}

function region(): HTMLElement {
  return screen.getByRole("region", { name: "Undo history" });
}

function items(): HTMLElement[] {
  return within(region()).getAllByRole("listitem");
}

describe("UndoHistory list", () => {
  it("lists one entry per history row, newest first, with its label", () => {
    renderHistory();

    expect(items()).toHaveLength(5);
    expect(items().map((item) => within(item).getByRole("button").textContent)).toEqual([
      expect.stringContaining("Removed 3 Cleanup Words"),
      expect.stringContaining("Moved “alpha beta” Earlier"),
      expect.stringContaining("Inserted 1.0 s Silence"),
      expect.stringContaining("Deleted “charlie”"),
      expect.stringContaining("Split Paragraph"),
    ]);
  });

  it("shows the time of the first word in whole seconds and omits an unknown time", () => {
    renderHistory();

    const [cleanupRow, , silenceRow, deleteRow] = items();
    expect(within(cleanupRow!).getByRole("button").textContent).toContain("0:12");
    expect(within(deleteRow!).getByRole("button").textContent).toContain("1:05");
    expect(within(silenceRow!).getByRole("button").textContent).not.toMatch(/\d:\d\d/);
    expect(within(silenceRow!).getByRole("button").textContent).not.toMatch(/null|undefined|NaN/);
  });

  it("marks the current entry, disables it and distinguishes redo entries", () => {
    renderHistory();

    const [redoRow, currentRow, pastRow] = items();
    const current = within(currentRow!).getByRole("button") as HTMLButtonElement;
    expect(current.disabled).toBe(true);
    expect(current.getAttribute("aria-current")).toBe("true");
    expect(currentRow!.getAttribute("data-state")).toBe("current");

    const redo = within(redoRow!).getByRole("button") as HTMLButtonElement;
    expect(redo.disabled).toBe(false);
    expect(redo.getAttribute("aria-current")).toBeNull();
    expect(redoRow!.getAttribute("data-state")).toBe("redo");
    expect(redo.getAttribute("aria-label") ?? redo.textContent).toMatch(/\(undone\)/);

    const past = within(pastRow!).getByRole("button") as HTMLButtonElement;
    expect(past.disabled).toBe(false);
    expect(pastRow!.getAttribute("data-state")).toBe("past");
    expect(past.getAttribute("aria-current")).toBeNull();
  });

  it("jumps to the clicked entry once, by its global seq", () => {
    const { onJump } = renderHistory();

    fireEvent.click(within(items()[3]!).getByRole("button"));

    expect(onJump).toHaveBeenCalledTimes(1);
    expect(onJump).toHaveBeenCalledWith(3);
  });

  it("jumps to a redo entry", () => {
    const { onJump } = renderHistory();

    fireEvent.click(within(items()[0]!).getByRole("button"));

    expect(onJump).toHaveBeenCalledWith(9);
  });

  it("does not jump from the current entry", () => {
    const { onJump } = renderHistory();

    fireEvent.click(within(items()[1]!).getByRole("button"));

    expect(onJump).not.toHaveBeenCalled();
  });

  it("shows an empty state with no list items when there is no edit", () => {
    renderHistory({ history: [], canUndo: false, canRedo: false, undoLabel: null, redoLabel: null });

    expect(within(region()).queryAllByRole("listitem")).toHaveLength(0);
    expect(within(region()).getByText(/no edits yet/i)).toBeTruthy();
  });

  it("uses the region name as its visible heading", () => {
    renderHistory();

    // The region keeps its exact name for tools/e2e; the heading shows the same words.
    expect(region().getAttribute("aria-label")).toBe("Undo history");
    expect(within(region()).getByRole("heading", { name: "Undo history" })).toBeTruthy();
  });

  it("names a row with a known time as its label at m:ss", () => {
    renderHistory();

    expect(
      within(items()[1]!).getByRole("button", { name: "Moved “alpha beta” Earlier at 0:00" }),
    ).toBeTruthy();
    expect(within(items()[3]!).getByRole("button", { name: "Deleted “charlie” at 1:05" })).toBeTruthy();
    expect(within(items()[4]!).getByRole("button", { name: "Split Paragraph at 0:01" })).toBeTruthy();
  });

  it("names a row without a time by its label alone", () => {
    renderHistory();

    expect(within(items()[2]!).getByRole("button", { name: "Inserted 1.0 s Silence" })).toBeTruthy();
  });

  it("names a redo row with (undone) at the end", () => {
    renderHistory();

    expect(
      within(items()[0]!).getByRole("button", { name: "Removed 3 Cleanup Words at 0:12 (undone)" }),
    ).toBeTruthy();
  });

  it("keeps the current row disabled with aria-current and does not jump from it", () => {
    const { onJump } = renderHistory();

    const current = within(items()[1]!).getByRole("button") as HTMLButtonElement;
    expect(current.disabled).toBe(true);
    expect(current.getAttribute("aria-current")).toBe("true");
    fireEvent.click(current);
    expect(onJump).not.toHaveBeenCalled();
  });

  it("shows the newest 20 rows it is given without adding a scroll trap or live region", () => {
    const many: HistoryEntry[] = Array.from({ length: 20 }, (_, index) => ({
      seq: 40 - index,
      label: `Deleted “word${index}”`,
      atSeconds: index,
      state: index === 0 ? "current" : "past",
    }));
    renderHistory({ history: many });

    expect(items()).toHaveLength(20);
    expect(region().querySelector('[aria-live], [role="status"], [role="alert"]')).toBeNull();
    expect(region().querySelector('[tabindex]:not([tabindex="-1"])')).toBeNull();
  });
});

describe("UndoHistory Undo and Redo", () => {
  it("puts Undo and Redo before the list, with the names and shortcuts they had", () => {
    renderHistory();

    const buttons = within(region()).getAllByRole("button");
    const undo = within(region()).getByRole("button", { name: 'Undo cut "alpha"' });
    const redo = within(region()).getByRole("button", { name: 'Redo cut "bravo"' });
    expect(buttons.indexOf(undo)).toBe(0);
    expect(buttons.indexOf(redo)).toBe(1);
    expect(undo.getAttribute("title")).toMatch(/Undo cut "alpha".*Ctrl\+Z/);
    expect(redo.getAttribute("title")).toMatch(/Redo cut "bravo".*Ctrl\+Shift\+Z/);
    expect(undo.getAttribute("title")).not.toMatch(/Shift/);
  });

  it("names plain Undo and Redo and disables them without history", () => {
    renderHistory({ canUndo: false, canRedo: false, undoLabel: null, redoLabel: null });

    const undo = within(region()).getByRole("button", { name: "Undo" }) as HTMLButtonElement;
    const redo = within(region()).getByRole("button", { name: "Redo" }) as HTMLButtonElement;
    expect(undo.disabled).toBe(true);
    expect(redo.disabled).toBe(true);
    expect(undo.getAttribute("title")).toMatch(/Ctrl\+Z/);
    expect(redo.getAttribute("title")).toMatch(/Ctrl\+Shift\+Z/);
  });

  it("moves one step with Undo and one with Redo, never a jump", () => {
    const { onUndo, onRedo, onJump } = renderHistory();

    fireEvent.click(within(region()).getByRole("button", { name: 'Undo cut "alpha"' }));
    fireEvent.click(within(region()).getByRole("button", { name: 'Redo cut "bravo"' }));

    expect(onUndo).toHaveBeenCalledTimes(1);
    expect(onRedo).toHaveBeenCalledTimes(1);
    expect(onJump).not.toHaveBeenCalled();
  });

  it("does not fire a disabled Undo or Redo", () => {
    const { onUndo, onRedo } = renderHistory({ canUndo: false, canRedo: false });

    fireEvent.click(within(region()).getByRole("button", { name: /^Undo/ }));
    fireEvent.click(within(region()).getByRole("button", { name: /^Redo/ }));

    expect(onUndo).not.toHaveBeenCalled();
    expect(onRedo).not.toHaveBeenCalled();
  });
});

describe("UndoHistory reason (Phase 2 Red)", () => {
  it("shows a reason line when reason is present and no empty line without one", () => {
    const history = [
      { seq: 9, label: 'Deleted "two"', atSeconds: 0.5, state: "current", reason: "tighten intro" },
      { seq: 8, label: 'Deleted "one"', atSeconds: 0, state: "past" },
    ] as unknown as HistoryEntry[];
    render(
      <UndoHistory
        history={history}
        canUndo
        canRedo={false}
        undoLabel='Deleted "two"'
        redoLabel={null}
        onUndo={vi.fn()}
        onRedo={vi.fn()}
        onJump={vi.fn()}
      />,
    );

    const reasonLines = region().querySelectorAll(".history__reason");
    expect(reasonLines).toHaveLength(1);
    expect(reasonLines[0]?.textContent).toBe("tighten intro");

    // No empty reason line for the entry without a reason.
    const listItems = within(region()).getAllByRole("listitem");
    expect(listItems).toHaveLength(2);
    expect(listItems[1]?.querySelector(".history__reason")).toBeNull();
  });
});
