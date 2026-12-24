// @vitest-environment jsdom
// While a project's transcript loads, Edit shows a loading state instead of
// "No Transcript Yet". Opening a project with a transcript never flashes it.
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Acceptance } from "@verbal/cleanup";
import type { ProjectDocument, TranscriptDocument } from "@verbal/core/browser";
import {
  createSequence,
  project as projectSequence,
  type SequenceState,
  type SourceWord,
} from "@verbal/sequence";
import { EditWorkspace } from "./EditWorkspace";
import { JobProvider } from "../hooks/use-job";
import type { SequenceController } from "../hooks/use-sequence";
import Home from "../pages/index";

const savedMatchMedia = window.matchMedia;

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

const project: ProjectDocument = {
  schemaVersion: 1,
  id: "p2",
  name: "Bravo",
  createdAt: "2026-12-22T00:00:00.000Z",
  media: { assetPath: "take.mp4" },
};

const acceptance: Acceptance = { categories: [], ids: [], aggressiveness: 0.5 };

function controller(loading: boolean): SequenceController {
  return {
    document: null,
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
    loading,
  } as unknown as SequenceController;
}

function workspace(options: {
  loading: boolean;
  transcript?: TranscriptDocument | null;
  onTranscribe?: () => void;
}) {
  return (
    <JobProvider>
      <EditWorkspace
        active
        root="/projects/bravo"
        project={project}
        transcript={options.transcript ?? null}
        selection={null}
        setSelection={() => undefined}
        editing={controller(options.loading)}
        proposals={[]}
        acceptance={acceptance}
        setProposals={() => undefined}
        setAcceptance={() => undefined}
        setMessage={() => undefined}
        guard={async (run) => {
          await run();
        }}
        paneError={null}
        onDismissPaneError={() => undefined}
        onTranscribe={options.onTranscribe ?? (() => undefined)}
        onGoToIngest={() => undefined}
      />
    </JobProvider>
  );
}

describe("EditWorkspace transcript loading state", () => {
  beforeEach(() => {
    window.localStorage.clear();
    mockMatchMedia(false);
  });

  afterEach(() => {
    cleanup();
    window.matchMedia = savedMatchMedia;
  });

  it("shows a loading state with no Transcribe button while the transcript loads", () => {
    render(workspace({ loading: true }));
    expect(screen.queryByText("Loading Transcript")).not.toBeNull();
    expect(screen.queryByText("The transcript of this project is loading.")).not.toBeNull();
    expect(screen.queryByText("No Transcript Yet")).toBeNull();
    expect(screen.queryByRole("button", { name: "Transcribe" })).toBeNull();
  });

  it("shows No Transcript Yet and the Transcribe button when the load ends without a transcript", () => {
    const onTranscribe = vi.fn();
    const view = render(workspace({ loading: true, onTranscribe }));
    expect(screen.queryByText("Loading Transcript")).not.toBeNull();

    view.rerender(workspace({ loading: false, onTranscribe }));
    expect(screen.queryByText("Loading Transcript")).toBeNull();
    expect(screen.queryByText("No Transcript Yet")).not.toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Transcribe" }));
    expect(onTranscribe).toHaveBeenCalledTimes(1);
  });

  it("shows No Transcript Yet and the Transcribe button after a failed read", () => {
    render(workspace({ loading: false }));
    expect(screen.queryByText("No Transcript Yet")).not.toBeNull();
    expect(
      screen.getByText("Play and scrub the take now. Transcribe it here to edit the words."),
    ).toBeTruthy();
    expect(screen.getByRole("button", { name: "Transcribe" })).toBeTruthy();
  });
});

const ALPHA = "/projects/alpha";
const BRAVO = "/projects/bravo";

const ALPHA_WORDS: SourceWord[] = [
  { id: "a1", text: "alpha", start: 0, end: 0.4 },
  { id: "a2", text: "bravo", start: 0.5, end: 0.9 },
];
const BRAVO_WORDS: SourceWord[] = [
  { id: "b1", text: "xray", start: 0, end: 0.6 },
  { id: "b2", text: "yankee", start: 1, end: 1.6 },
];

function sequenceView(sourceId: string, duration: number, words: SourceWord[]) {
  const state: SequenceState = {
    ...createSequence(`seq-${sourceId}`, sourceId, duration),
    items: [{ kind: "clip", id: `${sourceId}-c0`, inSeconds: 0, outSeconds: duration }],
  };
  return {
    sequenceId: state.sequenceId,
    sourceId: state.sourceId,
    revision: 0,
    items: state.items.map((item) => ({ ...item })),
    paragraphBreaks: [],
    projection: projectSequence(
      state,
      words.map((word) => ({ ...word })),
    ),
    transcriptVersion: 1,
    undo: null,
    redo: null,
    history: [],
    sourceWarning: null,
  };
}

