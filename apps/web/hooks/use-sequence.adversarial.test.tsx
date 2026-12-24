// @vitest-environment jsdom
// Adversarial tests for the Phase 1 acknowledged view (spec FR1: "useSequence
// exposes projection: readonly ProjectedWord[] and editSummary: EditTotals |
// null from the same acknowledged snapshot as document." and FR2: "Show the
// summary with a transcript. Update it after each acknowledged edit, undo,
// redo and reload.").
//
// The totals and the projection must follow the server acknowledgement. A
// pending edit must not move them.
import { act, renderHook, waitFor } from "@testing-library/react";
import type { SequenceView } from "@verbal/core/project-db";
import {
  apply,
  createSequence,
  project as projectSequence,
  resolveCut,
  type SequenceState,
  type SourceWord,
} from "@verbal/sequence";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  getSequence,
  postSequenceOperation,
  type SequenceOperationResult,
} from "../lib/api-client";
import { useSequence } from "./use-sequence";

vi.mock("../lib/api-client", () => ({
  getSequence: vi.fn(),
  postSequenceOperation: vi.fn(),
}));

const getMock = vi.mocked(getSequence);
const postMock = vi.mocked(postSequenceOperation);

const ENGLISH: SourceWord[] = [
  { id: "a", text: "alpha", start: 0, end: 0.4 },
  { id: "b", text: "bravo", start: 0.5, end: 0.9 },
  { id: "c", text: "charlie", start: 1, end: 1.4 },
];

const DURATION = 5;

type TestView = SequenceView & { sourceWarning: string | null };

function stateFor(): SequenceState {
  return {
    ...createSequence("seq-1", "src-1", DURATION),
    items: [{ kind: "clip", id: "c0", inSeconds: 0, outSeconds: DURATION }],
  };
}

function viewFor(state: SequenceState, revision: number): TestView {
  return {
    sequenceId: state.sequenceId,
    sourceId: state.sourceId,
    revision,
    items: state.items.map((item) => ({ ...item })),
    paragraphBreaks: [...state.paragraphBreaks],
    projection: projectSequence(state, ENGLISH.map((word) => ({ ...word }))),
    transcriptVersion: 1,
    undo: null,
    redo: null,
    history: [],
    sourceWarning: null,
  };
}

/** The view after one cut of the words with the given ids. */
function applyCut(view: TestView, ids: string[]): TestView {
  const state: SequenceState = {
    sequenceId: view.sequenceId ?? "seq-1",
    sourceId: view.sourceId ?? "src-1",
    sourceDurationSeconds: DURATION,
    items: view.items.map((item) => ({ ...item })),
    paragraphBreaks: [...view.paragraphBreaks],
  };
  const projection = projectSequence(state, ENGLISH.map((word) => ({ ...word })));
  const keys = projection
    .filter((entry) => entry.state === "kept" && ids.includes(entry.wordId))
    .map((entry) => entry.key);
  const targets = resolveCut(state, projection, ENGLISH.map((word) => ({ ...word })), keys);
  if (!Array.isArray(targets)) throw new Error("the cut did not resolve");
  const out = apply(state, { kind: "cut", targets }, "adversarial-cut");
  if (!out.ok) throw new Error(out.message);
  const next = { ...state, items: out.state.items };
  return {
    ...view,
    revision: view.revision + 1,
    items: next.items,
    projection: projectSequence(next, ENGLISH.map((word) => ({ ...word }))),
  };
}

/** A promise the test opens and closes by hand. */
function gate(): { promise: Promise<SequenceOperationResult>; open: (value: SequenceOperationResult) => void } {
  let open!: (value: SequenceOperationResult) => void;
  const promise = new Promise<SequenceOperationResult>((resolve) => {
    open = resolve;
  });
  return { promise, open };
}

