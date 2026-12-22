// @vitest-environment jsdom
// Generated words carry an accessible marker: screen-reader text and a
// visible style hook, so the creator can tell punch-in speech apart.
import { cleanup, render, screen } from "@testing-library/react";
import type { TranscriptDocument } from "@verbal/core/browser";
import { afterEach, describe, expect, it } from "vitest";
import { TranscriptEditor } from "./TranscriptEditor";
import { searchMatchLabel } from "./EditWorkspace";

const transcript: TranscriptDocument = {
  schemaVersion: 1,
  words: [
    { id: "w0", text: "alpha", start: 0, end: 0.4 },
    { id: "gw1", text: "fixed", start: 0.1, end: 0.5, origin: "generated" },
  ],
  segments: [{ id: "s0", wordIds: ["w0", "gw1"] }],
  removedWordIds: [],
};

afterEach(cleanup);

describe("generated marker", () => {
  it("marks a generated word for screen readers and sighted creators", () => {
    render(<TranscriptEditor transcript={transcript} />);

    const word = screen.getByText("fixed").closest("[data-generated]");
    expect(word?.getAttribute("data-generated")).toBe("true");
    expect(screen.getByText("fixed").getAttribute("aria-label")).toContain("(generated)");
    expect(screen.getByText("fixed").textContent).toBe("fixed");
  });

  it("leaves a source word unmarked", () => {
    render(<TranscriptEditor transcript={transcript} />);

    expect(screen.getByText("alpha").closest("[data-generated]")).toBeNull();
    expect(screen.getByText("alpha").textContent).not.toContain("(generated)");
    expect(screen.getByText("alpha").getAttribute("aria-label")).toBeNull();
  });
});

describe("searchMatchLabel", () => {
  it("names a generated match with the generated label", () => {
    expect(searchMatchLabel(transcript, { fromIndex: 1, toIndex: 1 }, 0, 2)).toBe(
      "Match 1 of 2 (generated)",
    );
  });

  it("names a source match without the label", () => {
    expect(searchMatchLabel(transcript, { fromIndex: 0, toIndex: 0 }, 0, 2)).toBe("Match 1 of 2");
  });
});
