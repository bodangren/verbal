// @vitest-environment jsdom
// Duel B adversarial tests for the empty state of the Cleanup review (76ce660).
// The page runs against an in-memory sequence server on the real pipeline: the
// real Home page, useSequence, useCleanupReview and CleanupReview.
//
// Spec FR3: "Refresh proposals when the acknowledged view changes." and F3:
// "If the latest GET returns a different tuple, keep the review empty and
// disable removal." An empty review that is still being read has no result
// yet. The line "No filler words, stutters, or repetitions found." states a
// result, so it must wait for the answer for the acknowledged view.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SequenceView } from "@verbal/core/project-db";
import type { CleanupProposal } from "@verbal/cleanup";
import { apply, project as projectSequence, type Operation, type SequenceState } from "@verbal/sequence";
import Home from "../pages/index";

const ROOT = "/projects/demo";
const TEXTS = ["so", "um", "today", "um", "end", "now"];
const EMPTY_LINE = /No filler words, stutters, or repetitions found/;

const harness = {
  proposals: [] as CleanupProposal[],
  refuseNextOp: null as { status: number; body: unknown } | null,
  viewVersion: 1,
  cleanupVersion: null as number | null,
  holdNextCleanup: false,
  heldCleanup: null as null | (() => void),
  sequenceOverride: null as null | (() => Response | Promise<Response>),
  cleanupGets: 0,
};

const fakeServer = (() => {
  let items: SequenceState["items"] = [];
  let revision = 0;
  const undoStack: SequenceState["items"][] = [];

  function words() {
    return TEXTS.map((text, index) => ({ id: `w${index}`, text, start: index, end: index + 0.4 }));
  }

  function state(): SequenceState {
    return {
      sequenceId: "seq-1",
      sourceId: "src-1",
      sourceDurationSeconds: 60,
      items: items.map((item) => ({ ...item })),
      paragraphBreaks: [],
    };
  }

  function view(): SequenceView & { sourceWarning: string | null } {
    const current = state();
    return {
      sequenceId: current.sequenceId,
      sourceId: current.sourceId,
      revision,
      items: current.items,
      paragraphBreaks: [],
      projection: projectSequence(current, words()),
      transcriptVersion: harness.viewVersion,
      undo: undoStack.length === 0 ? null : { label: "edit" },
      redo: null,
      history: [],
      sourceWarning: null,
    };
  }

  return {
    reset() {
      items = [{ kind: "clip", id: "c0", inSeconds: 0, outSeconds: 60 }];
      revision = 0;
      undoStack.length = 0;
    },
    get: () => view(),
    tuple: () => ({ sequenceId: "seq-1", revision, transcriptVersion: harness.viewVersion }),
    post(body: { op: Operation; expectedRevision: number }) {
      if (body.expectedRevision !== revision) {
        return { status: 409, body: { code: "stale-revision", revision } };
      }
      if (body.op.kind === "undo" || body.op.kind === "redo") {
        return { status: 422, body: { code: "nothing-to-undo", message: "Nothing to change." } };
      }
      undoStack.push(items);
      const out = apply(state(), body.op, `empty-state-${revision}`);
      if (!out.ok) {
        undoStack.pop();
        return { status: 422, body: { code: out.code, message: out.message } };
      }
      items = out.state.items;
      revision += 1;
      return { status: 200, body: view() };
    },
  };
})();

function reply(body: unknown, status = 200) {
  return { ok: status < 400, status, json: async () => body } as Response;
}

function filler(id: string, index: number): CleanupProposal {
  return {
    id,
    category: "filler",
    fromIndex: index,
    toIndex: index,
    confidence: 0.95,
    reason: "filler word",
    cover: "punch-in",
  };
}

