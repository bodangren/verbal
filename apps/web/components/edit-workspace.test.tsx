// @vitest-environment jsdom
// The Edit player folds by default on a short or narrow viewport, and the
// structural edit toolbar sticks to the bottom of the stage.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { cleanup, fireEvent, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Acceptance } from "@verbal/cleanup";
import type { ProjectDocument, TranscriptDocument } from "@verbal/core/browser";
import { armPlaybackStop, EditWorkspace, useToolbarHeightVariable } from "./EditWorkspace";
import { JobProvider } from "../hooks/use-job";
import type { SequenceController } from "../hooks/use-sequence";
import { freezeMaster } from "../lib/api-client";

vi.mock("../lib/api-client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/api-client")>()),
  freezeMaster: vi.fn(),
}));
const freezeMock = vi.mocked(freezeMaster);

const css = readFileSync(join(__dirname, "..", "styles", "globals.css"), "utf8");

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
});

afterEach(() => {
  cleanup();
  window.matchMedia = savedMatchMedia;
});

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

function renderWorkspace() {
  return render(
    <JobProvider>
      <EditWorkspace
        active
        root="/projects/demo"
        project={project}
        transcript={null}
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
    </JobProvider>,
  );
}

describe("attempt playback stop", () => {
  it("stops on a timer and clears it on pause, seek and a new play", () => {
    vi.useFakeTimers();
    const listeners: Record<string, () => void> = {};
    const video = {
      pause: vi.fn(),
      addEventListener: vi.fn((name: string, listener: () => void) => {
        listeners[name] = listener;
      }),
      removeEventListener: vi.fn(),
    } as unknown as HTMLVideoElement;
    const stopAt = { current: 5 };
    const timer = { current: null as ReturnType<typeof setTimeout> | null };

    const refs = { stopAt, timer };
    armPlaybackStop(video, 2, refs);
    expect(timer.current).not.toBeNull();
    vi.advanceTimersByTime(1999);
    expect(video.pause).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(video.pause).toHaveBeenCalledTimes(1);
    expect(stopAt.current).toBeNull();
    expect(timer.current).toBeNull();

    armPlaybackStop(video, 3, refs);
    expect(timer.current).not.toBeNull();
    listeners["seeking"]?.();
    expect(timer.current).toBeNull();
    expect(video.pause).toHaveBeenCalledTimes(1);

    armPlaybackStop(video, 1, refs);
    listeners["pause"]?.();
    expect(timer.current).toBeNull();
    vi.useRealTimers();
  });
});

describe("attempt playback timer order", () => {
  it("keeps the timeupdate stop after the endpoint is set", () => {
    vi.useFakeTimers();
    const listeners: Record<string, () => void> = {};
    const video = {
      currentTime: 0,
      ontimeupdate: null as null | (() => void),
      pause: vi.fn(),
      addEventListener: vi.fn((name: string, listener: () => void) => {
        listeners[name] = listener;
      }),
      removeEventListener: vi.fn(),
    } as unknown as HTMLVideoElement;
    const refs = { stopAt: { current: null as number | null }, timer: { current: null as ReturnType<typeof setTimeout> | null } };

    armPlaybackStop(video, 5, refs);
    video.ontimeupdate = () => {
      if (refs.stopAt.current !== null && video.currentTime >= refs.stopAt.current) {
        video.pause();
      }
    };
    refs.stopAt.current = 5;
    video.currentTime = 5;
    video.ontimeupdate?.call(video, new Event("timeupdate"));
    listeners["pause"]?.();

    expect(video.pause).toHaveBeenCalledTimes(1);
    expect(refs.stopAt.current).toBeNull();
    expect(refs.timer.current).toBeNull();
    vi.useRealTimers();
  });
});

