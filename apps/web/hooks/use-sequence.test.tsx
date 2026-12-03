// @vitest-environment jsdom
// The Edit view sends operations: intents queue in order, resolve against the
// newest acknowledged view just before each send, and the save dot follows.
import { act, renderHook, waitFor } from "@testing-library/react";
import type { SequenceView } from "@verbal/core/project-db";
import {
  gapPointAfterWord,
  project as projectSequence,
  createSequence,
  type SequenceState,
  type SourceWord,
  type Target,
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

const THAI: SourceWord[] = [
  { id: "t1", text: "สวัสดี", start: 0, end: 0.4 },
  { id: "t2", text: "ครับ", start: 0.5, end: 0.9 },
];

const DURATION = 5;

function stateFor(): SequenceState {
  return { ...createSequence("seq-1", "src-1", DURATION), items: [{ kind: "clip", id: "c0", inSeconds: 0, outSeconds: DURATION }] };
}

function viewFor(
  state: SequenceState,
  words: SourceWord[],
  revision: number,
  undo: { label: string } | null = null,
  redo: { label: string } | null = null,
): SequenceView & { sourceWarning: string | null } {
  const projection = projectSequence(
    state,
    words.map((word) => ({ ...word })),
  );
  return {
    sequenceId: state.sequenceId,
    sourceId: state.sourceId,
    revision,
    items: state.items.map((item) => ({ ...item })),
    paragraphBreaks: [...state.paragraphBreaks],
    projection,
    transcriptVersion: 1,
    undo,
    redo,
    sourceWarning: null,
  };
}

describe("useSequence", () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it("loads the view and derives the document, labels and save state", async () => {
    const state = stateFor();
    getMock.mockResolvedValueOnce(viewFor(state, ENGLISH, 3, { label: 'cut "bravo"' }, null));

    const { result } = renderHook(() => useSequence("/p"));
    expect(result.current.document).toBeNull();

    await waitFor(() => expect(result.current.document).not.toBeNull());
    expect(result.current.document?.words.map((word) => word.id)).toEqual(["a", "b", "c"]);
    expect(result.current.canUndo).toBe(true);
    expect(result.current.canRedo).toBe(false);
    expect(result.current.undoLabel).toBe('cut "bravo"');
    expect(result.current.redoLabel).toBeNull();
    expect(result.current.dirty).toBe(false);
    expect(result.current.saveState).toBe("saved");
    expect(result.current.saveMessage).toBeNull();
    expect(result.current.sourceWarning).toBeNull();
  });

  it("sends one cut operation per intent and adopts each revision", async () => {
    const initial = stateFor();
    getMock.mockResolvedValueOnce(viewFor(initial, ENGLISH, 0));

    const { result } = renderHook(() => useSequence("/p"));
    await waitFor(() => expect(result.current.document).not.toBeNull());

    const first = viewFor(initial, ENGLISH, 0);
    const cut = applyCut(first, ENGLISH, ["a"]);
    postMock.mockResolvedValueOnce({ ok: true, view: cut.next });

    act(() => result.current.removeRange(0, 0));
    expect(result.current.dirty).toBe(true);
    expect(result.current.saveState).toBe("saving");

    await waitFor(() => expect(postMock).toHaveBeenCalledTimes(1));
    expect(postMock.mock.calls[0]?.[0]).toMatchObject({
      root: "/p",
      sequenceId: "seq-1",
      expectedRevision: 0,
      op: { kind: "cut", targets: [{ itemId: "c0", inSeconds: 0, outSeconds: 0.45 }] },
    });
    expect(typeof postMock.mock.calls[0]?.[0].opId).toBe("string");

    await waitFor(() => expect(result.current.dirty).toBe(false));
    expect(result.current.saveState).toBe("saved");
    expect(result.current.document?.removedWordIds).toEqual(["a"]);
  });

  it("sends queued intents in order with the newest revision", async () => {
    const initial = stateFor();
    getMock.mockResolvedValueOnce(viewFor(initial, ENGLISH, 0));

    const { result } = renderHook(() => useSequence("/p"));
    await waitFor(() => expect(result.current.document).not.toBeNull());

    const afterFirst = applyCut(viewFor(initial, ENGLISH, 0), ENGLISH, ["a"]).next;
    const afterSecond = applyCut(afterFirst, ENGLISH, ["b"]).next;
    postMock
      .mockResolvedValueOnce({ ok: true, view: afterFirst })
      .mockResolvedValueOnce({ ok: true, view: afterSecond });

    act(() => {
      result.current.removeRange(0, 0);
      result.current.removeRange(1, 1);
    });

    await waitFor(() => expect(postMock).toHaveBeenCalledTimes(2));
    const [first, second] = postMock.mock.calls.map((call) => call[0]);
    expect(first?.expectedRevision).toBe(0);
    expect(second?.expectedRevision).toBe(1);
    expect(first?.op).toMatchObject({ kind: "cut" });
    expect(second?.op).toMatchObject({ kind: "cut" });

    await waitFor(() => expect(result.current.dirty).toBe(false));
    expect(result.current.document?.removedWordIds).toEqual(["a", "b"]);
  });

  it("re-resolves the second intent after the first op changed the items", async () => {
    const initial = stateFor();
    getMock.mockResolvedValueOnce(viewFor(initial, ENGLISH, 0));

    const { result } = renderHook(() => useSequence("/p"));
    await waitFor(() => expect(result.current.document).not.toBeNull());

    // Both intents queue against revision 0, where every key names clip c0.
    // The first cut splits c0, so the second intent must resolve against the
    // new clip pieces instead of dropping its word as stale.
    const afterFirst = applyCut(viewFor(initial, ENGLISH, 0), ENGLISH, ["a"]).next;
    const afterSecond = applyCut(afterFirst, ENGLISH, ["b"]).next;
    postMock
      .mockResolvedValueOnce({ ok: true, view: afterFirst })
      .mockResolvedValueOnce({ ok: true, view: afterSecond });

    act(() => {
      result.current.removeRange(0, 0);
      result.current.removeRange(1, 1);
    });

    await waitFor(() => expect(postMock).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(result.current.dirty).toBe(false));
    expect(result.current.saveState).toBe("saved");
    expect(result.current.saveMessage).toBeNull();
    expect(result.current.document?.removedWordIds).toEqual(["a", "b"]);
  });

  it("reloads and retries once after a 409, then drops with a named message", async () => {
    const initial = stateFor();
    getMock.mockResolvedValueOnce(viewFor(initial, ENGLISH, 0));

    const { result } = renderHook(() => useSequence("/p"));
    await waitFor(() => expect(result.current.document).not.toBeNull());

    const fresh = applyCut(viewFor(initial, ENGLISH, 0), ENGLISH, ["c"]).next;
    postMock.mockResolvedValueOnce({ ok: false, status: 409, code: "stale-revision", revision: 1 });
    getMock.mockResolvedValueOnce({ ...fresh, revision: 1 });
    postMock.mockResolvedValueOnce({ ok: false, status: 409, code: "stale-revision", revision: 1 });

    act(() => result.current.removeRange(1, 1));

    await waitFor(() => expect(postMock).toHaveBeenCalledTimes(2));
    // Both sends carried the same intent, re-resolved against the new view.
    expect(postMock.mock.calls[0]?.[0].expectedRevision).toBe(0);
    expect(postMock.mock.calls[1]?.[0].expectedRevision).toBe(1);
    // The retry gets a new opId, because the first request was refused.
    expect(postMock.mock.calls[1]?.[0].opId).not.toBe(postMock.mock.calls[0]?.[0].opId);
    await waitFor(() => expect(result.current.saveState).toBe("error"));
    expect(getMock).toHaveBeenCalledTimes(3);
    expect(result.current.saveMessage).toContain("Could not cut");
    expect(result.current.saveMessage).toContain("bravo");
    expect(result.current.dirty).toBe(false);
  });

  it("drops a refused intent with a named message and keeps the queue moving", async () => {
    const initial = stateFor();
    getMock.mockResolvedValueOnce(viewFor(initial, ENGLISH, 0));

    const { result } = renderHook(() => useSequence("/p"));
    await waitFor(() => expect(result.current.document).not.toBeNull());

    const afterSecond = applyCut(viewFor(initial, ENGLISH, 0), ENGLISH, ["b"]).next;
    // The refusal reloads the current revision before the queue moves on.
    getMock.mockResolvedValueOnce(viewFor(initial, ENGLISH, 0));
    postMock
      .mockResolvedValueOnce({ ok: false, status: 422, code: "invalid-operation", message: "Gone." })
      .mockResolvedValueOnce({ ok: true, view: afterSecond });

    act(() => {
      result.current.removeRange(0, 0);
      result.current.removeRange(1, 1);
    });

    await waitFor(() => expect(postMock).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(result.current.dirty).toBe(false));
    // S5-05: the failure message stays after a later success, until a user action.
    expect(result.current.saveState).toBe("error");
    expect(result.current.saveMessage).toContain("Could not cut");
    expect(result.current.saveMessage).toContain("Gone.");
    expect(getMock).toHaveBeenCalledTimes(2);
    // The refused cut is dropped; the queued cut still applies.
    expect(result.current.document?.removedWordIds).toEqual(["b"]);
  });

  it("drops an intent whose words left the view and names the edit", async () => {
    const initial = stateFor();
    getMock.mockResolvedValueOnce(viewFor(initial, ENGLISH, 0));

    const { result } = renderHook(() => useSequence("/p"));
    await waitFor(() => expect(result.current.document).not.toBeNull());

    // A fresh transcript version without "bravo" arrives before the send.
    const changed = viewFor(initial, ENGLISH.filter((word) => word.id !== "b"), 1);
    postMock.mockImplementationOnce(async () => {
      getMock.mockResolvedValueOnce(changed);
      return { ok: false, status: 409, code: "stale-revision", revision: 1 };
    });
    postMock.mockResolvedValueOnce({ ok: true, view: changed });

    act(() => result.current.removeRange(1, 1));

    await waitFor(() => expect(result.current.saveState).toBe("error"));
    expect(result.current.saveMessage).toContain("Could not cut");
    expect(result.current.saveMessage).toContain("bravo");
    expect(postMock).toHaveBeenCalledTimes(1);
  });

  it("sends undo and redo and reports labels", async () => {
    const initial = stateFor();
    getMock.mockResolvedValueOnce(
      viewFor(initial, ENGLISH, 2, { label: 'cut "bravo"' }, { label: 'cut "alpha"' }),
    );

    const { result } = renderHook(() => useSequence("/p"));
    await waitFor(() => expect(result.current.document).not.toBeNull());
    expect(result.current.canUndo).toBe(true);
    expect(result.current.canRedo).toBe(true);

    const undone = applyCut(viewFor(initial, ENGLISH, 2), ENGLISH, ["a"]).next;
    postMock.mockResolvedValueOnce({ ok: true, view: { ...undone, revision: 3, undo: null, redo: null } });

    act(() => result.current.undo());
    await waitFor(() => expect(postMock).toHaveBeenCalledTimes(1));
    expect(postMock.mock.calls[0]?.[0].op).toEqual({ kind: "undo" });
    await waitFor(() => expect(result.current.canUndo).toBe(false));
  });

  it("cuts and restores Thai words through the real pipeline", async () => {
    const initial = stateFor();
    getMock.mockResolvedValueOnce(viewFor(initial, THAI, 0));

    const { result } = renderHook(() => useSequence("/p"));
    await waitFor(() => expect(result.current.document).not.toBeNull());

    const cut = applyCut(viewFor(initial, THAI, 0), THAI, ["t1"]);
    const restored = applyRestore(cut.next, THAI, ["t1"]);
    postMock
      .mockResolvedValueOnce({ ok: true, view: cut.next })
      .mockResolvedValueOnce({ ok: true, view: restored.next });

    act(() => result.current.removeRange(0, 0));
    await waitFor(() => expect(result.current.document?.removedWordIds).toEqual(["t1"]));

    act(() => result.current.restore(0, 0));
    await waitFor(() => expect(postMock).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(result.current.document?.removedWordIds).toEqual([]));
  });

  it("inserts silence after a word and splits at a word start", async () => {
    const initial = stateFor();
    getMock.mockResolvedValueOnce(viewFor(initial, ENGLISH, 0));

    const { result } = renderHook(() => useSequence("/p"));
    await waitFor(() => expect(result.current.document).not.toBeNull());

    const silenced = applyGap(viewFor(initial, ENGLISH, 0), "b");
    const split = applySplit(silenced.next);
    postMock
      .mockResolvedValueOnce({ ok: true, view: silenced.next })
      .mockResolvedValueOnce({ ok: true, view: split.next });

    act(() => result.current.insertSilence("b", 1.5));
    await waitFor(() => expect(postMock).toHaveBeenCalledTimes(1));
    expect(postMock.mock.calls[0]?.[0].op).toMatchObject({ kind: "insertGap", seconds: 1.5 });
    await waitFor(() =>
      expect(result.current.document?.silences).toEqual([{ afterWordId: "b", seconds: 1.5 }]),
    );

    act(() => result.current.splitSegment("c"));
    await waitFor(() => expect(postMock).toHaveBeenCalledTimes(2));
    expect(postMock.mock.calls[1]?.[0].op).toEqual({
      kind: "setParagraphBreak",
      atSeconds: 1,
      on: true,
    });
  });

  it("reloads the view on demand", async () => {
    const initial = stateFor();
    getMock.mockResolvedValueOnce(viewFor(initial, ENGLISH, 0));

    const { result } = renderHook(() => useSequence("/p"));
    await waitFor(() => expect(result.current.document).not.toBeNull());

    const changed = applyCut(viewFor(initial, ENGLISH, 0), ENGLISH, ["c"]).next;
    getMock.mockResolvedValueOnce({ ...changed, revision: 9 });

    await act(async () => {
      await result.current.reload();
    });
    expect(result.current.document?.removedWordIds).toEqual(["c"]);
  });

  it("moves a block with a point before the destination word", async () => {
    const initial = stateFor();
    getMock.mockResolvedValueOnce(viewFor(initial, ENGLISH, 0));

    const { result } = renderHook(() => useSequence("/p"));
    await waitFor(() => expect(result.current.document).not.toBeNull());

    postMock.mockImplementationOnce(async (body) => {
      if (body.op.kind !== "move") throw new Error("expected a move");
      return { ok: true, view: applyMove(viewFor(initial, ENGLISH, 0), body.op) };
    });

    // Move [bravo] (index 1..1) earlier to index 0: the point lands before alpha.
    act(() => result.current.moveRange(1, 1, 0));
    await waitFor(() => expect(postMock).toHaveBeenCalledTimes(1));
    const op = postMock.mock.calls[0]?.[0].op;
    expect(op?.kind).toBe("move");
    if (op?.kind !== "move") throw new Error("expected a move");
    expect(op.to).toEqual({ itemId: "c0" });
    await waitFor(() => expect(orderOf(result)).toEqual(["b", "a", "c"]));
  });

  it("S5-01: two Move Back clicks under delay move the same block both times", async () => {
    const initial = stateFor();
    getMock.mockResolvedValueOnce(viewFor(initial, ENGLISH, 0));

    const { result } = renderHook(() => useSequence("/p"));
    await waitFor(() => expect(result.current.document).not.toBeNull());

    // A server that answers 50 ms later and keeps its own state.
    let server = viewFor(initial, ENGLISH, 0);
    postMock.mockImplementation(async (body) => {
      await new Promise((resolve) => setTimeout(resolve, 50));
      if (body.op.kind !== "move") throw new Error("expected a move");
      server = applyMove(server, body.op);
      return { ok: true, view: server };
    });

    // The selection names [charlie] by key; both clicks reuse those keys.
    const keys = result.current.keysAt(2, 2);
    act(() => {
      result.current.moveKeys(keys, -1);
    });
    act(() => {
      result.current.moveKeys(keys, -1);
    });

    await waitFor(() => expect(postMock).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(result.current.dirty).toBe(false));
    expect(orderOf(result)).toEqual(["c", "a", "b"]);
    // The second move resolved against the first acknowledged view.
    expect(postMock.mock.calls[1]?.[0].expectedRevision).toBe(1);
  });

  it("S5-02: a transport failure shows a retry state and resends the same request", async () => {
    const initial = stateFor();
    getMock.mockResolvedValueOnce(viewFor(initial, ENGLISH, 0));

    const { result } = renderHook(() => useSequence("/p"));
    await waitFor(() => expect(result.current.document).not.toBeNull());

    const applied = applyCut(viewFor(initial, ENGLISH, 0), ENGLISH, ["b"]).next;
    postMock
      .mockRejectedValueOnce(new TypeError("Failed to fetch"))
      .mockResolvedValueOnce({ ok: true, view: applied });

    act(() => result.current.removeRange(1, 1));

    await waitFor(() => expect(result.current.saveState).toBe("retrying"));
    expect(result.current.dirty).toBe(true);
    await waitFor(() => expect(postMock).toHaveBeenCalledTimes(2), { timeout: 4000 });
    expect(postMock.mock.calls[1]?.[0]).toMatchObject({ expectedRevision: 0 });
    await waitFor(() => expect(result.current.dirty).toBe(false));
    expect(result.current.saveMessage).toBeNull();
    expect(result.current.document?.removedWordIds).toEqual(["b"]);
  }, 10_000);

  it("S5-02: after three failed retries the edit is dropped, named, and the view reloads", async () => {
    const initial = stateFor();
    getMock.mockResolvedValueOnce(viewFor(initial, ENGLISH, 0));

    const { result } = renderHook(() => useSequence("/p"));
    await waitFor(() => expect(result.current.document).not.toBeNull());

    getMock.mockResolvedValueOnce(viewFor(initial, ENGLISH, 0));
    postMock.mockRejectedValue(new TypeError("Failed to fetch"));

    act(() => result.current.removeRange(1, 1));

    await waitFor(() => expect(result.current.saveState).toBe("error"), { timeout: 4000 });
    expect(postMock).toHaveBeenCalledTimes(4);
    expect(result.current.saveMessage).toContain('Could not cut "bravo"');
    expect(result.current.saveMessage).toContain("The server did not answer");
    await waitFor(() => expect(result.current.dirty).toBe(false));
    expect(result.current.document?.removedWordIds).toEqual([]);
  }, 10_000);

  it("S5-03: a lost answer applies the edit once, because the retry reuses the opId", async () => {
    const initial = stateFor();
    getMock.mockResolvedValueOnce(viewFor(initial, ENGLISH, 0));

    const { result } = renderHook(() => useSequence("/p"));
    await waitFor(() => expect(result.current.document).not.toBeNull());

    // The server applies the first request, then the answer is lost.
    const applied = applyCut(viewFor(initial, ENGLISH, 0), ENGLISH, ["b"]).next;
    let server = viewFor(initial, ENGLISH, 0);
    postMock
      .mockImplementationOnce(async () => {
        server = applied;
        throw new TypeError("Failed to fetch");
      })
      .mockImplementationOnce(async () => ({ ok: true, view: server }));

    act(() => result.current.removeRange(1, 1));

    await waitFor(() => expect(postMock).toHaveBeenCalledTimes(2), { timeout: 4000 });
    expect(postMock.mock.calls[1]?.[0].opId).toBe(postMock.mock.calls[0]?.[0].opId);
    expect(postMock.mock.calls[1]?.[0].expectedRevision).toBe(0);
    await waitFor(() => expect(result.current.dirty).toBe(false));
    expect(result.current.revision).toBe(1);
    expect(result.current.document?.removedWordIds).toEqual(["b"]);
  }, 10_000);

  it("S5-04: a conflict on Undo is not retried and names the edit", async () => {
    const initial = stateFor();
    getMock.mockResolvedValueOnce(
      viewFor(initial, ENGLISH, 2, { label: 'cut "bravo"' }, null),
    );

    const { result } = renderHook(() => useSequence("/p"));
    await waitFor(() => expect(result.current.document).not.toBeNull());

    getMock.mockResolvedValueOnce(viewFor(initial, ENGLISH, 3, { label: 'cut "alpha"' }, null));
    postMock.mockResolvedValueOnce({ ok: false, status: 409, code: "stale-revision", revision: 3 });

    act(() => result.current.undo());

    await waitFor(() => expect(result.current.saveState).toBe("error"));
    expect(postMock).toHaveBeenCalledTimes(1);
    expect(result.current.saveMessage).toBe(
      'Could not undo cut "bravo". The project changed in another window. Check the transcript and try again.',
    );
  });

  it("S5-06: the acknowledgement callback runs only after the server answers", async () => {
    const initial = stateFor();
    getMock.mockResolvedValueOnce(viewFor(initial, ENGLISH, 0));

    const { result } = renderHook(() => useSequence("/p"));
    await waitFor(() => expect(result.current.document).not.toBeNull());

    let release: (answer: SequenceOperationResult) => void = () => undefined;
    postMock.mockImplementationOnce(
      () =>
        new Promise<SequenceOperationResult>((resolve) => {
          release = resolve;
        }),
    );
    const onAck = vi.fn();

    act(() => result.current.removeKeys(result.current.keysAt(0, 0), { onAck }));
    await waitFor(() => expect(postMock).toHaveBeenCalledTimes(1));
    expect(onAck).not.toHaveBeenCalled();

    const applied = applyCut(viewFor(initial, ENGLISH, 0), ENGLISH, ["a"]).next;
    await act(async () => {
      release({ ok: true, view: applied });
    });
    expect(onAck).toHaveBeenCalledTimes(1);
  });

  it("S5-07: a refused edit runs its failure callback and does not run the ack callback", async () => {
    const initial = stateFor();
    getMock.mockResolvedValueOnce(viewFor(initial, ENGLISH, 0));
    getMock.mockResolvedValueOnce(viewFor(initial, ENGLISH, 0));

    const { result } = renderHook(() => useSequence("/p"));
    await waitFor(() => expect(result.current.document).not.toBeNull());

    postMock.mockResolvedValueOnce({ ok: false, status: 422, code: "invalid-operation", message: "Targets overlap." });
    const onAck = vi.fn();
    const onFail = vi.fn();

    act(() => result.current.removeKeys(result.current.keysAt(0, 0), { onAck, onFail }));
    await waitFor(() => expect(onFail).toHaveBeenCalledTimes(1));
    expect(onAck).not.toHaveBeenCalled();
    expect(result.current.saveMessage).toContain("Targets overlap.");
  });

  it("S5-09: Undo without history sends nothing", async () => {
    const initial = stateFor();
    getMock.mockResolvedValueOnce(viewFor(initial, ENGLISH, 0));

    const { result } = renderHook(() => useSequence("/p"));
    await waitFor(() => expect(result.current.document).not.toBeNull());

    act(() => result.current.undo());
    act(() => result.current.redo());
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(postMock).not.toHaveBeenCalled();
    expect(result.current.saveMessage).toBeNull();
  });

  it("S5-08: reload waits for the request in flight and shows its commit", async () => {
    const initial = stateFor();
    getMock.mockResolvedValueOnce(viewFor(initial, ENGLISH, 0));

    const { result } = renderHook(() => useSequence("/p"));
    await waitFor(() => expect(result.current.document).not.toBeNull());

    const afterA = applyCut(viewFor(initial, ENGLISH, 0), ENGLISH, ["a"]).next;
    const afterAB = applyCut(afterA, ENGLISH, ["b"]).next;
    let release: (answer: SequenceOperationResult) => void = () => undefined;
    postMock
      .mockImplementationOnce(
        () =>
          new Promise<SequenceOperationResult>((resolve) => {
            release = resolve;
          }),
      )
      .mockResolvedValueOnce({ ok: true, view: afterAB });

    act(() => result.current.removeRange(0, 0));
    await waitFor(() => expect(postMock).toHaveBeenCalledTimes(1));

    // The reload fetches after the commit lands; a new edit made meanwhile waits for it.
    getMock.mockResolvedValueOnce(afterA);
    let reloaded: Promise<void> = Promise.resolve();
    act(() => {
      reloaded = result.current.reload();
    });
    act(() => result.current.removeRange(1, 1));

    await act(async () => {
      release({ ok: true, view: afterA });
      await reloaded;
    });

    await waitFor(() => expect(postMock).toHaveBeenCalledTimes(2));
    expect(postMock.mock.calls[1]?.[0].expectedRevision).toBe(1);
    await waitFor(() => expect(result.current.dirty).toBe(false));
    expect(result.current.document?.removedWordIds).toEqual(["a", "b"]);
  });

  it("S5-11: a server error shows the server text and is not retried", async () => {
    const initial = stateFor();
    getMock.mockResolvedValueOnce(viewFor(initial, ENGLISH, 0));

    const { result } = renderHook(() => useSequence("/p"));
    await waitFor(() => expect(result.current.document).not.toBeNull());

    postMock.mockResolvedValueOnce({ ok: false, status: 500, message: "The disk is full." });
    act(() => result.current.removeRange(1, 1));

    await waitFor(() => expect(result.current.saveState).toBe("error"));
    expect(postMock).toHaveBeenCalledTimes(1);
    expect(result.current.saveMessage).toBe(
      'Could not cut "bravo". The disk is full. Check the transcript and try again.',
    );
  });

  it("S5-23: a refused edit names what to do next, and the 410 text stays as it is", async () => {
    const initial = stateFor();
    getMock.mockResolvedValueOnce(viewFor(initial, ENGLISH, 0));
    getMock.mockResolvedValueOnce(viewFor(initial, ENGLISH, 0));

    const { result } = renderHook(() => useSequence("/p"));
    await waitFor(() => expect(result.current.document).not.toBeNull());

    postMock.mockResolvedValueOnce({ ok: false, status: 422, code: "invalid-operation", message: "Targets overlap." });
    act(() => result.current.removeRange(1, 1));
    await waitFor(() => expect(result.current.saveState).toBe("error"));
    expect(result.current.saveMessage).toBe(
      'Could not cut "bravo". Targets overlap. Check the transcript and try again.',
    );

    const oldProject = "This project was made with an older version of Verbal and cannot be opened.";
    postMock.mockResolvedValueOnce({ ok: false, status: 410, message: oldProject });
    act(() => result.current.removeRange(2, 2));
    await waitFor(() => expect(result.current.saveMessage).toBe(`Could not cut "charlie". ${oldProject}`));
  });

  it("S5-20: when the retries of one edit fail, every queued edit is named and dropped", async () => {
    const initial = stateFor();
    getMock.mockResolvedValueOnce(viewFor(initial, ENGLISH, 0));

    const { result } = renderHook(() => useSequence("/p"));
    await waitFor(() => expect(result.current.document).not.toBeNull());

    getMock.mockResolvedValueOnce(viewFor(initial, ENGLISH, 0));
    postMock.mockRejectedValue(new TypeError("Failed to fetch"));
    const onFailA = vi.fn();
    const onFailB = vi.fn();
    const onFailC = vi.fn();

    act(() => {
      result.current.removeKeys(result.current.keysAt(0, 0), { onFail: onFailA });
      result.current.removeKeys(result.current.keysAt(1, 1), { onFail: onFailB });
      result.current.removeKeys(result.current.keysAt(2, 2), { onFail: onFailC });
    });

    await waitFor(() => expect(result.current.dirty).toBe(false), { timeout: 4000 });
    expect(postMock).toHaveBeenCalledTimes(4);
    expect(result.current.saveMessage).toBe(
      'Could not cut "alpha" and 2 more edits. Check the transcript and try again.',
    );
    expect(onFailA).toHaveBeenCalledTimes(1);
    expect(onFailB).toHaveBeenCalledTimes(1);
    expect(onFailC).toHaveBeenCalledTimes(1);
    expect(result.current.document?.removedWordIds).toEqual([]);
  }, 10_000);

  it("S5-21: a failed reload keeps the last view, names the failure, and fetches again", async () => {
    vi.useFakeTimers();
    try {
      const initial = stateFor();
      getMock.mockResolvedValueOnce(viewFor(initial, ENGLISH, 0));

      const { result } = renderHook(() => useSequence("/p"));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(result.current.document).not.toBeNull();

      getMock.mockRejectedValueOnce(new TypeError("Failed to fetch"));
      await act(async () => {
        await result.current.reload();
      });
      expect(result.current.document).not.toBeNull();
      expect(result.current.saveState).toBe("error");
      expect(result.current.saveMessage).toContain("Could not load the transcript");

      // The next fetch succeeds after the first delay.
      getMock.mockResolvedValueOnce(viewFor(initial, ENGLISH, 0));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2000);
      });
      expect(getMock).toHaveBeenCalledTimes(3);
      expect(result.current.saveMessage).toBeNull();
      expect(result.current.saveState).toBe("saved");
    } finally {
      vi.useRealTimers();
    }
  });

  it("S5-21: a user action fetches again after a failed reload", async () => {
    vi.useFakeTimers();
    try {
      const initial = stateFor();
      getMock.mockResolvedValueOnce(viewFor(initial, ENGLISH, 0));

      const { result } = renderHook(() => useSequence("/p"));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });

      getMock.mockRejectedValueOnce(new TypeError("Failed to fetch"));
      await act(async () => {
        await result.current.reload();
      });
      expect(result.current.saveMessage).toContain("Could not load the transcript");

      // A user action fetches the view before the first timer fires.
      getMock.mockResolvedValueOnce(viewFor(initial, ENGLISH, 0));
      postMock.mockResolvedValueOnce({ ok: true, view: applyCut(viewFor(initial, ENGLISH, 0), ENGLISH, ["a"]).next });
      await act(async () => {
        result.current.removeRange(0, 0);
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(getMock).toHaveBeenCalledTimes(3);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(result.current.document?.removedWordIds).toEqual(["a"]);
      expect(result.current.saveMessage).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
  it("S5-15: the last source warning stays when an answer does not carry it", async () => {
    const initial = stateFor();
    getMock.mockResolvedValueOnce({
      ...viewFor(initial, ENGLISH, 0),
      sourceWarning: "The source file moved.",
    });

    const { result } = renderHook(() => useSequence("/p"));
    await waitFor(() => expect(result.current.document).not.toBeNull());
    expect(result.current.sourceWarning).toBe("The source file moved.");

    const answer = applyCut(viewFor(initial, ENGLISH, 0), ENGLISH, ["a"]).next;
    delete (answer as { sourceWarning?: unknown }).sourceWarning;
    postMock.mockResolvedValueOnce({ ok: true, view: answer });

    act(() => result.current.removeRange(0, 0));
    await waitFor(() => expect(result.current.dirty).toBe(false));
    expect(result.current.sourceWarning).toBe("The source file moved.");
  });

  it("S5-17: a quoted Thai pair has no space between its words", async () => {
    const initial = stateFor();
    getMock.mockResolvedValueOnce(viewFor(initial, THAI, 0));

    const { result } = renderHook(() => useSequence("/p"));
    await waitFor(() => expect(result.current.document).not.toBeNull());

    postMock.mockResolvedValueOnce({
      ok: false,
      status: 422,
      code: "invalid-operation",
      message: "Gone.",
    });
    act(() => result.current.removeRange(0, 1));

    await waitFor(() => expect(result.current.saveState).toBe("error"));
    expect(result.current.saveMessage).toContain('Could not cut "สวัสดีครับ"');
  });

  it("queues a prepared card operation with save state, pending count and label", async () => {
    const initial = stateFor();
    getMock.mockResolvedValueOnce(viewFor(initial, ENGLISH, 0));
    const answer = viewFor(initial, ENGLISH, 1, { label: "Swap beat 3" }, null);
    postMock.mockResolvedValueOnce({ ok: true, view: answer });
    const op = {
      kind: "swap" as const,
      restore: [{ itemId: "c1", inSeconds: 1, outSeconds: 2 }],
      cut: [{ itemId: "c0", inSeconds: 0, outSeconds: 1 }],
      card: { takeId: "take-1", scriptRevision: "rev-1", beatId: "b2" },
    };
    const onAck = vi.fn();
    const { result } = renderHook(() => useSequence("/p"));
    await waitFor(() => expect(result.current.document).not.toBeNull());

    act(() => result.current.applyPrepared(op, "Swap beat 3", { onAck }));

    expect(result.current.dirty).toBe(true);
    expect(result.current.saveState).toBe("saving");
    expect(postMock.mock.calls[0]?.[0]).toMatchObject({
      root: "/p", sequenceId: "seq-1", expectedRevision: 0, op,
    });
    await waitFor(() => expect(result.current.dirty).toBe(false));
    expect(result.current.saveState).toBe("saved");
    expect(result.current.undoLabel).toBe("Swap beat 3");
    expect(onAck).toHaveBeenCalledTimes(1);
  });

  it("does not retry an unbound card operation against a new revision", async () => {
    const initial = stateFor();
    getMock.mockResolvedValueOnce(viewFor(initial, ENGLISH, 0));
    postMock.mockResolvedValueOnce({ ok: false, status: 409, code: "stale-revision", revision: 1 });
    getMock.mockResolvedValueOnce(viewFor(initial, ENGLISH, 1));
    const op = { kind: "cut" as const, targets: [{ itemId: "c0", inSeconds: 0, outSeconds: 1 }] };
    const { result } = renderHook(() => useSequence("/p"));
    await waitFor(() => expect(result.current.document).not.toBeNull());

    act(() => result.current.applyPrepared(op, "Cut beat 1"));

    await waitFor(() => expect(result.current.saveState).toBe("error"));
    expect(postMock).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(result.current.dirty).toBe(false));
  });

  it("shows the failure and calls onFail when a prepared operation is invalid", async () => {
    const initial = stateFor();
    getMock.mockResolvedValueOnce(viewFor(initial, ENGLISH, 0));
    postMock.mockResolvedValueOnce({
      ok: false, status: 422, code: "invalid-operation", message: "Targets overlap.",
    });
    const onFail = vi.fn();
    const { result } = renderHook(() => useSequence("/p"));
    await waitFor(() => expect(result.current.document).not.toBeNull());

    act(() => result.current.applyPrepared(
      { kind: "cut", targets: [{ itemId: "c0", inSeconds: 0, outSeconds: 1 }] },
      "Cut beat 1",
      { onFail },
    ));

    await waitFor(() => expect(result.current.saveState).toBe("error"));
    expect(result.current.saveMessage).toContain("Cut beat 1");
    expect(onFail).toHaveBeenCalledTimes(1);
    expect(result.current.dirty).toBe(false);
  });

  it("does not retry a bound card operation after a stale answer", async () => {
    const initial = stateFor();
    getMock.mockResolvedValueOnce(viewFor(initial, ENGLISH, 0));
    postMock.mockResolvedValueOnce({ ok: false, status: 409, code: "stale-revision", revision: 1 });
    getMock.mockResolvedValueOnce(viewFor(initial, ENGLISH, 1));
    const onFail = vi.fn();
    const { result } = renderHook(() => useSequence("/p"));
    await waitFor(() => expect(result.current.document).not.toBeNull());

    act(() => result.current.applyPrepared(
      { kind: "cut", targets: [{ itemId: "c0", inSeconds: 0, outSeconds: 1 }] },
      "Cut beat 1",
      { bound: { sequenceId: "seq-1", revision: 0 }, onFail },
    ));

    await waitFor(() => expect(result.current.saveState).toBe("error"));
    expect(postMock).toHaveBeenCalledTimes(1);
    expect(onFail).toHaveBeenCalledTimes(1);
    expect(result.current.dirty).toBe(false);
  });
});