describe("Cleanup empty state", () => {
  beforeEach(() => {
    cleanup();
    window.localStorage.clear();
    harness.proposals = [filler("p1", 1)];
    harness.refuseNextOp = null;
    harness.viewVersion = 1;
    harness.cleanupVersion = null;
    harness.holdNextCleanup = false;
    harness.heldCleanup = null;
    harness.sequenceOverride = null;
    harness.cleanupGets = 0;
    fakeServer.reset();

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: unknown, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        if (url.startsWith("/api/fs/list")) {
          return reply({
            path: "/projects",
            parent: null,
            entries: [
              {
                name: "Demo",
                path: ROOT,
                isProject: true,
                kind: "directory",
                summary: {
                  name: "Demo",
                  transcriptWords: TEXTS.length,
                  hasMedia: true,
                  createdAt: new Date().toISOString(),
                  durationSeconds: 60,
                },
              },
            ],
          });
        }
        if (url.startsWith("/api/system")) {
          return reply({ transcription: { label: "Test", cloud: false } });
        }
        if (url.startsWith("/api/projects")) {
          return reply({ schemaVersion: 1, id: "p1", name: "Demo", media: { assetPath: "take.mp4" } });
        }
        if (url.startsWith("/api/sequence/ops") && method === "POST") {
          const posted = JSON.parse(String(init?.body)) as { expectedRevision: number; op: Operation };
          if (harness.refuseNextOp !== null) {
            const refusal = harness.refuseNextOp;
            harness.refuseNextOp = null;
            return reply(refusal.body, refusal.status);
          }
          const result = fakeServer.post(posted);
          return reply(result.body, result.status);
        }
        if (url.startsWith("/api/sequence")) {
          if (harness.sequenceOverride !== null) return harness.sequenceOverride();
          return reply(fakeServer.get());
        }
        if (url.startsWith("/api/cleanup")) {
          harness.cleanupGets += 1;
          const tuple = fakeServer.tuple();
          const body = {
            ...tuple,
            transcriptVersion: harness.cleanupVersion ?? tuple.transcriptVersion,
            proposals: harness.proposals,
            audioFixes: [],
          };
          if (harness.holdNextCleanup) {
            harness.holdNextCleanup = false;
            return new Promise<Response>((resolve) => {
              harness.heldCleanup = () => resolve(reply(body));
            });
          }
          return reply(body);
        }
        if (url.startsWith("/api/storyboard")) {
          return reply({ document: { schemaVersion: 1, scenes: [] }, version: "d".repeat(64) });
        }
        if (url.startsWith("/api/script")) return reply({ script: "" });
        if (url.startsWith("/api/takes")) return reply({ takes: [] });
        if (url.startsWith("/api/media/probe")) {
          return reply({ durationSeconds: 60, sizeBytes: 1024, streams: [{ kind: "video" }] });
        }
        if (url.startsWith("/api/jobs/")) {
          return reply({
            id: "job-1",
            kind: "transcribe",
            status: "done",
            createdAt: "2026-11-24T00:00:00.000Z",
            updatedAt: "2026-11-24T00:00:00.000Z",
            progress: 1,
            message: null,
            result: { words: TEXTS.length },
            error: null,
          });
        }
        return reply({});
      }),
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    cleanup();
  });

  async function openEdit() {
    render(<Home />);
    await waitFor(() => expect(screen.getByRole("button", { name: "Open" })).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: "Open" }));
    await waitFor(() => expect(screen.getByRole("heading", { name: "Edit" })).toBeTruthy());
    await waitFor(() =>
      expect(document.querySelectorAll('[role="option"][data-word-id]')).toHaveLength(TEXTS.length),
    );
  }

  function region(): HTMLElement {
    return screen.getByRole("region", { name: "Cleanup" });
  }

  it("states that nothing was found once the answer for the view says so", async () => {
    harness.proposals = [];
    await openEdit();
    await waitFor(() => expect(region().textContent).toMatch(EMPTY_LINE));
  });

  it("does not claim that nothing was found while the proposals are still loading", async () => {
    harness.holdNextCleanup = true;
    await openEdit();
    await waitFor(() => expect(harness.heldCleanup).not.toBeNull());

    // The server holds one filler, and the client has not read it yet.
    expect(region().textContent).not.toMatch(EMPTY_LINE);

    await act(async () => harness.heldCleanup?.());
    await screen.findByRole("heading", { name: "Filler Words · 1 Found" });
    expect(region().textContent).not.toMatch(EMPTY_LINE);
  });

  it("does not claim that nothing was found while a recovery reads the server", async () => {
    // The first read names transcript 9; the local view holds transcript 1.
    harness.holdNextCleanup = true;
    harness.cleanupVersion = 9;
    await openEdit();
    await waitFor(() => expect(harness.heldCleanup).not.toBeNull());
    harness.cleanupVersion = null;

    // The reload for Cleanup stays open on the sequence read.
    let reading = false;
    let release: () => void = () => undefined;
    harness.sequenceOverride = () =>
      new Promise<Response>((resolve) => {
        reading = true;
        release = () => resolve(reply(fakeServer.get()));
      });
    harness.viewVersion = 9;
    await act(async () => harness.heldCleanup?.());
    await waitFor(() => expect(reading).toBe(true));

    // While the read is open the review has no answer for the view.
    expect(within(region()).queryByRole("button", { name: "Retry" })).toBeNull();
    expect(region().textContent).not.toMatch(EMPTY_LINE);

    harness.sequenceOverride = null;
    await act(async () => release());
    await screen.findByRole("heading", { name: "Filler Words · 1 Found" });
  });

  it("does not claim that nothing was found while the refetch after a refusal runs", async () => {
    await openEdit();
    await screen.findByRole("heading", { name: "Filler Words · 1 Found" });
    fireEvent.click(screen.getByRole("button", { name: /^review filler words$/i }));
    fireEvent.click(screen.getByRole("checkbox", { name: "Remove “um” at 0:01" }));

    harness.refuseNextOp = {
      status: 422,
      body: { code: "invalid-operation", message: "The cleanup targets changed." },
    };
    harness.holdNextCleanup = true;
    fireEvent.click(screen.getByRole("button", { name: "Remove 1" }));
    await waitFor(() => expect(harness.heldCleanup).not.toBeNull());

    // The refusal emptied the review while the proposals refresh.
    expect(region().textContent).not.toMatch(EMPTY_LINE);

    await act(async () => harness.heldCleanup?.());
    await screen.findByRole("heading", { name: "Filler Words · 1 Found" });
  });
});
