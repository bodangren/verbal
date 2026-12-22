// @vitest-environment jsdom
// The Edit and Export flows against an in-memory sequence server: the cleanup
// review (a refused removal, stale and mismatched reads, Retry), focus after
// Undo, the source warning, the browser refresh after a burst of edits, and the
// dismissal of a save failure.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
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
  sequenceGets: 0,
  /** The transcript version the sequence view reports. */
  viewVersion: 1,
  /** Forces the version of the cleanup answer; null follows the view. */
  cleanupVersion: null as number | null,
  /** Replaces the answer of GET /api/sequence; null uses the in-memory view. */
  sequenceOverride: null as null | (() => Response | Promise<Response>),
  /** Holds the next GET /api/cleanup until `heldCleanup` runs. */
  holdNextCleanup: false,
  heldCleanup: null as null | ((override?: unknown) => void),
  /** Holds the next POST /api/sequence/ops until `heldOp` runs. */
  holdNextOp: false,
  heldOp: null as null | (() => void),
  /** Rejects the next POST as a lost answer (the request still reaches the server). */
  transportFailNextOp: false,
  /** Every POST body, including a request whose answer was lost. */
  postedOps: [] as { opId: string; expectedRevision: number; op: Record<string, unknown> }[],
  /** Runs after the server applied an operation, to move the proposals on. */
  afterOp: null as null | (() => void),
};