function reply(body: unknown, status = 200) {
  return { ok: status < 400, status, json: async () => body } as Response;
}

function rootOf(url: string): string | null {
  return new URL(url, "http://localhost").searchParams.get("root");
}

describe("Home opening a project with a transcript", () => {
  let bravoGate: Promise<Response> | null;
  let releaseBravoRead: ((value: Response) => void) | null;
  let bravoReadHeld: boolean;

  beforeEach(() => {
    cleanup();
    window.localStorage.clear();
    mockMatchMedia(false);
    bravoGate = null;
    releaseBravoRead = null;
    bravoReadHeld = false;

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: unknown) => {
        const url = String(input);
        if (url.startsWith("/api/fs/list")) {
          return reply({
            path: "/projects",
            parent: null,
            entries: [
              { name: "Alpha", path: ALPHA, isProject: true, kind: "directory" },
              { name: "Bravo", path: BRAVO, isProject: true, kind: "directory" },
            ],
          });
        }
        if (url.startsWith("/api/system")) {
          return reply({ transcription: { label: "Test", cloud: false } });
        }
        if (url.startsWith("/api/projects")) {
          const target = rootOf(url);
          return reply({
            schemaVersion: 1,
            id: target === BRAVO ? "p2" : "p1",
            name: target === BRAVO ? "Bravo" : "Alpha",
            media: { assetPath: "take.mp4" },
          });
        }
        if (url.startsWith("/api/sequence/ops")) {
          return reply({});
        }
        if (url.startsWith("/api/sequence")) {
          const target = rootOf(url);
          if (target === BRAVO && bravoGate !== null) {
            const gate = bravoGate;
            bravoGate = null;
            bravoReadHeld = true;
            return gate;
          }
          if (target === BRAVO) {
            return reply(sequenceView("src-bravo", 8, BRAVO_WORDS));
          }
          return reply(sequenceView("src-alpha", 5, ALPHA_WORDS));
        }
        if (url.startsWith("/api/storyboard")) {
          return reply({
            document: { schemaVersion: 1, scenes: [] },
            version: "d".repeat(64),
          });
        }
        if (url.startsWith("/api/script")) {
          return reply({ script: "" });
        }
        if (url.startsWith("/api/takes")) {
          return reply({ takes: [] });
        }
        if (url.startsWith("/api/cleanup")) {
          return reply({ proposals: [] });
        }
        if (url.startsWith("/api/media/probe")) {
          return reply({ durationSeconds: 1, sizeBytes: 1024, streams: [{ kind: "video" }] });
        }
        return reply({});
      }),
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    window.matchMedia = savedMatchMedia;
    cleanup();
  });

  it("never shows No Transcript Yet during the opening of a project with a transcript", async () => {
    render(<Home />);
    await screen.findByTitle("Open Alpha");
    fireEvent.click(screen.getByTitle("Open Alpha"));
    await waitFor(() => expect(screen.getByRole("heading", { name: "Edit" })).toBeTruthy());
    await waitFor(() => expect(screen.getByRole("option", { name: "alpha" })).toBeTruthy());

    let flashed = false;
    const observer = new MutationObserver(() => {
      if (document.body.textContent?.includes("No Transcript Yet")) {
        flashed = true;
      }
    });
    observer.observe(document.body, { childList: true, subtree: true, characterData: true });

    bravoGate = new Promise<Response>((resolve) => {
      releaseBravoRead = resolve;
    });
    fireEvent.click(screen.getByTitle("Open Bravo"));
    await waitFor(() => expect(bravoReadHeld).toBe(true));
    await waitFor(() =>
      expect(document.querySelector(".bar__document-name")?.textContent).toBe("Bravo"),
    );
    if (document.body.textContent?.includes("No Transcript Yet")) {
      flashed = true;
    }
    const sawLoading = screen.queryByText("Loading Transcript") !== null;
    const sawNoTranscript = screen.queryByText("No Transcript Yet") !== null;

    await act(async () => {
      releaseBravoRead?.(reply(sequenceView("src-bravo", 8, BRAVO_WORDS)));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await waitFor(() => expect(screen.getByRole("option", { name: "xray" })).toBeTruthy());
    observer.disconnect();

    expect(sawLoading).toBe(true);
    expect(sawNoTranscript).toBe(false);
    expect(flashed).toBe(false);
    expect(screen.queryByText("No Transcript Yet")).toBeNull();
    expect(screen.getByRole("option", { name: "xray" })).toBeTruthy();
  });
});