// --- A tiny in-memory stand-in for the server, built on the real pipeline. ---

import { apply, resolveCut, resolveRestoreKeys } from "@verbal/sequence";

function wordsOf(words: SourceWord[]): SourceWord[] {
  return words.map((word) => ({ ...word }));
}

type TestView = SequenceView & { sourceWarning: string | null };

function withItems(view: TestView, items: SequenceState["items"], words: SourceWord[]): TestView {
  const state = stateFromView(view);
  const next = { ...state, items };
  return {
    ...view,
    revision: view.revision + 1,
    items: next.items,
    projection: projectSequence(next, wordsOf(words)),
  };
}

function applyCut(
  view: TestView,
  words: SourceWord[],
  ids: string[],
): { next: TestView; keys: string[] } {
  const state = stateFromView(view);
  const projection = projectSequence(state, wordsOf(words));
  const keys = projection
    .filter((entry) => entry.state === "kept" && ids.includes(entry.wordId))
    .map((entry) => entry.key);
  const targets = resolveCut(state, projection, wordsOf(words), keys);
  if (!Array.isArray(targets)) throw new Error("cut did not resolve");
  const out = apply(state, { kind: "cut", targets }, "test-cut");
  if (!out.ok) throw new Error(out.message);
  return { next: withItems(view, out.state.items, words), keys };
}