/** An in-memory stand-in for the sequence routes, built on the real pipeline. */
const fakeServer = (() => {
  let items: SequenceState["items"] = [];
  let revision = 0;
  const undoStack: SequenceState["items"][] = [];
  const redoStack: SequenceState["items"][] = [];
  // Labelled history, parallel to the stacks: `seq` is global and only identifies a row.
  let nextSeq = 10;
  const undoMeta: { seq: number; label: string }[] = [];
  const redoMeta: { seq: number; label: string }[] = [];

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
      transcriptVersion: harness.viewVersion,
      undo: undoStack.length === 0 ? null : { label: "edit" },
      redo: redoStack.length === 0 ? null : { label: "edit" },
      history: historyRows(),
      sourceWarning: harness.sourceWarning,
    };
  }

  /** The newest 20 edits of the branch, newest first: the effective stack, then the redo stack reversed. */
  function historyRows() {
    const branch = [
      ...undoMeta.map((entry, index) => ({
        ...entry,
        state: index === undoMeta.length - 1 ? ("current" as const) : ("past" as const),
      })),
      ...[...redoMeta].reverse().map((entry) => ({ ...entry, state: "redo" as const })),
    ];
    return branch
      .slice(-20)
      .reverse()
      .map((entry) => ({ seq: entry.seq, label: entry.label, atSeconds: null, state: entry.state }));
  }

  function stepUndo(): void {
    const previous = undoStack.pop();
    const meta = undoMeta.pop();
    if (previous === undefined || meta === undefined) return;
    redoStack.push(items);
    redoMeta.push(meta);
    items = previous;
    revision += 1;
  }

  function stepRedo(): void {
    const next = redoStack.pop();
    const meta = redoMeta.pop();
    if (next === undefined || meta === undefined) return;
    undoStack.push(items);
    undoMeta.push(meta);
    items = next;
    revision += 1;
  }

  return {
    reset() {
      items = [{ kind: "clip", id: "c0", inSeconds: 0, outSeconds: 60 }];
      revision = 0;
      undoStack.length = 0;
      redoStack.length = 0;
      undoMeta.length = 0;
      redoMeta.length = 0;
      nextSeq = 10;
    },
    get: () => view(),
    tuple: () => ({ sequenceId: "seq-1", revision, transcriptVersion: harness.viewVersion }),
    post(body: { op: Operation | { kind: "jump"; targetSeq: number }; expectedRevision: number }) {
      if (body.expectedRevision !== revision) {
        return { status: 409, body: { code: "stale-revision", revision } };
      }
      if (body.op.kind === "jump") {
        // One request: every undo or redo step, then the one final view.
        const jumpTarget = body.op.targetSeq;
        const rows = historyRows();
        const target = rows.find((row) => row.seq === jumpTarget);
        if (target === undefined) {
          return { status: 422, body: { code: "invalid-operation", message: "That edit is not in the history." } };
        }
        const cursor = rows.findIndex((row) => row.state === "current");
        const index = rows.indexOf(target);
        if (cursor === -1 || index === cursor) return { status: 200, body: view() };
        if (index > cursor) for (let step = 0; step < index - cursor; step += 1) stepUndo();
        else for (let step = 0; step < cursor - index; step += 1) stepRedo();
        return { status: 200, body: view() };
      }
      if (body.op.kind === "undo" || body.op.kind === "redo") {
        if ((body.op.kind === "undo" ? undoStack : redoStack).length === 0) {
          return { status: 422, body: { code: "nothing-to-undo", message: "Nothing to change." } };
        }
        if (body.op.kind === "undo") stepUndo();
        else stepRedo();
        return { status: 200, body: view() };
      }
      undoStack.push(items);
      redoStack.length = 0;
      redoMeta.length = 0;
      undoMeta.push({ seq: nextSeq, label: `Edit ${nextSeq}` });
      nextSeq += 3;
      const out = apply(state(), body.op, `flow-test-${revision}`);
      if (!out.ok) {
        undoStack.pop();
        undoMeta.pop();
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

/** Words with two fillers; word `n` starts at `n` seconds, so index 1 is at 0:01. */
const FILLER_TEXTS = ["so", "um", "today", "um", "end", "now"];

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
    harness.sequenceGets = 0;
    harness.viewVersion = 1;
    harness.cleanupVersion = null;
    harness.sequenceOverride = null;
    harness.holdNextCleanup = false;
    harness.heldCleanup = null;
    harness.holdNextOp = false;
    harness.heldOp = null;
    harness.transportFailNextOp = false;
    harness.postedOps = [];
    harness.afterOp = null;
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
          const posted = JSON.parse(String(init?.body)) as (typeof harness.postedOps)[number];
          harness.postedOps.push(posted);
          if (harness.transportFailNextOp) {
            harness.transportFailNextOp = false;
            throw new TypeError("Failed to fetch");
          }
          if (harness.holdNextOp) {
            harness.holdNextOp = false;
            await new Promise<void>((resolve) => {
              harness.heldOp = resolve;
            });
          }
          if (harness.refuseNextOp !== null) {
            const refusal = harness.refuseNextOp;
            harness.refuseNextOp = null;
            return reply(refusal.body, refusal.status);
          }
          const result = fakeServer.post(
            posted as unknown as Parameters<typeof fakeServer.post>[0],
          );
          if (result.status === 200) harness.afterOp?.();
          return reply(result.body, result.status);
        }
        if (url.startsWith("/api/sequence")) {
          harness.sequenceGets += 1;
          if (harness.sequenceOverride !== null) return harness.sequenceOverride();
          return reply(fakeServer.get());
        }
        if (url.startsWith("/api/cleanup/freeze")) {
          return reply({
            master: { masterDurationSeconds: 59.5, anchorWords: [{}, {}], fingerprint: "0123456789abcdef" },
          });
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
              harness.heldCleanup = (override) => resolve(reply(override ?? body));
            });
          }
          return reply(body);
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

  function historyRegion(): HTMLElement {
    return screen.getByRole("region", { name: "Undo history" });
  }

  function undoButton(): HTMLButtonElement {
    return within(historyRegion()).getByRole("button", { name: /^Undo/ }) as HTMLButtonElement;
  }

  function redoButton(): HTMLButtonElement {
    return within(historyRegion()).getByRole("button", { name: /^Redo/ }) as HTMLButtonElement;
  }

  function historyRows(): HTMLElement[] {
    return within(historyRegion()).queryAllByRole("listitem");
  }

  /** Opens the filler review once the card has loaded. */
  async function openFillerReview() {
    const review = await screen.findByRole("button", { name: /^review filler words$/i });
    fireEvent.click(review);
  }

  const UM_AT_1 = "Remove “um” at 0:01";

  function cleanupRegion(): HTMLElement {
    return screen.getByRole("region", { name: "Cleanup" });
  }

  function retryButton(): HTMLElement | null {
    return within(cleanupRegion()).queryByRole("button", { name: "Retry" });
  }

  function statusText(): string {
    return screen.getByRole("status").textContent ?? "";
  }

  function removeButton(count: number): HTMLButtonElement {
    return screen.getByRole("button", { name: `Remove ${count}` }) as HTMLButtonElement;
  }

  async function settle(ms = 60) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, ms));
    });
  }

  it("returns the list unchecked and shows no success after a refused removal", async () => {
    harness.texts = FILLER_TEXTS;
    harness.proposals = [proposal("p1", 1, 1)];
    await openEdit();
    await openFillerReview();
    fireEvent.click(screen.getByRole("checkbox", { name: UM_AT_1 }));
    expect((screen.getByRole("checkbox", { name: UM_AT_1 }) as HTMLInputElement).checked).toBe(true);

    const cleanupsBefore = harness.cleanupGets;
    harness.refuseNextOp = {
      status: 422,
      body: { code: "invalid-operation", message: "The cleanup targets changed." },
    };
    fireEvent.click(removeButton(1));

    await waitFor(() => expect(harness.cleanupGets).toBeGreaterThan(cleanupsBefore));
    await waitFor(() =>
      expect((screen.getByRole("checkbox", { name: UM_AT_1 }) as HTMLInputElement).checked).toBe(false),
    );
    expect(isRemoved("w1")).toBe(false);
    expect(statusText()).not.toMatch(/Removed \d+ words?/);
    expect(document.body.textContent).not.toContain("Save the transcript to keep it");
  });

  it("removes the checked rows as one cut and announces it only after the server accepts", async () => {
    harness.texts = FILLER_TEXTS;
    harness.proposals = [proposal("p1", 1, 1), proposal("p2", 3, 3)];
    harness.afterOp = () => {
      harness.proposals = [];
    };
    await openEdit();
    await openFillerReview();
    fireEvent.click(screen.getByRole("checkbox", { name: /^select all filler words$/i }));

    harness.holdNextOp = true;
    fireEvent.click(removeButton(2));
    await waitFor(() => expect(harness.postedOps).toHaveLength(1));

    // Nothing is announced and removal is locked while the request is open.
    expect(statusText()).not.toMatch(/Removed/);
    expect(removeButton(2).disabled).toBe(true);

    await act(async () => {
      harness.heldOp?.();
    });

    await waitFor(() => expect(statusText()).toContain("Removed 2 words"));
    expect(statusText()).not.toContain("Save the transcript");
    expect(isRemoved("w1")).toBe(true);
    expect(isRemoved("w3")).toBe(true);
    expect(harness.postedOps).toHaveLength(1);
    const posted = harness.postedOps[0]!;
    expect(posted.op).toMatchObject({
      kind: "cut",
      cleanup: { transcriptVersion: 1, proposalIds: ["p1", "p2"] },
    });
    expect(posted.op["card"]).toBeUndefined();
    expect(posted.op["targets"]).toEqual([
      { itemId: "c0", inSeconds: 0.45, outSeconds: 1.45 },
      { itemId: "c0", inSeconds: 2.45, outSeconds: 3.45 },
    ]);

    // One Undo puts every filler back.
    fireEvent.click(undoButton());
    await waitFor(() => expect(isRemoved("w1")).toBe(false));
    expect(isRemoved("w3")).toBe(false);
  });

  it("uses the singular for one removed word", async () => {
    harness.texts = FILLER_TEXTS;
    harness.proposals = [proposal("p1", 1, 1)];
    await openEdit();
    await openFillerReview();
    fireEvent.click(screen.getByRole("checkbox", { name: UM_AT_1 }));

    fireEvent.click(removeButton(1));

    await waitFor(() => expect(statusText()).toContain("Removed 1 word"));
    expect(statusText()).not.toContain("Removed 1 words");
  });

  it("clears the edit status after the Undo and Redo buttons, and a later edit announces again", async () => {
    harness.texts = FILLER_TEXTS;
    harness.proposals = [proposal("p1", 1, 1)];
    await openEdit();
    await openFillerReview();
    fireEvent.click(screen.getByRole("checkbox", { name: UM_AT_1 }));
    fireEvent.click(removeButton(1));
    await waitFor(() => expect(statusText()).toContain("Removed 1 word"));

    fireEvent.click(undoButton());
    await waitFor(() => expect(isRemoved("w1")).toBe(false));
    expect(statusText()).not.toContain("Removed 1 word");

    fireEvent.click(redoButton());
    await waitFor(() => expect(isRemoved("w1")).toBe(true));
    expect(statusText()).not.toContain("Removed 1 word");

    // A later edit shows its own message again.
    cutWord("w0");
    await waitFor(() => expect(statusText()).toContain("Removed 1 word"));
  });

  it("clears the edit status from the Undo and Redo shortcuts", async () => {
    harness.texts = FILLER_TEXTS;
    harness.proposals = [proposal("p1", 1, 1)];
    await openEdit();
    await openFillerReview();
    fireEvent.click(screen.getByRole("checkbox", { name: UM_AT_1 }));
    fireEvent.click(removeButton(1));
    await waitFor(() => expect(statusText()).toContain("Removed 1 word"));

    fireEvent.keyDown(window, { key: "z", ctrlKey: true });
    await waitFor(() => expect(isRemoved("w1")).toBe(false));
    expect(statusText()).not.toContain("Removed 1 word");

    fireEvent.keyDown(window, { key: "z", ctrlKey: true, shiftKey: true });
    await waitFor(() => expect(isRemoved("w1")).toBe(true));
    expect(statusText()).not.toContain("Removed 1 word");
  });

  it("clears the edit status when a history row is clicked", async () => {
    harness.texts = FILLER_TEXTS;
    harness.proposals = [proposal("p1", 1, 1)];
    await openEdit();
    await openFillerReview();
    fireEvent.click(screen.getByRole("checkbox", { name: UM_AT_1 }));
    fireEvent.click(removeButton(1));
    await waitFor(() => expect(statusText()).toContain("Removed 1 word"));

    cutWord("w0");
    await waitFor(() => expect(isRemoved("w0")).toBe(true));
    expect(statusText()).toContain("Removed 1 word");

    const rows = historyRows();
    expect(rows).toHaveLength(2);
    // The second row is the cleanup removal; the cut above is newer.
    fireEvent.click(within(rows[1]!).getByRole("button"));

    await waitFor(() => expect(isRemoved("w0")).toBe(false));
    expect(statusText()).not.toContain("Removed 1 word");
  });

  it("keeps the changed-row message of a refused history jump", async () => {
    harness.texts = FILLER_TEXTS;
    harness.proposals = [proposal("p1", 1, 1)];
    await openEdit();
    await openFillerReview();
    fireEvent.click(screen.getByRole("checkbox", { name: UM_AT_1 }));
    fireEvent.click(removeButton(1));
    await waitFor(() => expect(statusText()).toContain("Removed 1 word"));
    cutWord("w0");
    await waitFor(() => expect(isRemoved("w0")).toBe(true));

    harness.refuseNextOp = { status: 409, body: { code: "stale-revision", revision: 5 } };
    fireEvent.click(within(historyRows()[1]!).getByRole("button"));

    await waitFor(() => expect(statusText()).toContain("The project changed in another window."));
    expect(statusText()).toContain("Could not move to that edit");
  });

  it("never reapplies a reviewed cut after a conflict", async () => {
    harness.texts = FILLER_TEXTS;
    harness.proposals = [proposal("p1", 1, 1)];
    await openEdit();
    await openFillerReview();
    fireEvent.click(screen.getByRole("checkbox", { name: UM_AT_1 }));
    const cleanupsBefore = harness.cleanupGets;
    harness.refuseNextOp = { status: 409, body: { code: "stale-revision", revision: 5 } };

    fireEvent.click(removeButton(1));

    await waitFor(() => expect(harness.cleanupGets).toBeGreaterThan(cleanupsBefore));
    await waitFor(() =>
      expect((screen.getByRole("checkbox", { name: UM_AT_1 }) as HTMLInputElement).checked).toBe(false),
    );
    await settle();
    expect(harness.postedOps).toHaveLength(1);
    expect(isRemoved("w1")).toBe(false);
    expect(statusText()).not.toMatch(/Removed/);
  });

  it("retries a lost answer with the identical request and removes once", async () => {
    harness.texts = FILLER_TEXTS;
    harness.proposals = [proposal("p1", 1, 1)];
    harness.afterOp = () => {
      harness.proposals = [];
    };
    await openEdit();
    await openFillerReview();
    fireEvent.click(screen.getByRole("checkbox", { name: UM_AT_1 }));
    harness.transportFailNextOp = true;

    fireEvent.click(removeButton(1));

    await waitFor(() => expect(harness.postedOps).toHaveLength(2));
    expect(harness.postedOps[1]).toEqual(harness.postedOps[0]);
    await waitFor(() => expect(statusText()).toContain("Removed 1 word"));
    expect(isRemoved("w1")).toBe(true);
    expect(harness.postedOps).toHaveLength(2);
  });

  it("ignores a stale proposal response without reloading the view", async () => {
    harness.texts = FILLER_TEXTS;
    harness.proposals = [proposal("p1", 1, 1)];
    await openEdit();
    await screen.findByRole("heading", { name: "Filler Words · 1 Found" });

    // The read for revision 1 stays open while revision 2 is acknowledged.
    harness.holdNextCleanup = true;
    cutWord("w4");
    await waitFor(() => expect(isRemoved("w4")).toBe(true));
    await waitFor(() => expect(harness.heldCleanup).not.toBeNull());
    harness.proposals = [];
    cutWord("w5");
    await waitFor(() => expect(isRemoved("w5")).toBe(true));
    await waitFor(() =>
      expect(screen.queryByRole("heading", { name: /Filler Words/ })).toBeNull(),
    );
    const sequenceBefore = harness.sequenceGets;

    await act(async () => {
      harness.heldCleanup?.({
        sequenceId: "seq-1",
        revision: 1,
        transcriptVersion: 1,
        proposals: [proposal("p1", 1, 1)],
        audioFixes: [],
      });
    });
    await settle();

    expect(screen.queryByRole("heading", { name: /Filler Words/ })).toBeNull();
    expect(harness.sequenceGets).toBe(sequenceBefore);
  });

  it("reloads once and fetches once after a mismatched read, then shows the review", async () => {
    harness.texts = FILLER_TEXTS;
    harness.proposals = [proposal("p1", 1, 1)];
    const fetchMock = vi.mocked(globalThis.fetch);
    const original = fetchMock.getMockImplementation()!;
    let served = false;
    let sequenceAtMismatch = -1;
    let cleanupAtMismatch = -1;
    fetchMock.mockImplementation(async (input, init) => {
      if (String(input).startsWith("/api/cleanup") && !served) {
        served = true;
        // The server already holds transcript version 2; the local view still holds 1.
        harness.cleanupGets += 1;
        sequenceAtMismatch = harness.sequenceGets;
        cleanupAtMismatch = harness.cleanupGets;
        harness.viewVersion = 2;
        return reply({
          sequenceId: "seq-1",
          revision: 0,
          transcriptVersion: 2,
          proposals: harness.proposals,
          audioFixes: [],
        });
      }
      return original(input, init);
    });

    await openEdit();

    await screen.findByRole("heading", { name: "Filler Words · 1 Found" });
    await settle();
    expect(served).toBe(true);
    expect(harness.sequenceGets - sequenceAtMismatch).toBe(1);
    expect(harness.cleanupGets - cleanupAtMismatch).toBe(1);
    expect(retryButton()).toBeNull();
  });

  it("shows Retry after a repeated mismatch and restores the review when Retry succeeds", async () => {
    harness.texts = FILLER_TEXTS;
    harness.proposals = [proposal("p1", 1, 1)];
    harness.cleanupVersion = 9;
    await openEdit();

    await waitFor(() => expect(retryButton()).not.toBeNull());
    expect(within(cleanupRegion()).getByText("The transcript changed. Refresh Cleanup.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^review filler words$/i })).toBeNull();
    await settle();
    const sequenceBefore = harness.sequenceGets;
    const cleanupBefore = harness.cleanupGets;
    await settle(120);
    // The recovery ran once and stopped.
    expect(harness.sequenceGets).toBe(sequenceBefore);
    expect(harness.cleanupGets).toBe(cleanupBefore);

    harness.cleanupVersion = null;
    fireEvent.click(retryButton() as HTMLElement);

    await screen.findByRole("heading", { name: "Filler Words · 1 Found" });
    expect(retryButton()).toBeNull();
    expect(harness.sequenceGets).toBe(sequenceBefore + 1);
    expect(harness.cleanupGets).toBe(cleanupBefore + 1);
  });

  it("shows Retry for a failed read only, and Retry restores the review", async () => {
    harness.texts = FILLER_TEXTS;
    harness.proposals = [proposal("p1", 1, 1)];
    harness.cleanupVersion = 9;
    await openEdit();
    await waitFor(() => expect(retryButton()).not.toBeNull());

    // The reload answer is lost: the failed read keeps the last view and offers Retry.
    harness.cleanupVersion = null;
    harness.sequenceOverride = () => reply({ error: "disk error" }, 500);
    fireEvent.click(retryButton() as HTMLElement);
    await settle();
    expect(retryButton()).not.toBeNull();
    expect(wordIds()).toEqual(FILLER_TEXTS.map((_text, index) => `w${index}`));

    harness.sequenceOverride = null;
    fireEvent.click(retryButton() as HTMLElement);

    await screen.findByRole("heading", { name: "Filler Words · 1 Found" });
    expect(retryButton()).toBeNull();
  });

  it("clears the review without a Retry when the transcript is absent", async () => {
    harness.texts = FILLER_TEXTS;
    harness.proposals = [proposal("p1", 1, 1)];
    harness.holdNextCleanup = true;
    await openEdit();
    await waitFor(() => expect(harness.heldCleanup).not.toBeNull());

    // The reload for Cleanup finds a project without a transcript.
    harness.sequenceOverride = () =>
      reply({
        sequenceId: null,
        sourceId: null,
        revision: 0,
        items: [],
        paragraphBreaks: [],
        projection: [],
        transcriptVersion: null,
        undo: null,
        redo: null,
        sourceWarning: null,
      });
    const sequenceBefore = harness.sequenceGets;
    await act(async () => {
      harness.heldCleanup?.({
        sequenceId: "seq-1",
        revision: 0,
        transcriptVersion: 9,
        proposals: [proposal("p1", 1, 1)],
        audioFixes: [],
      });
    });
    await waitFor(() => expect(harness.sequenceGets).toBeGreaterThan(sequenceBefore));
    await settle(120);

    expect(retryButton()).toBeNull();
    expect(screen.queryByRole("heading", { name: /Filler Words/ })).toBeNull();
    expect(screen.queryByText("The transcript changed. Refresh Cleanup.")).toBeNull();
  });

  it("waits for a queued edit before it reloads for a mismatched read", async () => {
    harness.texts = FILLER_TEXTS;
    harness.proposals = [proposal("p1", 1, 1)];
    harness.holdNextCleanup = true;
    await openEdit();
    await waitFor(() => expect(harness.heldCleanup).not.toBeNull());

    harness.holdNextOp = true;
    cutWord("w5");
    await waitFor(() => expect(harness.postedOps).toHaveLength(1));
    const sequenceBefore = harness.sequenceGets;

    await act(async () => {
      harness.heldCleanup?.({
        sequenceId: "seq-1",
        revision: 0,
        transcriptVersion: 2,
        proposals: [proposal("p1", 1, 1)],
        audioFixes: [],
      });
    });
    await settle();

    // The edit is still in flight, so no reload for Cleanup has started.
    expect(harness.sequenceGets).toBe(sequenceBefore);

    await act(async () => {
      harness.heldOp?.();
    });
    await waitFor(() => expect(isRemoved("w5")).toBe(true));
    await settle(120);
    expect(harness.postedOps).toHaveLength(1);
  });

  it("lists labelled history rows, newest first, and jumps to the third entry in one request", async () => {
    await openEdit();
    cutWord("w0");
    await waitFor(() => expect(isRemoved("w0")).toBe(true));
    cutWord("w1");
    await waitFor(() => expect(isRemoved("w1")).toBe(true));
    cutWord("w2");
    await waitFor(() => expect(isRemoved("w2")).toBe(true));
    await waitFor(() => expect(historyRows()).toHaveLength(3));
    expect(historyRows().map((row) => row.getAttribute("data-state"))).toEqual(["current", "past", "past"]);
    const postsBefore = harness.postedOps.length;

    fireEvent.click(within(historyRows()[2]!).getByRole("button"));

    await waitFor(() => expect(isRemoved("w2")).toBe(false));
    expect(isRemoved("w1")).toBe(false);
    expect(isRemoved("w0")).toBe(true);
    expect(harness.postedOps).toHaveLength(postsBefore + 1);
    expect(harness.postedOps.at(-1)?.op).toMatchObject({ kind: "jump" });
    await waitFor(() => expect(historyRows().map((row) => row.getAttribute("data-state"))).toEqual(["redo", "redo", "current"]));
    const current = within(historyRows()[2]!).getByRole("button") as HTMLButtonElement;
    expect(current.disabled).toBe(true);
    await waitFor(() => expect(document.activeElement).toBe(transcript()));
  });

  it("keeps ordinary Undo and Redo as single steps beside a jump", async () => {
    await openEdit();
    cutWord("w0");
    await waitFor(() => expect(isRemoved("w0")).toBe(true));
    cutWord("w1");
    await waitFor(() => expect(isRemoved("w1")).toBe(true));

    fireEvent.click(undoButton());
    await waitFor(() => expect(isRemoved("w1")).toBe(false));
    expect(isRemoved("w0")).toBe(true);
    expect(harness.postedOps.at(-1)?.op).toMatchObject({ kind: "undo" });

    fireEvent.click(within(historyRegion()).getByRole("button", { name: /^Redo/ }));
    await waitFor(() => expect(isRemoved("w1")).toBe(true));
    expect(harness.postedOps.at(-1)?.op).toMatchObject({ kind: "redo" });
  });

  it("never sends a request for the current entry", async () => {
    await openEdit();
    cutWord("w0");
    await waitFor(() => expect(isRemoved("w0")).toBe(true));
    await waitFor(() => expect(historyRows()).toHaveLength(1));
    const posts = harness.postedOps.length;

    fireEvent.click(within(historyRows()[0]!).getByRole("button"));
    await settle();

    expect(harness.postedOps).toHaveLength(posts);
  });

  it("refreshes the history and asks for a fresh choice after a stale jump", async () => {
    await openEdit();
    cutWord("w0");
    await waitFor(() => expect(isRemoved("w0")).toBe(true));
    cutWord("w1");
    await waitFor(() => expect(isRemoved("w1")).toBe(true));
    await waitFor(() => expect(historyRows()).toHaveLength(2));
    harness.refuseNextOp = { status: 409, body: { code: "stale-revision", revision: 99 } };
    const posts = harness.postedOps.length;

    fireEvent.click(within(historyRows()[1]!).getByRole("button"));
    await settle(120);

    expect(harness.postedOps).toHaveLength(posts + 1);
    expect(isRemoved("w0")).toBe(true);
    expect(isRemoved("w1")).toBe(true);
    expect(historyRows()).toHaveLength(2);
  });

  it("shows Freeze Master only in the collapsed Advanced section and its result as text there", async () => {
    await openEdit();

    const summary = screen.getByText("Advanced", { selector: "summary" });
    const details = summary.closest("details") as HTMLDetailsElement;
    expect(details.open).toBe(false);
    expect(within(cleanupRegion()).queryByRole("button", { name: /freeze master/i })).toBeNull();

    details.open = true;
    fireEvent.click(within(details).getByRole("button", { name: "Freeze Master" }));

    await waitFor(() =>
      expect(within(details).getByText("Frozen master: 59.50s · 2 anchors · 01234567")).toBeTruthy(),
    );
    expect(statusText()).toContain("Frozen master: 59.50s");
  });

  it("shows no sentence that tells the user to save the transcript", async () => {
    await openEdit();
    cutWord("w0");
    await waitFor(() => expect(isRemoved("w0")).toBe(true));

    expect(document.body.textContent).not.toContain("Save the transcript to keep it");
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
