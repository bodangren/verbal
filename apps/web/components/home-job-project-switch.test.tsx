// @vitest-environment jsdom
// A transcription or batch job that ends after a project switch must reload
// the current project, not the project that started the job.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createSequence,
  project as projectSequence,
  type SequenceState,
  type SourceWord,
} from "@verbal/sequence";
import Home from "../pages/index";

const ALPHA = "/projects/alpha";
const BRAVO = "/projects/bravo";

const ALPHA_WORDS: SourceWord[] = [
  { id: "a1", text: "alpha", start: 0, end: 0.4 },
  { id: "a2", text: "bravo", start: 0.5, end: 0.9 },
  { id: "a3", text: "charlie", start: 1, end: 1.4 },
];
const BRAVO_WORDS: SourceWord[] = [
  { id: "b1", text: "xray", start: 0, end: 0.6 },
  { id: "b2", text: "yankee", start: 1, end: 1.6 },
];

function sequenceView(
  sequenceId: string,
  sourceId: string,
  duration: number,
  words: SourceWord[],
) {
  const state: SequenceState = {
    ...createSequence(sequenceId, sourceId, duration),
    items: [{ kind: "clip", id: `${sequenceId}-c0`, inSeconds: 0, outSeconds: duration }],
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
    transcriptVersion: words.length === 0 ? null : 1,
    undo: null,
    redo: null,
    history: [],
    sourceWarning: null,
  };
}

function reply(body: unknown, status = 200) {
  return { ok: status < 400, status, json: async () => body } as Response;
}

function runningJob() {
  return {
    id: "job-1",
    kind: "transcribe",
    status: "running",
    createdAt: "2026-12-22T00:00:00.000Z",
    updatedAt: "2026-12-22T00:00:00.000Z",
    progress: 0.5,
    message: null,
    result: null,
    error: null,
  };
}

function doneJob(result: unknown) {
  return { ...runningJob(), status: "done", progress: 1, result };
}

function rootOf(url: string): string | null {
  return new URL(url, "http://localhost").searchParams.get("root");
}

function modeNav(): HTMLElement {
  return screen.getByRole("navigation", { name: "Workspace mode" });
}