describe("useSequence totals", () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it("keeps the totals and the projection at the acknowledged view while an edit waits", async () => {
    const initial = viewFor(stateFor(), 0);
    getMock.mockResolvedValueOnce(initial);

    const { result } = renderHook(() => useSequence("/p"));
    await waitFor(() => expect(result.current.document).not.toBeNull());
    expect(result.current.editSummary).toEqual({ cuts: 0, removedSeconds: 0, keptSeconds: 5 });
    expect(result.current.projection.every((entry) => entry.state === "kept")).toBe(true);

    const cut = applyCut(initial, ["a"]);
    const answer = gate();
    postMock.mockReturnValueOnce(answer.promise);

    act(() => result.current.removeRange(0, 0));
    await waitFor(() => expect(postMock).toHaveBeenCalledTimes(1));

    // The request is in flight: nothing of the pending cut is on screen.
    expect(result.current.editSummary).toEqual({ cuts: 0, removedSeconds: 0, keptSeconds: 5 });
    expect(result.current.projection.every((entry) => entry.state === "kept")).toBe(true);
    expect(result.current.document?.removedWordIds).toEqual([]);

    answer.open({ ok: true, view: cut });
    await waitFor(() => expect(result.current.editSummary?.cuts).toBe(1));
    expect(result.current.projection.some((entry) => entry.state === "removed")).toBe(true);
    expect(result.current.document?.removedWordIds).toEqual(["a"]);
  });

  it("shows the totals of the first acknowledgement while the second edit waits", async () => {
    const initial = viewFor(stateFor(), 0);
    getMock.mockResolvedValueOnce(initial);

    const { result } = renderHook(() => useSequence("/p"));
    await waitFor(() => expect(result.current.document).not.toBeNull());

    const first = applyCut(initial, ["a"]);
    // The second cut takes a word that is not next to the first one, so the
    // two removed ranges are two runs and not one.
    const second = applyCut(first, ["c"]);
    const answer = gate();
    postMock.mockResolvedValueOnce({ ok: true, view: first });
    postMock.mockReturnValueOnce(answer.promise);

    act(() => result.current.removeRange(0, 0));
    act(() => result.current.removeRange(2, 2));
    await waitFor(() => expect(postMock).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(result.current.editSummary?.cuts).toBe(1));

    // The second edit is in flight: the totals hold the first acknowledgement.
    expect(result.current.editSummary?.cuts).toBe(1);
    expect(result.current.projection.filter((entry) => entry.state === "removed")).toHaveLength(1);

    answer.open({ ok: true, view: second });
    await waitFor(() => expect(result.current.editSummary?.cuts).toBe(2));
    expect(result.current.projection.filter((entry) => entry.state === "removed")).toHaveLength(2);
  });

  it("follows the totals of a reloaded view", async () => {
    const initial = viewFor(stateFor(), 0);
    getMock.mockResolvedValueOnce(initial);

    const { result } = renderHook(() => useSequence("/p"));
    await waitFor(() => expect(result.current.document).not.toBeNull());
    expect(result.current.editSummary?.cuts).toBe(0);

    const cut = applyCut(initial, ["c"]);
    getMock.mockResolvedValueOnce({ ...cut, revision: 9 });

    await act(async () => {
      await result.current.reload();
    });
    expect(result.current.document?.removedWordIds).toEqual(["c"]);
    expect(result.current.editSummary?.cuts).toBe(1);
    expect(result.current.projection.some((entry) => entry.state === "removed")).toBe(true);
  });

  it("restores the totals after an undo", async () => {
    const initial = viewFor(stateFor(), 0);
    getMock.mockResolvedValueOnce(initial);

    const { result } = renderHook(() => useSequence("/p"));
    await waitFor(() => expect(result.current.document).not.toBeNull());

    const cut = applyCut(initial, ["a"]);
    postMock.mockResolvedValueOnce({
      ok: true,
      view: { ...cut, undo: { label: "Deleted “alpha”" } },
    });

    act(() => result.current.removeRange(0, 0));
    await waitFor(() => expect(result.current.editSummary?.cuts).toBe(1));
    expect(result.current.canUndo).toBe(true);

    // The undo response carries the view before the cut.
    postMock.mockResolvedValueOnce({ ok: true, view: { ...initial, revision: 5 } });
    act(() => result.current.undo());
    await waitFor(() => expect(result.current.editSummary?.cuts).toBe(0));
    expect(result.current.editSummary?.removedSeconds).toBe(0);
    expect(result.current.projection.every((entry) => entry.state === "kept")).toBe(true);
  });

  it("exposes the projection and the totals from one snapshot", async () => {
    const initial = viewFor(stateFor(), 0);
    getMock.mockResolvedValueOnce(initial);

    const { result } = renderHook(() => useSequence("/p"));
    await waitFor(() => expect(result.current.document).not.toBeNull());

    const cut = applyCut(initial, ["a"]);
    postMock.mockResolvedValueOnce({ ok: true, view: cut });

    act(() => result.current.removeRange(0, 0));
    await waitFor(() => expect(result.current.editSummary?.cuts).toBe(1));

    const totals = result.current.editSummary;
    const projection = result.current.projection;
    const document = result.current.document;
    expect(totals).not.toBeNull();
    expect(document).not.toBeNull();
    // One snapshot: the removed word of the projection is the removed word of
    // the document, and the removed time covers it.
    const removed = projection.filter((entry) => entry.state === "removed");
    expect(removed).toHaveLength(document?.removedWordIds.length ?? 0);
    expect(totals?.removedSeconds).toBeGreaterThanOrEqual(removed[0]!.end - removed[0]!.start);
    expect(totals?.keptSeconds).toBe(5 - (totals?.removedSeconds ?? 0));
  });
});
