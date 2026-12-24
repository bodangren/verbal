// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import type { ProjectedWord } from "@verbal/sequence";
import { afterEach, describe, expect, it } from "vitest";
import { SelectionCard } from "./SelectionCard";

afterEach(cleanup);

function word(
  text: string,
  start: number,
  end: number,
  itemId: string | null,
  origin: ProjectedWord["origin"] = "source",
): ProjectedWord {
  return {
    key: `${text}@${itemId}`,
    wordId: text,
    text,
    start,
    end,
    itemId,
    origin,
    paragraphStart: false,
    state: itemId === null || itemId === "cut" ? "removed" : "kept",
  };
}

const projection = [
  word("later", 71.4, 72.1, "clip"),
  word("still", 73.7, 74.1, "clip"),
  word("earlier", 4, 4.4, "cut"),
  word("replacement", 0.1, 0.25, "voice", "generated"),
];

function card() {
  return screen.getByRole("region", { name: "Selection" });
}

describe("SelectionCard", () => {
  it("hides an empty projection and falls back to a valid caret for stale indices", () => {
    const stale = { fromIndex: 2, toIndex: 5 };
    const view = render(<SelectionCard projection={[]} selection={stale} caretIndex={7} />);
    expect(screen.queryByRole("region", { name: "Selection" })).toBeNull();
    view.rerender(<SelectionCard projection={projection} selection={stale} caretIndex={3} />);
    expect(card().textContent).toContain("replacement");
    expect(card().textContent).toContain("Clip time");
    expect(card().textContent).toContain("00:00:00.10");
    view.rerender(<SelectionCard projection={projection} selection={null} caretIndex={7} />);
    expect(card().textContent).toContain("later");
    expect(card().textContent).toContain("Source time");
    expect(card().textContent).toContain("00:01:11.40");
  });

  it("gives the range precedence and counts the pause between words in one clip", () => {
    render(
      <SelectionCard
        projection={projection}
        selection={{ fromIndex: 0, toIndex: 1 }}
        caretIndex={3}
      />,
    );
    expect(card().textContent).toContain("2 words");
    expect(card().textContent).toContain("00:01:11.40");
    expect(card().textContent).toContain("00:01:14.10");
    expect(card().textContent).toContain("00:00:02.70");
    expect(card().textContent).not.toContain("replacement");
  });

  it("adds recorded, struck and generated spans without subtracting unrelated timestamps", () => {
    render(
      <SelectionCard
        projection={projection}
        selection={{ fromIndex: 0, toIndex: 3 }}
        caretIndex={0}
      />,
    );
    const cardText = card().textContent ?? "";
    expect(cardText).toContain("4 words");
    // Exactly two endpoint rows: Start with first group's origin, End with last group's origin
    const startRows = cardText.match(/Start/g) ?? [];
    const endRows = cardText.match(/End/g) ?? [];
    expect(startRows).toHaveLength(1);
    expect(endRows).toHaveLength(1);
    // First group is clip (source), last group is voice (generated)
    expect(cardText).toMatch(/Start · Source time/);
    expect(cardText).toMatch(/End · Clip time/);
    // First start 00:01:11.40, last end 00:00:00.25
    expect(cardText).toContain("00:01:11.40");
    expect(cardText).toContain("00:00:00.25");
    // No middle group times (cut group: 00:00:04.00 / 00:00:04.40)
    expect(cardText).not.toContain("00:00:04.00");
    expect(cardText).not.toContain("00:00:04.40");
    // Duration sum: (74.1-71.4) + (4.4-4) + (0.25-0.1) = 3.25s
    expect(cardText).toContain("00:00:03.25");
  });

  it("separates unassigned words and rounds the total only once", () => {
    render(
      <SelectionCard
        projection={[word("one", 2, 2.004, null), word("two", 7, 7.004, null)]}
        selection={{ fromIndex: 0, toIndex: 1 }}
        caretIndex={0}
      />,
    );
    expect(card().textContent?.match(/Source time/g)).toHaveLength(2);
    expect(card().textContent).toContain("00:00:00.01");
  });

  it("shows only the first start and last end for a multi-group range with Start and End labels", () => {
    // Projection with three groups: clip (source), removed (source), clip (source)
    // This simulates a selection crossing a cut: clip word, removed word, clip word
    const multiGroupProjection = [
      word("clip1", 0, 1, "clip1"),      // group 0: itemId="clip1", origin="source"
      word("removed", 5, 6, "cut"),       // group 1: itemId="cut", origin="source" (removed)
      word("clip2", 10, 11, "clip2"),     // group 2: itemId="clip2", origin="source"
    ];
    render(
      <SelectionCard
        projection={multiGroupProjection}
        selection={{ fromIndex: 0, toIndex: 2 }}
        caretIndex={0}
      />,
    );
    const cardText = card().textContent ?? "";
    // Should show exactly 3 words
    expect(cardText).toContain("3 words");
    // Should have exactly two endpoint rows labeled "Start" and "End"
    const startRows = cardText.match(/Start/g) ?? [];
    const endRows = cardText.match(/End/g) ?? [];
    expect(startRows).toHaveLength(1);
    expect(endRows).toHaveLength(1);
    // First start should be 00:00:00.00 (clip1 start)
    expect(cardText).toContain("00:00:00.00");
    // Last end should be 00:00:11.00 (clip2 end)
    expect(cardText).toContain("00:00:11.00");
    // Should NOT contain the middle group's times (00:00:05.00 or 00:00:06.00)
    expect(cardText).not.toContain("00:00:05.00");
    expect(cardText).not.toContain("00:00:06.00");
    // Duration should be sum of spans: (1-0) + (6-5) + (11-10) = 3 seconds = 00:00:03.00
    expect(cardText).toContain("00:00:03.00");
    // Start row should carry the origin label of the first group (Source time)
    // End row should carry the origin label of the last group (Source time)
    expect(cardText).toMatch(/Start.*Source time/);
    expect(cardText).toMatch(/End.*Source time/);
  });
});