describe("Home job completion after a project switch", () => {
  let sequenceRequests: string[];
  let jobsRequested: number;
  let jobGate: Promise<Response> | null;
  let finishJob: ((value: Response) => void) | null;
  let alphaTranscribed: boolean;
  let alphaReadGate: Promise<Response> | null;
  let releaseAlphaRead: ((value: Response) => void) | null;
  let alphaReadHeld: boolean;

  beforeEach(() => {
    cleanup();
    window.localStorage.clear();
    sequenceRequests = [];
    jobsRequested = 0;
    jobGate = null;
    finishJob = null;
    alphaTranscribed = false;
    alphaReadGate = null;
    releaseAlphaRead = null;
    alphaReadHeld = false;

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
          if (target === BRAVO) {
            return reply({
              schemaVersion: 1,
              id: "p2",
              name: "Bravo",
              media: { assetPath: "take.mp4" },
            });
          }
          return reply({
            schemaVersion: 1,
            id: "p1",
            name: "Alpha",
            media: { assetPath: "take.mp4" },
          });
        }
        if (url.startsWith("/api/sequence/ops")) {
          return reply({});
        }
        if (url.startsWith("/api/sequence")) {
          const target = rootOf(url);
          sequenceRequests.push(target ?? "");
          if (target === ALPHA && alphaReadGate !== null) {
            const gate = alphaReadGate;
            alphaReadGate = null;
            alphaReadHeld = true;
            return gate;
          }
          if (target === BRAVO) {
            return reply(sequenceView("seq-bravo", "src-bravo", 8, BRAVO_WORDS));
          }
          return reply(
            sequenceView("seq-alpha", "src-alpha", 5, alphaTranscribed ? ALPHA_WORDS : []),
          );
        }
        if (url.startsWith("/api/storyboard")) {
          return reply({
            document: { schemaVersion: 1, scenes: [] },
            version: "d".repeat(64),
          });
        }
        if (url.startsWith("/api/script")) {
          const target = rootOf(url);
          return reply({ script: target === BRAVO ? "Bravo script." : "Alpha script." });
        }
        if (url.startsWith("/api/takes")) {
          return reply({ takes: [] });
        }
        if (url.startsWith("/api/cleanup")) {
          return reply({ proposals: [] });
        }
        if (url.startsWith("/api/media/probe")) {
          return reply({
            durationSeconds: 1,
            sizeBytes: 1024,
            streams: [{ kind: "video" }],
          });
        }
        if (url.startsWith("/api/transcribe/batch")) {
          return reply({ plan: { items: [{ root: ALPHA }] }, job: runningJob() });
        }
        if (url.startsWith("/api/transcribe")) {
          return reply(runningJob());
        }
        if (url.startsWith("/api/jobs/")) {
          jobsRequested += 1;
          if (jobGate !== null) {
            const gate = jobGate;
            jobGate = null;
            return gate;
          }
          return reply(runningJob());
        }

        return reply({});
      }),
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    cleanup();
  });

  async function flushTimers(): Promise<void> {
    for (let i = 0; i < 2; i += 1) {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
    }
  }

  it("does not read the old project's transcript or leave Ingest when a transcription finishes after a project switch", async () => {
    render(<Home />);
    await screen.findByTitle("Open Alpha");
    fireEvent.click(screen.getByTitle("Open Alpha"));
    await waitFor(() => expect(screen.getByRole("heading", { name: "Edit" })).toBeTruthy());

    fireEvent.click(within(modeNav()).getByRole("button", { name: "Ingest" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Transcribe" })).toBeTruthy());

    jobGate = new Promise<Response>((resolve) => {
      finishJob = resolve;
    });
    fireEvent.click(screen.getByRole("button", { name: "Transcribe" }));
    await waitFor(() => expect(jobsRequested).toBe(1));

    fireEvent.click(screen.getByTitle("Open Bravo"));
    await waitFor(() => expect(screen.getByRole("heading", { name: "Edit" })).toBeTruthy());
    await waitFor(() => expect(screen.getByRole("option", { name: "xray" })).toBeTruthy());

    fireEvent.click(within(modeNav()).getByRole("button", { name: "Ingest" }));
    await waitFor(() => expect(screen.getByRole("heading", { name: "Ingest" })).toBeTruthy());
    await flushTimers();

    const baseline = sequenceRequests.length;
    alphaTranscribed = true;
    await act(async () => {
      finishJob?.(reply(doneJob({ words: 3 })));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await flushTimers();

    const oldReads = sequenceRequests.slice(baseline).filter((root) => root === ALPHA);
    expect(oldReads).toEqual([]);
    expect(screen.queryByText("Transcribed 2 words")).not.toBeNull();
    expect(
      within(modeNav()).getByRole("button", { name: "Ingest" }).getAttribute("aria-current"),
    ).toBe("page");
  });

  it("still reloads the finished transcription's project and opens Edit without a switch", async () => {
    render(<Home />);
    await screen.findByTitle("Open Alpha");
    fireEvent.click(screen.getByTitle("Open Alpha"));
    await waitFor(() => expect(screen.getByRole("heading", { name: "Edit" })).toBeTruthy());

    fireEvent.click(within(modeNav()).getByRole("button", { name: "Ingest" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Transcribe" })).toBeTruthy());

    jobGate = new Promise<Response>((resolve) => {
      finishJob = resolve;
    });
    fireEvent.click(screen.getByRole("button", { name: "Transcribe" }));
    await waitFor(() => expect(jobsRequested).toBe(1));

    const baseline = sequenceRequests.length;
    alphaTranscribed = true;
    await act(async () => {
      finishJob?.(reply(doneJob({ words: 3 })));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await flushTimers();

    await waitFor(() => expect(screen.getByRole("heading", { name: "Edit" })).toBeTruthy());
    const alphaReads = sequenceRequests.slice(baseline).filter((root) => root === ALPHA);
    expect(alphaReads.length).toBeGreaterThan(0);
    expect(screen.queryByRole("option", { name: "alpha" })).not.toBeNull();
  });

  it("reloads the current project's transcript after a batch job finishes across a project switch", async () => {
    render(<Home />);
    await screen.findByTitle("Open Alpha");
    fireEvent.click(screen.getByTitle("Open Alpha"));
    await waitFor(() => expect(screen.getByRole("heading", { name: "Edit" })).toBeTruthy());

    fireEvent.click(within(modeNav()).getByRole("button", { name: "Ingest" }));
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Transcribe Several Projects" })).toBeTruthy(),
    );
    fireEvent.click(screen.getByRole("button", { name: "Transcribe Several Projects" }));
    fireEvent.click(await screen.findByRole("checkbox", { name: "Select Alpha" }));

    jobGate = new Promise<Response>((resolve) => {
      finishJob = resolve;
    });
    fireEvent.click(screen.getByRole("button", { name: "Start Transcribe" }));
    await waitFor(() => expect(jobsRequested).toBe(1));

    fireEvent.click(screen.getByTitle("Open Bravo"));
    await waitFor(() => expect(screen.getByRole("heading", { name: "Edit" })).toBeTruthy());
    await waitFor(() => expect(screen.getByRole("option", { name: "xray" })).toBeTruthy());
    await flushTimers();

    const baseline = sequenceRequests.length;
    alphaTranscribed = true;
    await act(async () => {
      finishJob?.(reply(doneJob({ outcomes: [{ root: ALPHA, status: "transcribed" }] })));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await flushTimers();

    const after = sequenceRequests.slice(baseline);
    expect(after.filter((root) => root === ALPHA)).toEqual([]);
    expect(after).toContain(BRAVO);
    expect(screen.queryByRole("option", { name: "xray" })).not.toBeNull();
    expect(screen.queryByRole("option", { name: "alpha" })).toBeNull();
  });

  it("keeps the new project in Ingest when a finished transcription's reload answers after a project switch", async () => {
    render(<Home />);
    await screen.findByTitle("Open Alpha");
    fireEvent.click(screen.getByTitle("Open Alpha"));
    await waitFor(() => expect(screen.getByRole("heading", { name: "Edit" })).toBeTruthy());

    fireEvent.click(within(modeNav()).getByRole("button", { name: "Ingest" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Transcribe" })).toBeTruthy());

    jobGate = new Promise<Response>((resolve) => {
      finishJob = resolve;
    });
    fireEvent.click(screen.getByRole("button", { name: "Transcribe" }));
    await waitFor(() => expect(jobsRequested).toBe(1));

    alphaReadGate = new Promise<Response>((resolve) => {
      releaseAlphaRead = resolve;
    });
    alphaTranscribed = true;
    await act(async () => {
      finishJob?.(reply(doneJob({ words: 3 })));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await waitFor(() => expect(alphaReadHeld).toBe(true));

    fireEvent.click(screen.getByTitle("Open Bravo"));
    await waitFor(() => expect(screen.getByRole("heading", { name: "Edit" })).toBeTruthy());
    await waitFor(() => expect(screen.getByRole("option", { name: "xray" })).toBeTruthy());
    fireEvent.click(within(modeNav()).getByRole("button", { name: "Ingest" }));
    await waitFor(() => expect(screen.getByRole("heading", { name: "Ingest" })).toBeTruthy());

    await act(async () => {
      releaseAlphaRead?.(reply(sequenceView("seq-alpha", "src-alpha", 5, ALPHA_WORDS)));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await flushTimers();

    expect(
      within(modeNav()).getByRole("button", { name: "Ingest" }).getAttribute("aria-current"),
    ).toBe("page");
    expect(screen.queryByText("Transcribed 3 words")).toBeNull();
    expect(screen.queryByText("Transcription finished")).not.toBeNull();

    fireEvent.click(within(modeNav()).getByRole("button", { name: "Edit" }));
    await waitFor(() => expect(screen.getByRole("heading", { name: "Edit" })).toBeTruthy());
    expect(screen.queryByRole("option", { name: "xray" })).not.toBeNull();
    expect(screen.queryByRole("option", { name: "alpha" })).toBeNull();
  });
});
