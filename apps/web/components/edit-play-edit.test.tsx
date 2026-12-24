// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ProjectDocument } from "@verbal/core/browser";
import { EditWorkspace } from "./EditWorkspace";
import { JobProvider } from "../hooks/use-job";
import type { SequenceController } from "../hooks/use-sequence";

const api = vi.hoisted(() => ({
  freezeMaster: vi.fn(),
  getCleanup: vi.fn(async () => ({ proposals: [] })),
  getSequence: vi.fn(
    async (): Promise<Record<string, unknown>> => ({ sequenceId: "seq_1", revision: 3, sourceWarning: null }),
  ),
  listTakes: vi.fn(async (): Promise<{ takes: unknown[] }> => ({ takes: [] })),
  getTakeCards: vi.fn(),
  keepCard: vi.fn(),
  postSequenceOperation: vi.fn(),
  startPlayback: vi.fn(),
  getJob: vi.fn(),
  playbackFileUrl: (root: string, id: string) => `/api/media/playback?root=${root}&id=${id}`,
}));

vi.mock("../lib/api-client", () => api);

afterEach(cleanup);

beforeEach(() => {
  for (const fn of Object.values(api)) {
    if (typeof (fn as { mockReset?: unknown }).mockReset === "function") {
      (fn as unknown as { mockReset: () => void }).mockReset();
    }
  }
  window.localStorage.clear();
});

function editingOf(overrides: Partial<SequenceController> = {}): SequenceController {
  return {
    document: null,
    loading: false,
    projection: [],
    editSummary: null,
    sequenceId: "seq_1",
    revision: 3,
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
    ...overrides,
  };
}

const project: ProjectDocument = {
  schemaVersion: 1,
  id: "p1",
  name: "Demo",
  createdAt: "2026-11-28T00:00:00.000Z",
  media: { assetPath: "take.mp4" },
};