function applyRestore(
  view: TestView,
  words: SourceWord[],
  ids: string[],
): { next: TestView; keys: string[] } {
  const state = stateFromView(view);
  const projection = projectSequence(state, wordsOf(words));
  const keys = projection
    .filter((entry) => entry.state === "removed" && ids.includes(entry.wordId))
    .map((entry) => entry.key);
  const resolved = resolveRestoreKeys(state, projection, wordsOf(words), keys);
  if (!("targets" in resolved)) throw new Error("restore did not resolve");
  const out = apply(state, { kind: "restore", targets: resolved.targets }, "test-restore");
  if (!out.ok) throw new Error(out.message);
  return { next: withItems(view, out.state.items, words), keys };
}

function applyGap(view: TestView, wordId: string) {
  const words = ENGLISH;
  const state = stateFromView(view);
  const projection = projectSequence(state, wordsOf(words));
  const kept = projection.find((entry) => entry.wordId === wordId && entry.state === "kept");
  if (!kept) throw new Error(`no kept ${wordId}`);
  const point = gapPointAfterWord(state, projection, kept.key);
  if (!point.ok) throw new Error(point.message);
  const out = apply(state, { kind: "insertGap", at: point.point, seconds: 1.5 }, "test-gap");
  if (!out.ok) throw new Error(out.message);
  return { next: withItems(view, out.state.items, words) };
}

