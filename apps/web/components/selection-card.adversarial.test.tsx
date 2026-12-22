// @vitest-environment jsdom
// Adversarial tests for the Phase 1 selection card (spec FR1 and its F1
// notes). The card must show the first start and the last end of the
// selection, label both endpoints of a multi-group range even when they share
// a clock, sum the spans per item, separate every null item id, and fall back
// from a range to the caret to the first word.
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
  state: ProjectedWord["state"] = itemId === null ? "removed" : "kept",
): ProjectedWord {
  return {
    key: `${text}@${itemId ?? "removed"}`,
    wordId: text,
    text,
    start,
    end,
    itemId,
    origin,
    paragraphStart: false,
    state,
  };
}

/** The label and the value of every row of the card, in display order. */
function rows(): { label: string; value: string }[] {
  const card = screen.getByRole("region", { name: "Selection" });
  return Array.from(card.querySelectorAll(".summary-row")).map((row) => ({
    label: row.querySelector("dt")?.textContent ?? "",
    value: row.querySelector("dd")?.textContent ?? "",
  }));
}

describe("SelectionCard endpoints", () => {
  it("labels both endpoints of a multi-group range that share a clock", () => {
    render(
      <SelectionCard
        projection={[
          word("first", 0, 0.001, "clip1"),
          word("second", 0.004, 0.0045, "voice", "generated"),
        ]}
        selection={{ fromIndex: 0, toIndex: 1 }}
        caretIndex={0}
      />,
    );
    // Both endpoints round to the same clock, so only the labels can tell
    // the start from the end.
    expect(rows()).toEqual([
      { label: "Start · Source time", value: "00:00:00.00" },
      { label: "End · Clip time", value: "00:00:00.00" },
      { label: "Duration", value: "00:00:00.00" },
    ]);
    expect(screen.getByRole("region", { name: "Selection" }).textContent).toContain("2 words");
  });

  it("shows the first start and the last end of a range over moved, struck and generated words", () => {
    render(
      <SelectionCard
        projection={[
          word("moved", 10, 10.4, "clip2"),
          word("struck", 4, 4.4, "cut", "source", "removed"),
          word("clip", 0.1, 0.25, "voice", "generated"),
          word("later", 20, 20.4, "clip3"),
        ]}
        selection={{ fromIndex: 0, toIndex: 3 }}
        caretIndex={0}
      />,
    );
    expect(rows()).toEqual([
      { label: "Start · Source time", value: "00:00:10.00" },
      { label: "End · Source time", value: "00:00:20.40" },
      // 0.4 + 0.4 + 0.15 + 0.4
      { label: "Duration", value: "00:00:01.35" },
    ]);
  });

  it("gives every null item id its own group", () => {
    render(
      <SelectionCard
        projection={[
          word("one", 2, 2.4, null),
          word("two", 7, 7.4, null),
          word("three", 9, 9.4, null),
        ]}
        selection={{ fromIndex: 0, toIndex: 2 }}
        caretIndex={0}
      />,
    );
    // Three groups, so the duration is the sum of the three spans and not the
    // span from the first start to the last end.
    expect(rows()).toEqual([
      { label: "Start · Source time", value: "00:00:02.00" },
      { label: "End · Source time", value: "00:00:09.40" },
      { label: "Duration", value: "00:00:01.20" },
    ]);
  });

  it("runs from the earliest start to the latest end inside one item", () => {
    render(
      <SelectionCard
        projection={[word("late", 10, 10.4, "clip"), word("early", 1, 1.4, "clip")]}
        selection={{ fromIndex: 0, toIndex: 1 }}
        caretIndex={0}
      />,
    );
    const values = rows().map((row) => row.value);
    expect(values).toContain("00:00:01.00");
    expect(values).toContain("00:00:10.40");
    // 10.4 - 1 = 9.4
    expect(values).toContain("00:00:09.40");
    expect(rows()).toEqual([
      { label: "Start · Source time", value: "00:00:01.00" },
      { label: "End · Source time", value: "00:00:10.40" },
      { label: "Duration", value: "00:00:09.40" },
    ]);
    const card = screen.getByRole("region", { name: "Selection" });
    expect(card.querySelector(".selection-card__word")).toBeNull();
    expect(card.textContent).not.toContain("late");
    expect(card.textContent).not.toContain("early");
  });

  it("counts the struck words of the selection", () => {
    render(
      <SelectionCard
        projection={[
          word("kept", 1, 1.4, "clip"),
          word("struck", 2, 2.4, "cut", "source", "removed"),
        ]}
        selection={{ fromIndex: 0, toIndex: 1 }}
        caretIndex={0}
      />,
    );
    expect(screen.getByRole("region", { name: "Selection" }).textContent).toContain("2 words");
  });

  it("sums the spans of two items instead of the span between them", () => {
    render(
      <SelectionCard
        projection={[
          word("first", 0, 1, "clipA"),
          word("second", 10, 11, "clipB"),
        ]}
        selection={{ fromIndex: 0, toIndex: 1 }}
        caretIndex={0}
      />,
    );
    expect(rows()).toEqual([
      { label: "Start · Source time", value: "00:00:00.00" },
      { label: "End · Source time", value: "00:00:11.00" },
      // One second in each item, not the eleven seconds between them.
      { label: "Duration", value: "00:00:02.00" },
    ]);
  });

  it("shows one word and its own length for a range of one word", () => {
    render(
      <SelectionCard
        projection={[word("only", 1, 1.25, "clip")]}
        selection={{ fromIndex: 0, toIndex: 0 }}
        caretIndex={0}
      />,
    );
    const card = screen.getByRole("region", { name: "Selection" });
    expect(card.textContent).toContain("1 word");
    expect(card.querySelector(".selection-card__word")?.textContent).toBe("only");
    expect(rows()).toEqual([
      { label: "Start · Source time", value: "00:00:01.00" },
      { label: "End · Source time", value: "00:00:01.25" },
      { label: "Duration", value: "00:00:00.25" },
    ]);
  });

  it("names the clip clock on both endpoints of a generated one-word range", () => {
    render(
      <SelectionCard
        projection={[word("voiced", 0.5, 0.8, "voice", "generated", "kept")]}
        selection={{ fromIndex: 0, toIndex: 0 }}
        caretIndex={0}
      />,
    );
    const card = screen.getByRole("region", { name: "Selection" });
    expect(card.textContent).toContain("1 word");
    expect(card.querySelector(".selection-card__word")?.textContent).toBe("voiced");
    expect(rows()).toEqual([
      { label: "Start · Clip time", value: "00:00:00.50" },
      { label: "End · Clip time", value: "00:00:00.80" },
      { label: "Duration", value: "00:00:00.30" },
    ]);
  });

  it("shows no word text for a range of two words", () => {
    render(
      <SelectionCard
        projection={[word("amber", 0, 0.4, "clip"), word("birch", 0.5, 0.9, "clip")]}
        selection={{ fromIndex: 0, toIndex: 1 }}
        caretIndex={0}
      />,
    );
    const card = screen.getByRole("region", { name: "Selection" });
    expect(card.textContent).toContain("2 words");
    expect(card.querySelector(".selection-card__word")).toBeNull();
    expect(card.textContent).not.toContain("amber");
    expect(card.textContent).not.toContain("birch");
  });
});