describe("EditWorkspace player collapse", () => {
  it("collapses the player by default on a short or narrow viewport", () => {
    mockMatchMedia(true);
    const { container } = renderWorkspace();

    expect(container.querySelector(".playback--collapsed")).not.toBeNull();
    expect(screen.getByRole("button", { name: "Expand Player" })).toBeTruthy();
  });

  it("keeps the player expanded by default on a roomy viewport", () => {
    mockMatchMedia(false);
    const { container } = renderWorkspace();

    expect(container.querySelector(".playback--collapsed")).toBeNull();
    expect(screen.getByRole("button", { name: "Collapse Player" })).toBeTruthy();
  });

  it("lets the user's toggle override the default", () => {
    mockMatchMedia(true);
    const { container } = renderWorkspace();
    expect(container.querySelector(".playback--collapsed")).not.toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Expand Player" }));

    expect(container.querySelector(".playback--collapsed")).toBeNull();
    expect(screen.getByRole("button", { name: "Collapse Player" })).toBeTruthy();
  });
});

describe("edit toolbar footer CSS", () => {
  it("sticks the footer toolbar to the bottom of the stage", () => {
    const rule = css.match(/\.toolbar--footer\s*\{[^}]*\}/);
    expect(rule?.[0]).toContain("position: sticky");
    expect(rule?.[0]).toContain("bottom: 0");
  });
});

describe("EditWorkspace player collapse persistence", () => {
  it("writes the explicit toggle to localStorage", () => {
    mockMatchMedia(false);
    const { container } = renderWorkspace();
    expect(container.querySelector(".playback--collapsed")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Collapse Player" }));

    expect(window.localStorage.getItem("verbal.player.collapsed")).toBe("true");
    expect(container.querySelector(".playback--collapsed")).not.toBeNull();
  });

  it("reads the stored choice on a fresh mount", () => {
    window.localStorage.setItem("verbal.player.collapsed", "true");
    mockMatchMedia(false);

    const { container } = renderWorkspace();

    expect(container.querySelector(".playback--collapsed")).not.toBeNull();
    expect(screen.getByRole("button", { name: "Expand Player" })).toBeTruthy();
  });

  it("lets the explicit choice beat the viewport default", () => {
    window.localStorage.setItem("verbal.player.collapsed", "false");
    mockMatchMedia(true);

    const { container } = renderWorkspace();

    expect(container.querySelector(".playback--collapsed")).toBeNull();
    expect(screen.getByRole("button", { name: "Collapse Player" })).toBeTruthy();
  });

  it("falls back to an in-memory override when storage fails", () => {
    const getItem = vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("storage unavailable");
    });
    const setItem = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("storage unavailable");
    });
    mockMatchMedia(true);
    const first = renderWorkspace();
    expect(first.container.querySelector(".playback--collapsed")).not.toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Expand Player" }));
    expect(first.container.querySelector(".playback--collapsed")).toBeNull();

    first.unmount();
    const second = renderWorkspace();
    expect(second.container.querySelector(".playback--collapsed")).toBeNull();

    getItem.mockRestore();
    setItem.mockRestore();
  });
});

