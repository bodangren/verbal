// @vitest-environment jsdom
// Phase 1 review F2, moved to Phase 3: one ArrowRight inside the whole EditWorkspace, with a
// 5,000-word transcript and the Selection and Edit summary cards mounted, re-renders at most two
// `Word` items. The caret index now lives in EditWorkspace (for the Selection card), so a stray
// unstable prop or a new inspector section (the history list) must not re-render every word.
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Acceptance } from "@verbal/cleanup";
import { createTranscript, type ProjectDocument } from "@verbal/core/browser";
import type { ProjectedWord } from "@verbal/sequence";
import { EditWorkspace } from "./EditWorkspace";
import { JobProvider } from "../hooks/use-job";
import type { SequenceController } from "../hooks/use-sequence";

const rendered = vi.hoisted(() => ({ words: [] as number[] }));

// Count every `Word` render through the editor's own `onWordRender` hook. The wrapper keeps the
// counter stable so the only re-renders it sees are the ones EditWorkspace causes.
vi.mock("./TranscriptEditor", async (importOriginal) => {
  const original = await importOriginal<typeof import("./TranscriptEditor")>();
  const onWordRender = (index: number) => {
    rendered.words.push(index);
  };
  return {
    ...original,
    TranscriptEditor: (props: Parameters<typeof original.TranscriptEditor>[0]) => (
      <original.TranscriptEditor {...props} onWordRender={onWordRender} />
    ),
  };
});

afterEach(() => {
  cleanup();
  rendered.words.length = 0;
});

const COUNT = 5000;

const transcript = createTranscript(
  Array.from({ length: COUNT }, (_, index) => ({
    text: `word${index}`,
    start: index * 0.25,
    end: index * 0.25 + 0.2,
  })),
);

const projection: ProjectedWord[] = transcript.words.map((word, index) => ({
  key: `${word.id}@clip`,
  wordId: word.id,
  text: word.text,
  start: word.start,
  end: word.end,
  state: "kept",
  itemId: "clip",
  paragraphStart: index === 0,
  origin: "source",
}));

const project: ProjectDocument = {
  schemaVersion: 1,
  id: "p1",
  name: "Demo",
  createdAt: "2026-11-28T00:00:00.000Z",
  media: { assetPath: "take.mp4" },
};

const acceptance: Acceptance = { categories: [], ids: [], aggressiveness: 0.5 };

const editing: SequenceController = {
  document: null,
  loading: false,
  projection,
  editSummary: { cuts: 0, removedSeconds: 0, keptSeconds: 1250 },
  sequenceId: "seq-1",
  revision: 4,
  dirty: false,
  saveState: "saved",
  saveMessage: null,
  canUndo: true,
  canRedo: false,
  undoLabel: 'cut "word1"',
  redoLabel: null,
  history: [
    { seq: 9, label: "Deleted “word1”", atSeconds: 0.25, state: "current" },
    { seq: 5, label: "Deleted “word0”", atSeconds: 0, state: "past" },
  ],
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
};

function workspace() {
  return (
    <JobProvider>
      <EditWorkspace
        active
        root="/projects/demo"
        project={project}
        transcript={transcript}
        selection={null}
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

describe("EditWorkspace caret performance (F2)", () => {
  it("draws every word once on mount, then re-renders at most two words for one ArrowRight", () => {
    window.matchMedia = ((query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      addListener: () => undefined,
      removeListener: () => undefined,
      dispatchEvent: () => false,
    })) as unknown as typeof window.matchMedia;
    render(workspace());
    expect(document.querySelectorAll("[data-word-id]")).toHaveLength(COUNT);
    expect(rendered.words.length).toBeGreaterThanOrEqual(COUNT);
    const listbox = screen.getByRole("listbox", { name: "Transcript" });
    rendered.words.length = 0;

    fireEvent.keyDown(listbox, { key: "ArrowRight" });

    expect(listbox.getAttribute("aria-activedescendant")).toBe("transcript-word-w1");
    expect(rendered.words.length).toBeLessThanOrEqual(2);
    expect(rendered.words.every((index) => index === 0 || index === 1)).toBe(true);
  });

  it("keeps the budget for a second and a third ArrowRight", () => {
    render(workspace());
    const listbox = screen.getByRole("listbox", { name: "Transcript" });

    for (let step = 0; step < 3; step += 1) {
      rendered.words.length = 0;
      fireEvent.keyDown(listbox, { key: "ArrowRight" });
      expect(rendered.words.length).toBeLessThanOrEqual(2);
    }
    expect(listbox.getAttribute("aria-activedescendant")).toBe("transcript-word-w3");
  });
});
