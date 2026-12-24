// @vitest-environment jsdom
// The freeze result belongs to the project that froze it, and to the current
// freeze attempt. A root change or a failed freeze must not leave old text.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Acceptance } from "@verbal/cleanup";
import type { ProjectDocument, TranscriptDocument } from "@verbal/core/browser";
import { EditWorkspace } from "./EditWorkspace";
import { JobProvider } from "../hooks/use-job";
import type { SequenceController } from "../hooks/use-sequence";
import { freezeMaster } from "../lib/api-client";

vi.mock("../lib/api-client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/api-client")>()),
  freezeMaster: vi.fn(),
}));
const freezeMock = vi.mocked(freezeMaster);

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

const ONE = "/projects/one";
const TWO = "/projects/two";

const editing: SequenceController = {
  document: null,
  loading: false,
  projection: [],
  editSummary: null,
  sequenceId: null,
  revision: null,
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
  transcriptVersion: null,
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

const transcript: TranscriptDocument = {
  schemaVersion: 1,
  words: [
    { id: "w0", text: "alpha", start: 0, end: 0.4 },
    { id: "w1", text: "bravo", start: 0.5, end: 0.9 },
  ],
  segments: [{ id: "s0", wordIds: ["w0", "w1"] }],
  removedWordIds: [],
};

const project: ProjectDocument = {
  schemaVersion: 1,
  id: "p1",
  name: "Demo",
  createdAt: "2026-11-28T00:00:00.000Z",
  media: { assetPath: "take.mp4" },
};

const acceptance: Acceptance = { categories: [], ids: [], aggressiveness: 0.5 };

const MASTER = {
  masterDurationSeconds: 12.5,
  anchorWords: [1, 2, 3],
  fingerprint: "abcdef1234567890",
};
const RESULT = "Frozen master: 12.50s · 3 anchors · abcdef12";

type FreezeAnswer = Awaited<ReturnType<typeof freezeMaster>>;

function workspace(
  root: string,
  guard: (run: () => Promise<void>) => Promise<void> = async (run) => run(),
) {
  return (
    <JobProvider>
      <EditWorkspace
        active
        root={root}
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
        guard={guard}
        paneError={null}
        onDismissPaneError={() => undefined}
        onTranscribe={() => undefined}
        onGoToIngest={() => undefined}
      />
    </JobProvider>
  );
}

function advanced(): HTMLDetailsElement {
  const summary = screen.getByText("Advanced", { selector: "summary" });
  const details = summary.closest("details");
  if (details === null) throw new Error("Advanced is not a details element");
  return details;
}

function freezeButton(): HTMLElement {
  return within(advanced()).getByRole("button", { name: "Freeze Master" });
}

beforeEach(() => {
  window.localStorage.clear();
  freezeMock.mockReset();
  mockMatchMedia(false);
});

afterEach(() => {
  cleanup();
  window.matchMedia = savedMatchMedia;
});

describe("EditWorkspace freeze result", () => {
  it("clears the freeze result when the root prop changes", async () => {
    freezeMock.mockResolvedValueOnce({ master: MASTER });
    const view = render(workspace(ONE));
    advanced().open = true;

    fireEvent.click(freezeButton());
    await waitFor(() => expect(within(advanced()).getByText(RESULT)).toBeTruthy());

    view.rerender(workspace(TWO));
    expect(within(advanced()).queryByText(RESULT)).toBeNull();
  });

  it("clears the old freeze result when a later freeze fails", async () => {
    let rejectSecond!: (cause: unknown) => void;
    freezeMock
      .mockResolvedValueOnce({ master: MASTER })
      .mockImplementationOnce(
        () =>
          new Promise<FreezeAnswer>((_, reject) => {
            rejectSecond = reject;
          }),
      );
    const failures: unknown[] = [];
    const guard = async (run: () => Promise<void>) => {
      try {
        await run();
      } catch (cause) {
        failures.push(cause);
      }
    };

    render(workspace(ONE, guard));
    advanced().open = true;

    fireEvent.click(freezeButton());
    await waitFor(() => expect(within(advanced()).getByText(RESULT)).toBeTruthy());

    fireEvent.click(freezeButton());
    expect(freezeMock).toHaveBeenCalledTimes(2);
    await act(async () => {
      rejectSecond(new Error("Freeze failed"));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(failures).toHaveLength(1);
    expect(within(advanced()).queryByText(RESULT)).toBeNull();
  });

  it("does not show a freeze result of the old project after a switch", async () => {
    let resolveFreeze!: (value: FreezeAnswer) => void;
    freezeMock.mockImplementationOnce(
      () =>
        new Promise<FreezeAnswer>((resolve) => {
          resolveFreeze = resolve;
        }),
    );

    const view = render(workspace(ONE));
    advanced().open = true;
    fireEvent.click(freezeButton());
    expect(freezeMock).toHaveBeenCalledWith(ONE);

    view.rerender(workspace(TWO));
    await act(async () => {
      resolveFreeze({ master: MASTER });
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(within(advanced()).queryByText(RESULT)).toBeNull();
  });
});