function applySplit(view: TestView) {
  const words = ENGLISH;
  const state = stateFromView(view);
  const out = apply(state, { kind: "setParagraphBreak", atSeconds: 1, on: true }, "test-split");
  if (!out.ok) throw new Error(out.message);
  return { next: withItems(view, out.state.items, words) };
}

function applyMove(
  view: TestView,
  op: { targets: Target[]; to: { itemId: string; atSeconds?: number } | { itemId: string } | null },
) {
  const words = ENGLISH;
  const state = stateFromView(view);
  const out = apply(state, { kind: "move", targets: op.targets, to: op.to }, "test-move");
  if (!out.ok) throw new Error(out.message);
  return withItems(view, out.state.items, words);
}

function orderOf(result: { current: ReturnType<typeof useSequence> }): string[] {
  return result.current.document?.words.map((word) => word.id) ?? [];
}

function stateFromView(view: TestView) {
  return {
    sequenceId: view.sequenceId ?? "seq-1",
    sourceId: view.sourceId ?? "src-1",
    sourceDurationSeconds: DURATION,
    items: view.items.map((item) => ({ ...item })),
    paragraphBreaks: [...view.paragraphBreaks],
  };
}

describe("targetsForRange", () => {
  type Entry = {
    wordId: string;
    itemId: string | null;
    start: number;
    end: number;
    state: "kept" | "removed";
    origin: "source" | "generated";
  };

  function projectionOf(entries: Entry[]) {
    return entries.map((entry, index) => ({
      key: `${entry.wordId}@${entry.itemId ?? "none"}#${index}`,
      wordId: entry.wordId,
      text: entry.wordId,
      start: entry.start,
      end: entry.end,
      state: entry.state,
      itemId: entry.itemId,
      paragraphStart: false,
      origin: entry.origin,
    }));
  }

  const kept = (wordId: string, itemId: string, start: number, end: number): Entry => ({
    wordId,
    itemId,
    start,
    end,
    state: "kept",
    origin: "source",
  });

  it("groups kept words of one clip into one target", async () => {
    const { targetsForRange } = await import("./use-sequence");
    const projection = projectionOf([
      kept("a", "c0", 0, 0.4),
      kept("b", "c0", 0.5, 0.9),
    ]);

    expect(targetsForRange(projection, 0, 1)).toEqual({
      targets: [{ itemId: "c0", inSeconds: 0, outSeconds: 0.9 }],
      text: "a b",
      hasGenerated: false,
    });
  });

  it("splits words of two clips into ordered targets", async () => {
    const { targetsForRange } = await import("./use-sequence");
    const projection = projectionOf([
      kept("a", "c0", 0, 0.4),
      kept("b", "c1", 1, 1.4),
    ]);

    expect(targetsForRange(projection, 0, 1)).toEqual({
      targets: [
        { itemId: "c0", inSeconds: 0, outSeconds: 0.4 },
        { itemId: "c1", inSeconds: 1, outSeconds: 1.4 },
      ],
      text: "a b",
      hasGenerated: false,
    });
  });

  it("flags a generated word without adding a range for it", async () => {
    const { targetsForRange } = await import("./use-sequence");
    const projection = projectionOf([
      kept("a", "c0", 0, 0.4),
      { ...kept("g", "gen-1", 0.1, 0.5), origin: "generated" },
    ]);

    expect(targetsForRange(projection, 0, 1)).toEqual({
      targets: [{ itemId: "c0", inSeconds: 0, outSeconds: 0.4 }],
      text: "a",
      hasGenerated: true,
    });
  });

  it("skips a removed word inside one clip for the server to judge", async () => {
    const { targetsForRange } = await import("./use-sequence");
    const projection = projectionOf([
      kept("a", "c0", 0, 0.4),
      { wordId: "r", itemId: "r0", start: 0.4, end: 0.5, state: "removed", origin: "source" },
      kept("b", "c0", 0.5, 0.9),
    ]);

    expect(targetsForRange(projection, 0, 2)).toEqual({
      targets: [{ itemId: "c0", inSeconds: 0, outSeconds: 0.9 }],
      text: "a b",
      hasGenerated: false,
    });
  });

  it("refuses an index outside the view", async () => {
    const { targetsForRange } = await import("./use-sequence");
    const projection = projectionOf([kept("a", "c0", 0, 0.4)]);

    expect(targetsForRange(projection, 0, 5)).toBeNull();
    expect(targetsForRange(projection, 2, 1)).toBeNull();
  });
});
