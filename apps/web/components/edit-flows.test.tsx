// @vitest-environment jsdom
// The Edit and Export flows against an in-memory sequence server: a refused
// Remove Accepted, focus after Undo, the source warning, the browser refresh
// after a burst of edits, and the dismissal of a save failure.
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SequenceView } from "@verbal/core/project-db";
import type { CleanupProposal } from "@verbal/cleanup";
import { apply, project as projectSequence, type Operation, type SequenceState } from "@verbal/sequence";
import Home from "../pages/index";

const ROOT = "/projects/demo";
const DEFAULT_TEXTS = ["alpha", "bravo", "charlie", "delta", "echo", "foxtrot"];

/** Per-test switches and counters for the in-memory server and the routes. */
const harness = {
  texts: DEFAULT_TEXTS,
  proposals: [] as CleanupProposal[],
  sourceWarning: null as string | null,
  refuseNextOp: null as { status: number; body: unknown } | null,
  cleanupGets: 0,
  browserGets: 0,
};

/** An in-memory stand-in for the sequence routes, built on the real pipeline. */
const fakeServer = (() => {
  let items: SequenceState["items"] = [];
  let revision = 0;
  const undoStack: SequenceState["items"][] = [];
  const redoStack: SequenceState["items"][] = [];

  function words() {
    return harness.texts.map((text, index) => ({
      id: `w${index}`,
      text,
      start: index,
      end: index + 0.4,
    }));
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
      transcriptVersion: 1,
      undo: undoStack.length === 0 ? null : { label: "edit" },
      redo: redoStack.length === 0 ? null : { label: "edit" },
      sourceWarning: harness.sourceWarning,
    };
  }

  return {
    reset() {
      items = [{ kind: "clip", id: "c0", inSeconds: 0, outSeconds: 60 }];
      revision = 0;
      undoStack.length = 0;
      redoStack.length = 0;
    },
    get: () => view(),
    post(body: { op: Operation; expectedRevision: number }) {
      if (body.expectedRevision !== revision) {
        return { status: 409, body: { code: "stale-revision", revision } };
      }
      if (body.op.kind === "undo" || body.op.kind === "redo") {
        const from = body.op.kind === "undo" ? undoStack : redoStack;
        const to = body.op.kind === "undo" ? redoStack : undoStack;
        const previous = from.pop();
        if (previous === undefined) {
          return { status: 422, body: { code: "nothing-to-undo", message: "Nothing to change." } };
        }
        to.push(items);
        items = previous;
        revision += 1;
        return { status: 200, body: view() };
      }
      undoStack.push(items);
      redoStack.length = 0;
      const out = apply(state(), body.op, `flow-test-${revision}`);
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

function proposal(id: string, fromIndex: number, toIndex: number): CleanupProposal {
  return {
    id,
    category: "filler",
    fromIndex,
    toIndex,
    confidence: 0.95,
    reason: "filler word",
    cover: "punch-in",
  };
}

describe("Edit and Export flows", () => {
  beforeEach(() => {
    cleanup();
    window.localStorage.clear();
    harness.texts = DEFAULT_TEXTS;
    harness.proposals = [];
    harness.sourceWarning = null;
    harness.refuseNextOp = null;
    harness.cleanupGets = 0;
    harness.browserGets = 0;
    fakeServer.reset();

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: unknown, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? "GET";

        if (url.startsWith("/api/fs/list")) {
          harness.browserGets += 1;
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
                  transcriptWords: harness.texts.length,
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
          if (harness.refuseNextOp !== null) {
            const refusal = harness.refuseNextOp;
            harness.refuseNextOp = null;
            return reply(refusal.body, refusal.status);
          }
          const result = fakeServer.post(JSON.parse(String(init?.body)));
          return reply(result.body, result.status);
        }
        if (url.startsWith("/api/sequence")) {
          return reply(fakeServer.get());
        }
        if (url.startsWith("/api/cleanup")) {
          harness.cleanupGets += 1;
          return reply({ proposals: harness.proposals });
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
            result: { words: harness.texts.length },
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
    await waitFor(() => expect(wordIds()).toEqual(harness.texts.map((_text, index) => `w${index}`)));
  }

  function wordButtons(): HTMLElement[] {
    return Array.from(document.querySelectorAll<HTMLElement>('[role="option"][data-word-id]'));
  }

  function wordIds(): string[] {
    return wordButtons().map((button) => button.dataset.wordId ?? "");
  }

  function word(id: string): HTMLElement {
    const option = wordButtons().find((item) => item.dataset.wordId === id);
    if (option === undefined) {
      throw new Error(`missing word ${id}`);
    }
    return option;
  }

  function isRemoved(id: string): boolean {
    return word(id).dataset.removed === "true";
  }

  function transcript(): HTMLElement {
    return screen.getByRole("listbox", { name: "Transcript" });
  }

  /** Selects one word and deletes it with the keyboard. */
  function cutWord(id: string) {
    fireEvent.click(word(id));
    fireEvent.keyDown(transcript(), { key: "Delete" });
  }

  function undoButton(): HTMLButtonElement {
    return screen.getByRole("button", { name: /^Undo/ }) as HTMLButtonElement;
  }

  it("keeps the proposals listed when Remove Accepted is refused, and reloads the cleanup", async () => {
    harness.proposals = [proposal("p1", 1, 1)];
    await openEdit();
    await waitFor(() =>
      expect(screen.getByRole("checkbox", { name: "Accept Proposal p1" })).toBeTruthy(),
    );
    fireEvent.click(screen.getByRole("checkbox", { name: "Accept Proposal p1" }));

    const cleanupsBefore = harness.cleanupGets;
    harness.refuseNextOp = {
      status: 422,
      body: { code: "invalid-operation", message: "Targets overlap." },
    };
    fireEvent.click(screen.getByRole("button", { name: "Remove Accepted" }));

    await waitFor(() =>
      expect(screen.getByRole("status").textContent).toContain('Could not cut "bravo"'),
    );
    expect(isRemoved("w1")).toBe(false);
    expect(screen.getByRole("checkbox", { name: "Accept Proposal p1" })).toBeTruthy();
    expect(harness.cleanupGets).toBeGreaterThan(cleanupsBefore);
  });

  it("keeps focus on the transcript after Undo disables itself", async () => {
    await openEdit();
    cutWord("w1");
    await waitFor(() => expect(isRemoved("w1")).toBe(true));
    await waitFor(() => expect(undoButton().disabled).toBe(false));

    const undo = undoButton();
    undo.focus();
    fireEvent.click(undo);

    await waitFor(() => expect(undoButton().disabled).toBe(true));
    await waitFor(() => expect(document.activeElement).toBe(transcript()));
  });

  it("shows the source warning in Edit and in Export with the server text", async () => {
    harness.sourceWarning = "The source video is missing.";
    await openEdit();

    const inEdit = screen.getByText("The source video is missing.");
    expect(inEdit.closest('[role="alert"]')).not.toBeNull();

    const modes = screen.getByRole("navigation", { name: "Workspace mode" });
    fireEvent.click(within(modes).getByRole("button", { name: "Export" }));

    await waitFor(() =>
      expect(screen.getAllByText("The source video is missing.")).toHaveLength(1),
    );
    expect(
      screen.getByText("The source video is missing.").closest('[role="alert"]'),
    ).not.toBeNull();
  });

  it("refreshes the project browser once, after five quick acknowledged edits", async () => {
    await openEdit();
    await waitFor(() =>
      expect(document.querySelector(".bar__save")?.textContent).toBe("Saved"),
    );
    const browserBefore = harness.browserGets;

    for (const id of ["w0", "w1", "w2", "w3", "w4"]) {
      fireEvent.click(word(id));
      fireEvent.keyDown(transcript(), { key: "Delete" });
    }

    await waitFor(() => expect(isRemoved("w4")).toBe(true));
    await waitFor(() =>
      expect(document.querySelector(".bar__save")?.textContent).toBe("Saved"),
    );
    expect(harness.browserGets - browserBefore).toBe(1);
  });

  it("dismisses a save failure from the status line", async () => {
    await openEdit();
    harness.refuseNextOp = {
      status: 422,
      body: { code: "invalid-operation", message: "Targets overlap." },
    };
    cutWord("w1");

    await waitFor(() =>
      expect(screen.getByRole("status").textContent).toContain('Could not cut "bravo"'),
    );
    fireEvent.click(screen.getByRole("button", { name: "Dismiss message" }));

    await waitFor(() =>
      expect(screen.getByRole("status").textContent).not.toContain("Could not cut"),
    );
    expect(screen.queryByRole("button", { name: "Dismiss message" })).toBeNull();
  });
});