describe("SelectionCard fallback order", () => {
  it("falls back to the caret for an inverted range", () => {
    render(
      <SelectionCard
        projection={[word("alpha", 0, 0.4, "clip"), word("bravo", 1, 1.4, "clip")]}
        selection={{ fromIndex: 1, toIndex: 0 }}
        caretIndex={1}
      />,
    );
    const card = screen.getByRole("region", { name: "Selection" });
    expect(card.textContent).toContain("bravo");
    expect(rows()).toEqual([{ label: "Source time", value: "00:00:01.00" }]);
  });

  it("falls back to the caret for a range that leaves the projection", () => {
    render(
      <SelectionCard
        projection={[word("alpha", 0, 0.4, "clip"), word("bravo", 1, 1.4, "clip")]}
        selection={{ fromIndex: 4, toIndex: 9 }}
        caretIndex={0}
      />,
    );
    const card = screen.getByRole("region", { name: "Selection" });
    expect(card.textContent).toContain("alpha");
    expect(rows()).toEqual([{ label: "Source time", value: "00:00:00.00" }]);
  });

  it("falls back to the first word for a caret that leaves the projection", () => {
    render(
      <SelectionCard
        projection={[word("alpha", 0, 0.4, "clip"), word("bravo", 1, 1.4, "clip")]}
        selection={null}
        caretIndex={42}
      />,
    );
    const card = screen.getByRole("region", { name: "Selection" });
    expect(card.textContent).toContain("alpha");
    expect(rows()).toEqual([{ label: "Source time", value: "00:00:00.00" }]);
  });

  it("gives the range precedence over the caret", () => {
    render(
      <SelectionCard
        projection={[word("alpha", 0, 0.4, "clip"), word("bravo", 1, 1.4, "clip")]}
        selection={{ fromIndex: 0, toIndex: 1 }}
        caretIndex={1}
      />,
    );
    const card = screen.getByRole("region", { name: "Selection" });
    expect(card.textContent).toContain("2 words");
    expect(rows()).toHaveLength(3);
  });

  it("shows the caret word and its clock for a caret on a struck word", () => {
    render(
      <SelectionCard
        projection={[
          word("alpha", 0, 0.4, "clip"),
          word("struck", 2, 2.4, "cut", "source", "removed"),
        ]}
        selection={null}
        caretIndex={1}
      />,
    );
    const card = screen.getByRole("region", { name: "Selection" });
    expect(card.textContent).toContain("struck");
    expect(rows()).toEqual([{ label: "Source time", value: "00:00:02.00" }]);
  });

  it("names the clip time of a generated word", () => {
    render(
      <SelectionCard
        projection={[word("spoken", 0, 0.4, "clip", "generated", "kept")]}
        selection={null}
        caretIndex={0}
      />,
    );
    expect(rows()).toEqual([{ label: "Clip time", value: "00:00:00.00" }]);
  });

  it("hides the card for an empty projection", () => {
    render(
      <SelectionCard
        projection={[]}
        selection={{ fromIndex: 0, toIndex: 1 }}
        caretIndex={0}
      />,
    );
    expect(screen.queryByRole("region", { name: "Selection" })).toBeNull();
  });
});