describe("EditWorkspace transcript and history", () => {
  function workspace(overrides: Partial<SequenceController>, root = "/projects/demo") {
    mockMatchMedia(false);
    return (
      <JobProvider>
        <EditWorkspace
          active
          root={root}
          project={project}
          transcript={transcript}
          selection={null}
          setSelection={() => undefined}
          editing={{ ...editing, ...overrides }}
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

  function renderWithTranscript(overrides: Partial<SequenceController>) {
    return render(workspace(overrides));
  }

  it("resets the caret in the transcript and the inspector on a root or sequence change", () => {
    const projection = transcript.words.map(({ id, ...word }) => ({
      ...word,
      wordId: id,
      key: `${id}@clip`,
      itemId: "clip",
      state: "kept" as const,
      origin: "source" as const,
      paragraphStart: id === "w0",
    }));
    const view = render(workspace({ sequenceId: "s1", projection }));
    const listbox = () => screen.getByRole("listbox", { name: "Transcript" });
    const selection = () => screen.getByRole("region", { name: "Selection" }).textContent;
    for (const sequenceId of ["s1", "s2"]) {
      fireEvent.keyDown(listbox(), { key: "End" });
      expect(selection()).toContain("bravo");
      view.rerender(workspace({ sequenceId, projection }, "/projects/other"));
      expect(listbox().getAttribute("aria-activedescendant")).toBe("transcript-word-w0");
      expect(selection()).toContain("alpha");
    }
  });

  function historyRegion(): HTMLElement {
    return screen.getByRole("region", { name: "Undo history" });
  }

  it("names the Undo and Redo buttons from the server labels in the history region", () => {
    renderWithTranscript({ canUndo: true, undoLabel: 'cut "bravo"', canRedo: true, redoLabel: 'cut "alpha"' });

    const undo = within(historyRegion()).getByRole("button", { name: 'Undo cut "bravo"' });
    expect(undo.getAttribute("title")).toMatch(/^Undo cut "bravo".*Ctrl\+Z/);
    expect(undo.hasAttribute("disabled")).toBe(false);
    const redo = within(historyRegion()).getByRole("button", { name: 'Redo cut "alpha"' });
    expect(redo.getAttribute("title")).toMatch(/^Redo cut "alpha".*Ctrl\+Shift\+Z/);
    expect(redo.hasAttribute("disabled")).toBe(false);
  });

  it("disables plain Undo and Redo in the history region when no history labels exist", () => {
    renderWithTranscript({});

    const undo = within(historyRegion()).getByRole("button", { name: "Undo" });
    expect(undo.hasAttribute("disabled")).toBe(true);
    const redo = within(historyRegion()).getByRole("button", { name: "Redo" });
    expect(redo.hasAttribute("disabled")).toBe(true);
  });

  it("shows each Undo and Redo button once, in the history region and not in the footer", () => {
    renderWithTranscript({ canUndo: true, undoLabel: 'cut "bravo"', canRedo: true, redoLabel: 'cut "alpha"' });

    const buttons = [
      ...screen.getAllByRole("button", { name: /^Undo/ }),
      ...screen.getAllByRole("button", { name: /^Redo/ }),
    ];
    expect(buttons).toHaveLength(2);
    expect(buttons.every((button) => historyRegion().contains(button))).toBe(true);
  });

  it("lists the server history and jumps to an entry", () => {
    const jumpTo = vi.fn();
    renderWithTranscript({
      jumpTo,
      history: [
        { seq: 8, label: "Deleted “bravo”", atSeconds: 0.5, state: "current" },
        { seq: 4, label: "Deleted “alpha”", atSeconds: 0, state: "past" },
      ],
    });

    const rows = within(historyRegion()).getAllByRole("listitem");
    expect(rows).toHaveLength(2);
    fireEvent.click(within(rows[1]!).getByRole("button"));

    expect(jumpTo).toHaveBeenCalledWith(4);
  });
});

describe("EditWorkspace Advanced freeze (Phase 3, FR5)", () => {
  function renderAdvanced(setMessage: (text: string | null) => void = () => undefined) {
    mockMatchMedia(false);
    return render(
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
          setMessage={setMessage}
          guard={async (run) => run()}
          paneError={null}
          onDismissPaneError={() => undefined}
          onTranscribe={() => undefined}
          onGoToIngest={() => undefined}
        />
      </JobProvider>,
    );
  }

  function advanced(): HTMLDetailsElement {
    const summary = screen.getByText("Advanced", { selector: "summary" });
    const details = summary.closest("details");
    if (details === null) throw new Error("Advanced is not a details element");
    return details;
  }

  it("keeps Freeze Master out of Cleanup, in a collapsed Advanced section of the inspector", () => {
    renderAdvanced();

    expect(within(screen.getByRole("region", { name: "Cleanup" })).queryByRole("button", { name: /freeze master/i })).toBeNull();
    expect(advanced().open).toBe(false);
    expect(advanced().closest('aside[aria-label="Inspector"]')).not.toBeNull();
    expect(within(advanced()).getByRole("button", { name: "Freeze Master", hidden: true })).toBeTruthy();
  });

  it("describes what Freeze Master does in one plain line tied to the button", () => {
    renderAdvanced();

    const button = within(advanced()).getByRole("button", { name: "Freeze Master", hidden: true });
    const describedBy = button.getAttribute("aria-describedby");
    expect(describedBy).not.toBeNull();
    const description = document.getElementById(describedBy ?? "");
    expect(description).not.toBeNull();
    const text = description?.textContent ?? "";
    expect(text.trim()).toBe("Saves a snapshot of the current cut list in this project.");
    expect(text.split(/\n/)).toHaveLength(1);
    expect(advanced().contains(description)).toBe(true);
  });

  it("says in the exact plain line that Freeze Master saves a snapshot of the cut list (review blocker B1)", () => {
    renderAdvanced();

    const button = within(advanced()).getByRole("button", { name: "Freeze Master", hidden: true });
    const description = document.getElementById(button.getAttribute("aria-describedby") ?? "");
    // Freeze writes no file: it records the cut list and anchor index in project.db.
    expect(description?.textContent?.trim()).toBe("Saves a snapshot of the current cut list in this project.");
  });

  it("shows the freeze result as text in the section and still reports it in the status bar", async () => {
    freezeMock.mockResolvedValueOnce({
      master: { masterDurationSeconds: 12.5, anchorWords: [1, 2, 3], fingerprint: "abcdef1234567890" },
    });
    const setMessage = vi.fn();
    renderAdvanced(setMessage);
    advanced().open = true;

    fireEvent.click(within(advanced()).getByRole("button", { name: "Freeze Master" }));

    await waitFor(() =>
      expect(within(advanced()).getByText("Frozen master: 12.50s · 3 anchors · abcdef12")).toBeTruthy(),
    );
    expect(setMessage).toHaveBeenCalledWith("Frozen master: 12.50s · 3 anchors · abcdef12");
    expect(advanced().querySelector('[role="status"], [aria-live]')).toBeNull();
    expect(freezeMock).toHaveBeenCalledWith("/projects/demo");
  });

  it("shows no result before the first freeze", () => {
    renderAdvanced();

    expect(within(advanced()).queryByText(/frozen master/i)).toBeNull();
  });
});

describe("useToolbarHeightVariable", () => {
  it("publishes the toolbar's measured height and follows its resizes", () => {
    const toolbar = document.createElement("div");
    toolbar.className = "toolbar--footer";
    let height = 200;
    Object.defineProperty(toolbar, "offsetHeight", { get: () => height });
    document.body.append(toolbar);

    let notify: () => void = () => undefined;
    const disconnect = vi.fn();
    const saved = globalThis.ResizeObserver;
    globalThis.ResizeObserver = class {
      constructor(callback: () => void) {
        notify = callback;
      }
      observe() {}
      unobserve() {}
      disconnect = disconnect;
    } as unknown as typeof ResizeObserver;

    const root = document.documentElement;
    const { unmount } = renderHook(() => useToolbarHeightVariable(true, true));
    expect(root.style.getPropertyValue("--edit-toolbar-height")).toBe("208px");

    height = 240;
    notify();
    expect(root.style.getPropertyValue("--edit-toolbar-height")).toBe("248px");

    unmount();
    expect(disconnect).toHaveBeenCalled();
    expect(root.style.getPropertyValue("--edit-toolbar-height")).toBe("");

    globalThis.ResizeObserver = saved;
    toolbar.remove();
  });

  it("sets the height when the toolbar mounts after the first effect run", () => {
    const saved = globalThis.ResizeObserver;
    const disconnect = vi.fn();
    globalThis.ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect = disconnect;
    } as unknown as typeof ResizeObserver;

    const root = document.documentElement;
    const { rerender } = renderHook(
      ({ hasTranscript }) => useToolbarHeightVariable(true, hasTranscript),
      { initialProps: { hasTranscript: false } },
    );
    expect(root.style.getPropertyValue("--edit-toolbar-height")).toBe("");

    // The footer toolbar mounts later, once the transcript appears.
    const toolbar = document.createElement("div");
    toolbar.className = "toolbar--footer";
    Object.defineProperty(toolbar, "offsetHeight", { get: () => 150 });
    document.body.append(toolbar);

    rerender({ hasTranscript: true });
    expect(root.style.getPropertyValue("--edit-toolbar-height")).toBe("158px");

    globalThis.ResizeObserver = saved;
    toolbar.remove();
  });

  it("does nothing while the workspace is inactive", () => {
    renderHook(() => useToolbarHeightVariable(false, true));
    expect(document.documentElement.style.getPropertyValue("--edit-toolbar-height")).toBe("");
  });
});
