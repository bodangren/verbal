// @vitest-environment jsdom
// Adversarial tests for the Phase 1 inspector cards (spec FR2: "The two cards
// precede Review. They add no tab stops or live regions." and FR1: "Reset the
// listbox and the displayed index to zero when the root or sequence changes.").
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Acceptance } from "@verbal/cleanup";
import type { ProjectDocument, TranscriptDocument } from "@verbal/core/browser";
import type { ProjectedWord } from "@verbal/sequence";
import { EditSummary } from "./EditSummary";
import { EditWorkspace } from "./EditWorkspace";
import { JobProvider } from "../hooks/use-job";
import type { SequenceController } from "../hooks/use-sequence";

function mockMatchMedia(matches: boolean) {
  window.matchMedia = ((query: string) => ({
    matches,
    media: query,
    onchange: null,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    addListener: () => undefined,
    removeListener: () => undefined,
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia;
}

const savedMatchMedia = window.matchMedia;

beforeEach(() => {
  window.localStorage.clear();
  mockMatchMedia(false);
});

afterEach(() => {
  cleanup();
  window.matchMedia = savedMatchMedia;
});

const transcript: TranscriptDocument = {
  schemaVersion: 1,
  words: [
    { id: "w0", text: "alpha", start: 0, end: 0.4 },
    { id: "w1", text: "bravo", start: 0.5, end: 0.9 },
  ],
  segments: [{ id: "s0", wordIds: ["w0", "w1"] }],
  removedWordIds: [],
};

const projection: ProjectedWord[] = transcript.words.map(({ id, ...word }) => ({
  ...word,
  wordId: id,
  key: `${id}@clip`,
  itemId: "clip",
  state: "kept" as const,
  origin: "source" as const,
  paragraphStart: id === "w0",
}));

const project: ProjectDocument = {
  schemaVersion: 1,
  id: "p1",
  name: "Demo",
  createdAt: "2026-11-28T00:00:00.000Z",
  media: { assetPath: "take.mp4" },
};

const acceptance: Acceptance = { categories: [], ids: [], aggressiveness: 0.5 };

function controller(overrides: Partial<SequenceController> = {}): SequenceController {
  return {
    document: null,
    loading: false,
    projection,
    editSummary: { cuts: 0, removedSeconds: 0, keptSeconds: 60 },
    sequenceId: "s1",
    revision: 1,
    dirty: false,
    saveState: "saved",
    saveMessage: null,
    canUndo: false,
    canRedo: false,
    undoLabel: null,
    redoLabel: null,
    history: [],
    jumpTo: () => undefined,
    sourceWarning: null,
    keysAt: () => [],
    indexRangeOf: () => null,
    selectionTargets: () => null,
    transcriptVersion: 1,
    removeKeys: () => undefined,
    restoreKeys: () => undefined,
    moveKeys: () => undefined,
    insertSilenceAt: () => undefined,
    splitAt: () => undefined,
    removeRange: () => undefined,
    removeRanges: () => undefined,
    applyPrepared: () => undefined,
    restore: () => undefined,
    insertSilence: () => undefined,
    splitSegment: () => undefined,
    moveRange: () => undefined,
    undo: () => undefined,
    redo: () => undefined,
    dismissSaveMessage: () => undefined,
    reload: () => Promise.resolve(),
    cleanupInput: null,
    reloadForCleanup: () => Promise.resolve("superseded"),
    ...overrides,
  };
}

function workspace(
  editing: SequenceController,
  options: { root?: string; selection?: { fromIndex: number; toIndex: number } | null; withTranscript?: boolean } = {},
) {
  const { root = "/projects/demo", selection = null, withTranscript = true } = options;
  return (
    <JobProvider>
      <EditWorkspace
        active
        root={root}
        project={project}
        transcript={withTranscript ? transcript : null}
        selection={selection}
        setSelection={() => undefined}
        editing={editing}
        proposals={[]}
        acceptance={acceptance}
        setProposals={() => undefined}
        setAcceptance={() => undefined}
        setMessage={() => undefined}
        guard={async (run) => run()}
        paneError={null}
        onDismissPaneError={() => undefined}
        onTranscribe={() => undefined}
        onGoToIngest={() => undefined}
      />
    </JobProvider>
  );
}

describe("EditWorkspace inspector cards", () => {
  it("puts the two cards before the Review section", () => {
    const { container } = render(workspace(controller()));
    const inspector = container.querySelector(".inspector");
    expect(inspector).not.toBeNull();
    const children = Array.from(inspector?.children ?? []);
    expect(children[0]?.className).toContain("selection-card");
    expect(children[1]?.className).toContain("edit-summary");
    expect(children[2]?.getAttribute("aria-label")).toBe("Review cards");
  });

  it("adds no tab stop and no live region to the two cards", () => {
    render(workspace(controller()));
    for (const name of ["Selection", "Edit summary"]) {
      const card = screen.getByRole("region", { name });
      expect(card.querySelectorAll("button, input, select, textarea, a[href], [tabindex]")).toHaveLength(0);
      expect(card.querySelectorAll("[aria-live]")).toHaveLength(0);
    }
  });

  it("hides both cards without a transcript", () => {
    render(workspace(controller(), { withTranscript: false }));
    expect(screen.queryByRole("region", { name: "Selection" })).toBeNull();
    expect(screen.queryByRole("region", { name: "Edit summary" })).toBeNull();
  });

  it("resets the caret and the displayed index when the sequence changes", () => {
    const view = render(workspace(controller({ sequenceId: "s1" })));
    const listbox = () => screen.getByRole("listbox", { name: "Transcript" });
    const card = () => screen.getByRole("region", { name: "Selection" }).textContent ?? "";

    fireEvent.keyDown(listbox(), { key: "End" });
    expect(card()).toContain("bravo");

    // The same root, a new sequence: the listbox and the card start over.
    view.rerender(workspace(controller({ sequenceId: "s2" })));
    expect(listbox().getAttribute("aria-activedescendant")).toBe("transcript-word-w0");
    expect(card()).toContain("alpha");
    expect(card()).not.toContain("bravo");
  });

  it("resets the caret and the displayed index when the root changes", () => {
    const view = render(workspace(controller({ sequenceId: "s1" }), { root: "/projects/one" }));
    const listbox = () => screen.getByRole("listbox", { name: "Transcript" });
    const card = () => screen.getByRole("region", { name: "Selection" }).textContent ?? "";

    fireEvent.keyDown(listbox(), { key: "End" });
    expect(card()).toContain("bravo");

    // Another project, the same sequence id: the listbox and the card start over.
    view.rerender(workspace(controller({ sequenceId: "s1" }), { root: "/projects/two" }));
    expect(listbox().getAttribute("aria-activedescendant")).toBe("transcript-word-w0");
    expect(card()).toContain("alpha");
    expect(card()).not.toContain("bravo");
  });

  it("keeps the editor mounted across revisions of the same sequence", () => {
    const view = render(workspace(controller({ sequenceId: "s1", revision: 1 })));
    const listbox = () => screen.getByRole("listbox", { name: "Transcript" });
    const before = listbox();

    fireEvent.keyDown(before, { key: "End" });
    expect(screen.getByRole("region", { name: "Selection" }).textContent).toContain("bravo");

    // A new revision of the same sequence: the editor stays mounted and the
    // caret keeps its place.
    view.rerender(workspace(controller({ sequenceId: "s1", revision: 2 })));
    expect(listbox()).toBe(before);
    expect(listbox().getAttribute("aria-activedescendant")).toBe("transcript-word-w1");
    expect(screen.getByRole("region", { name: "Selection" }).textContent).toContain("bravo");
  });

  it("ignores a selection index that leaves the projection", () => {
    render(workspace(controller(), { selection: { fromIndex: 5, toIndex: 9 } }));
    const card = screen.getByRole("region", { name: "Selection" });
    expect(card.textContent).toContain("alpha");
    expect(card.querySelectorAll(".summary-row")).toHaveLength(1);
  });
});

describe("EditSummary labels", () => {
  it("names the cut count in singular and plural", () => {
    const { rerender } = render(
      <EditSummary summary={{ cuts: 0, removedSeconds: 0, keptSeconds: 60 }} />,
    );
    expect(screen.getByRole("region", { name: "Edit summary" }).textContent).toContain("0 Cuts");

    rerender(<EditSummary summary={{ cuts: 1, removedSeconds: 2, keptSeconds: 58 }} />);
    expect(screen.getByRole("region", { name: "Edit summary" }).textContent).toContain("1 Cut");

    rerender(<EditSummary summary={{ cuts: 2, removedSeconds: 4, keptSeconds: 56 }} />);
    const text = screen.getByRole("region", { name: "Edit summary" }).textContent ?? "";
    expect(text).toContain("2 Cuts");
    expect(text).not.toContain("1 Cut");
  });

  it("shows the removed and the kept time", () => {
    render(<EditSummary summary={{ cuts: 1, removedSeconds: 2.5, keptSeconds: 57.5 }} />);
    const card = screen.getByRole("region", { name: "Edit summary" });
    const rows = Array.from(card.querySelectorAll(".summary-row")).map((row) => ({
      label: row.querySelector("dt")?.textContent ?? "",
      value: row.querySelector("dd")?.textContent ?? "",
    }));
    expect(rows).toEqual([
      { label: "Removed · Source time", value: "00:00:02.50" },
      { label: "Kept · Edit time", value: "00:00:57.50" },
    ]);
  });

  it("shows nothing without a summary", () => {
    const { container } = render(<EditSummary summary={null} />);
    expect(container.querySelector(".edit-summary")).toBeNull();
  });
});