function renderWorkspace(editing: SequenceController) {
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
        acceptance={{ categories: [], ids: [], aggressiveness: 0.5 }}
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

describe("play edit in the Edit pane", () => {
  it("renders the edit, then plays it in the player", async () => {
    api.startPlayback.mockResolvedValue({
      ok: true,
      started: true,
      jobId: "job-1",
      playbackId: "a".repeat(64),
    });
    api.getJob.mockResolvedValue({ id: "job-1", status: "done", progress: 1, result: {}, error: null });
    renderWorkspace(editingOf());

    fireEvent.click(screen.getByRole("button", { name: "Play edit" }));
    expect(api.startPlayback).toHaveBeenCalledWith({
      root: "/projects/demo",
      sequenceId: "seq_1",
      revision: 3,
    });

    await waitFor(() => expect(screen.getByText("Playing the edit")).toBeTruthy());
    const video = document.querySelector("video");
    expect(video?.getAttribute("src")).toBe(
      `/api/media/playback?root=/projects/demo&id=${"a".repeat(64)}`,
    );

    fireEvent.click(screen.getByRole("button", { name: "Back to source" }));
    expect(document.querySelector("video")?.getAttribute("src")).toBe(
      "/api/media/file?root=%2Fprojects%2Fdemo",
    );
  });

  it("marks the shown edit stale on a revision change", async () => {
    api.startPlayback.mockResolvedValue({ ok: true, started: false, playbackId: "b".repeat(64) });
    const { rerender } = renderWorkspace(editingOf());

    fireEvent.click(screen.getByRole("button", { name: "Play edit" }));
    await waitFor(() => expect(screen.getByText("Playing the edit")).toBeTruthy());

    rerender(
      <JobProvider>
        <EditWorkspace
          active
          root="/projects/demo"
          project={project}
          transcript={null}
          selection={null}
          setSelection={() => undefined}
          editing={editingOf({ revision: 4 })}
          proposals={[]}
          acceptance={{ categories: [], ids: [], aggressiveness: 0.5 }}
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

    expect(screen.getByText("The edit changed.")).toBeTruthy();
    expect(document.querySelector("video")?.getAttribute("src")).toBe(
      "/api/media/file?root=%2Fprojects%2Fdemo",
    );
  });

  it("shows the one sentence when a matched asset is missing", async () => {    api.startPlayback.mockResolvedValue({
      ok: false,
      status: 409,
      code: "asset-missing",
      message: "The generated clip in op-1:2 is missing. Undo the punch-in.",
      itemId: "op-1:2",
    });
    renderWorkspace(editingOf());

    const playEdit = screen.getByRole("button", { name: "Play edit" });
    expect(playEdit.closest(".playback__controls")).toBeTruthy();
    fireEvent.click(playEdit);

    await waitFor(() =>
      expect(
        screen.getAllByText("The generated clip in op-1:2 is missing. Undo the punch-in."),
      ).toHaveLength(2),
    );
  });

  it("drops the shown file on a root switch with the same revision", async () => {
    api.startPlayback.mockResolvedValue({ ok: true, started: false, playbackId: "b".repeat(64) });
    const view = render(
      <JobProvider>
        <EditWorkspace
          active
          root="/projects/demo"
          project={project}
          transcript={null}
          selection={null}
          setSelection={() => undefined}
          editing={editingOf({ transcriptVersion: 1 })}
          proposals={[]}
          acceptance={{ categories: [], ids: [], aggressiveness: 0.5 }}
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

    fireEvent.click(screen.getByRole("button", { name: "Play edit" }));
    await waitFor(() => expect(screen.getByText("Playing the edit")).toBeTruthy());

    view.rerender(
      <JobProvider>
        <EditWorkspace
          active
          root="/projects/other"
          project={project}
          transcript={null}
          selection={null}
          setSelection={() => undefined}
          editing={editingOf({ transcriptVersion: 1 })}
          proposals={[]}
          acceptance={{ categories: [], ids: [], aggressiveness: 0.5 }}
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

    expect(screen.queryByText("Playing the edit")).toBeNull();
    expect(document.querySelector("video")?.getAttribute("src")).toBe(
      "/api/media/file?root=%2Fprojects%2Fother",
    );
  });

  it("drops the shown file on a retranscription", async () => {
    api.startPlayback.mockResolvedValue({ ok: true, started: false, playbackId: "b".repeat(64) });
    const view = render(
      <JobProvider>
        <EditWorkspace
          active
          root="/projects/demo"
          project={project}
          transcript={null}
          selection={null}
          setSelection={() => undefined}
          editing={editingOf({ transcriptVersion: 1 })}
          proposals={[]}
          acceptance={{ categories: [], ids: [], aggressiveness: 0.5 }}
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

    fireEvent.click(screen.getByRole("button", { name: "Play edit" }));
    await waitFor(() => expect(screen.getByText("Playing the edit")).toBeTruthy());

    view.rerender(
      <JobProvider>
        <EditWorkspace
          active
          root="/projects/demo"
          project={project}
          transcript={null}
          selection={null}
          setSelection={() => undefined}
          editing={editingOf({ transcriptVersion: 2 })}
          proposals={[]}
          acceptance={{ categories: [], ids: [], aggressiveness: 0.5 }}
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

    expect(screen.queryByText("Playing the edit")).toBeNull();
    expect(document.querySelector("video")?.getAttribute("src")).toBe(
      "/api/media/file?root=%2Fprojects%2Fdemo",
    );
  });

  it("shows the render sentence when the start request rejects", async () => {
    api.startPlayback.mockRejectedValue(new Error("the network failed"));
    renderWorkspace(editingOf());

    fireEvent.click(screen.getByRole("button", { name: "Play edit" }));

    await waitFor(() =>
      expect(screen.getByText("The edit could not be rendered. Try again.")).toBeTruthy(),
    );
    expect(screen.getByText("the network failed")).toBeTruthy();
  });

  it("shows the render sentence when the render poll rejects", async () => {
    api.startPlayback.mockResolvedValue({
      ok: true,
      started: true,
      jobId: "job-1",
      playbackId: "a".repeat(64),
    });
    api.getJob.mockRejectedValue(new Error("the poll failed"));
    renderWorkspace(editingOf());

    fireEvent.click(screen.getByRole("button", { name: "Play edit" }));

    await waitFor(() =>
      expect(screen.getByText("The edit could not be rendered. Try again.")).toBeTruthy(),
    );
    expect(screen.getByText("the poll failed")).toBeTruthy();
  });
});

describe("play edit and the transcript", () => {
  const wordsTranscript = {
    schemaVersion: 1,
    words: [
      { id: "w0", text: "alpha", start: 0, end: 0.4 },
      { id: "w1", text: "bravo", start: 0.5, end: 0.9 },
    ],
    segments: [{ id: "s0", wordIds: ["w0", "w1"] }],
    removedWordIds: [],
  };

  const times = new WeakMap<HTMLMediaElement, number>();

  function mediaStubs() {
    Object.defineProperty(HTMLMediaElement.prototype, "currentTime", {
      configurable: true,
      get(this: HTMLMediaElement) {
        return times.get(this) ?? 0;
      },
      set(this: HTMLMediaElement, value: number) {
        times.set(this, value);
      },
    });
    Object.defineProperty(HTMLMediaElement.prototype, "play", {
      configurable: true,
      value: () => Promise.resolve(),
    });
    Object.defineProperty(HTMLMediaElement.prototype, "pause", {
      configurable: true,
      value: () => undefined,
    });
    Object.defineProperty(HTMLMediaElement.prototype, "duration", {
      configurable: true,
      get() {
        return 10;
      },
    });
  }

  function renderWithTranscript() {
    return render(
      <JobProvider>
        <EditWorkspace
          active
          root="/projects/demo"
          project={project}
          transcript={wordsTranscript}
          selection={null}
          setSelection={() => undefined}
          editing={editingOf()}
          proposals={[]}
          acceptance={{ categories: [], ids: [], aggressiveness: 0.5 }}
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

  beforeEach(mediaStubs);

  it("reports no active word while the edit plays", async () => {
    api.startPlayback.mockResolvedValue({ ok: true, started: false, playbackId: "b".repeat(64) });
    renderWithTranscript();

    const video = document.querySelector("video");
    if (video === null) throw new Error("no video");
    act(() => {
      video.currentTime = 0.6;
    });
    fireEvent.click(screen.getByRole("button", { name: "Play" }));
    await waitFor(() => expect(screen.getByText("bravo").getAttribute("data-active")).toBe("true"));

    fireEvent.click(screen.getByRole("button", { name: "Play edit" }));
    await waitFor(() => expect(screen.getByText("Playing the edit")).toBeTruthy());
    expect(screen.queryByText("bravo")?.getAttribute("data-active")).toBeNull();
  });

  it("returns to the source before seeking a clicked word", async () => {
    api.startPlayback.mockResolvedValue({ ok: true, started: false, playbackId: "b".repeat(64) });
    renderWithTranscript();

    fireEvent.click(screen.getByRole("button", { name: "Play edit" }));
    await waitFor(() => expect(screen.getByText("Playing the edit")).toBeTruthy());

    fireEvent.click(screen.getByRole("option", { name: "bravo" }));

    await waitFor(() => expect(screen.queryByText("Playing the edit")).toBeNull());
    expect(document.querySelector("video")?.getAttribute("src")).toBe(
      "/api/media/file?root=%2Fprojects%2Fdemo",
    );
    expect(document.querySelector("video")?.currentTime).toBe(0.5);
  });

  it("returns to the source before playing an attempt", async () => {
    api.startPlayback.mockResolvedValue({ ok: true, started: false, playbackId: "b".repeat(64) });
    api.getSequence.mockResolvedValue({ sequenceId: "seq_1", revision: 3, sourceId: "src_1", sourceWarning: null });
    api.listTakes.mockResolvedValue({
      takes: [{ id: "take-1", draft: { sourceId: "src_1", step: "drafted" } }],
    });
    api.getTakeCards.mockResolvedValue({
      takeId: "take-1",
      sourceId: "src_1",
      sequenceId: "seq_1",
      revision: 3,
      language: "en",
      transcriptVersion: 1,
      cards: [{
        id: { takeId: "take-1", scriptRevision: "rev-1", beatId: "b2" },
        beatIndex: 2,
        reasons: ["number"],
        open: true,
        closedBy: null,
        options: {
          keep: true,
          swap: [{
            attemptIndex: 2,
            coverage: 0.92,
            status: "good",
            restore: [{ itemId: "c1", inSeconds: 1, outSeconds: 2 }],
            cut: [{ itemId: "c0", inSeconds: 0, outSeconds: 1 }],
            playback: { start: 1.5, end: 2 },
          }],
          cut: { targets: [{ itemId: "c0", inSeconds: 0, outSeconds: 1 }] },
        },
        fix: { kind: "none" },
      }],
    });
    renderWithTranscript();

    fireEvent.click(screen.getByRole("button", { name: "Play edit" }));
    await waitFor(() => expect(screen.getByText("Playing the edit")).toBeTruthy());

    fireEvent.click(await screen.findByRole("button", { name: "Play attempt 2" }));

    await waitFor(() => expect(screen.queryByText("Playing the edit")).toBeNull());
    expect(document.querySelector("video")?.getAttribute("src")).toBe(
      "/api/media/file?root=%2Fprojects%2Fdemo",
    );
    expect(document.querySelector("video")?.currentTime).toBe(1.5);
  });

  it("shows no waveform while the edit plays", async () => {
    api.startPlayback.mockResolvedValue({ ok: true, started: false, playbackId: "b".repeat(64) });
    renderWithTranscript();

    expect(document.querySelector(".playback__waveform")).not.toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Play edit" }));
    await waitFor(() => expect(screen.getByText("Playing the edit")).toBeTruthy());

    expect(document.querySelector(".playback__waveform")).toBeNull();
  });
});
