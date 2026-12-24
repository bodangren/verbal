// @vitest-environment jsdom
// Follow-up tests for the Edit sequence controller: a transport retry must
// check the project epoch, and a history jump whose row disappeared must tell
// the user. Two projects with distinct sequence ids and words drive the switch.
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import type { SequenceView } from "@verbal/core/project-db";
import {
  apply,
  createSequence,
  project as projectSequence,
  resolveCut,
  type HistoryEntry,
  type SequenceState,
  type SourceWord,
} from "@verbal/sequence";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  getSequence,
  postSequenceOperation,
  type SequenceOperationResult,
} from "../lib/api-client";
import { useSequence, type SequenceController } from "./use-sequence";

vi.mock("../lib/api-client", () => ({
  getSequence: vi.fn(),
  postSequenceOperation: vi.fn(),
}));

const getMock = vi.mocked(getSequence);
const postMock = vi.mocked(postSequenceOperation);

const ONE = "/projects/one";
const TWO = "/projects/two";

const ONE_WORDS: SourceWord[] = [
  { id: "a", text: "alpha", start: 0, end: 0.4 },
  { id: "b", text: "bravo", start: 0.5, end: 0.9 },
  { id: "c", text: "charlie", start: 1, end: 1.4 },
];
const TWO_WORDS: SourceWord[] = [
  { id: "x", text: "xray", start: 0, end: 0.6 },
  { id: "y", text: "yankee", start: 1, end: 1.6 },
];

type TestView = SequenceView & { sourceWarning: string | null };

interface Fixture {
  sequenceId: string;
  sourceId: string;
  duration: number;
  words: SourceWord[];
}

const PROJECT_ONE: Fixture = {
  sequenceId: "seq-one",
  sourceId: "src-one",
  duration: 5,
  words: ONE_WORDS,
};
const PROJECT_TWO: Fixture = {
  sequenceId: "seq-two",
  sourceId: "src-two",
  duration: 8,
  words: TWO_WORDS,
};

function baseState(fixture: Fixture): SequenceState {
  return {
    ...createSequence(fixture.sequenceId, fixture.sourceId, fixture.duration),
    items: [
      { kind: "clip", id: `${fixture.sequenceId}-c0`, inSeconds: 0, outSeconds: fixture.duration },
    ],
  };
}

function viewOf(
  fixture: Fixture,
  state: SequenceState,
  revision: number,
  undo: { label: string } | null = null,
): TestView {
  return {
    sequenceId: state.sequenceId,
    sourceId: state.sourceId,
    revision,
    items: state.items.map((item) => ({ ...item })),
    paragraphBreaks: [...state.paragraphBreaks],
    projection: projectSequence(
      state,
      fixture.words.map((word) => ({ ...word })),
    ),
    transcriptVersion: 1,
    undo,
    redo: null,
    history: [],
    sourceWarning: null,
  };
}

/** The view after one cut of the words with the given ids. */
function cutOf(fixture: Fixture, view: TestView, ids: string[]): TestView {
  const state: SequenceState = {
    sequenceId: view.sequenceId ?? fixture.sequenceId,
    sourceId: view.sourceId ?? fixture.sourceId,
    sourceDurationSeconds: fixture.duration,
    items: view.items.map((item) => ({ ...item })),
    paragraphBreaks: [...view.paragraphBreaks],
  };
  const words = fixture.words.map((word) => ({ ...word }));
  const projection = projectSequence(state, words);
  const keys = projection
    .filter((entry) => entry.state === "kept" && ids.includes(entry.wordId))
    .map((entry) => entry.key);
  const targets = resolveCut(state, projection, words, keys);
  if (!Array.isArray(targets)) throw new Error("the cut did not resolve");
  const out = apply(state, { kind: "cut", targets }, "followup-cut");
  if (!out.ok) throw new Error(out.message);
  const next = { ...state, items: out.state.items };
  return {
    ...view,
    revision: view.revision + 1,
    items: next.items,
    projection: projectSequence(next, fixture.words.map((word) => ({ ...word }))),
    undo: { label: "Deleted words" },
  };
}

const oneLoaded = cutOf(PROJECT_ONE, viewOf(PROJECT_ONE, baseState(PROJECT_ONE), 0), ["a"]);
const twoLoaded = viewOf(PROJECT_TWO, baseState(PROJECT_TWO), 3);

interface Held<T> {
  promise: Promise<T>;
  open: (value: T) => void;
  fail: (cause: unknown) => void;
}

function held<T>(): Held<T> {
  let open!: (value: T) => void;
  let fail!: (cause: unknown) => void;
  const promise = new Promise<T>((resolve, reject) => {
    open = resolve;
    fail = reject;
  });
  return { promise, open, fail };
}

function routeGets(): {
  pending: Map<string, Array<Held<TestView>>>;
  release: (root: string, view: TestView) => void;
} {
  const pending = new Map<string, Array<Held<TestView>>>();
  getMock.mockImplementation((root: string) => {
    const answer = held<TestView>();
    const list = pending.get(root) ?? [];
    list.push(answer);
    pending.set(root, list);
    return answer.promise;
  });
  const release = (root: string, view: TestView) => {
    for (const answer of pending.get(root) ?? []) answer.open(view);
    pending.set(root, []);
  };
  return { pending, release };
}

function renderTracked(initialRoot: string | null) {
  return renderHook(({ root }: { root: string | null }) => useSequence(root), {
    initialProps: { root: initialRoot },
  });
}

type Tracked = ReturnType<typeof renderTracked> & {
  gets: ReturnType<typeof routeGets>;
};

async function openOne(): Promise<Tracked> {
  const gets = routeGets();
  const tracked = renderTracked(ONE);
  await waitFor(() => expect(gets.pending.get(ONE)?.length ?? 0).toBeGreaterThan(0));
  await act(async () => {
    gets.release(ONE, oneLoaded);
  });
  await waitFor(() => expect(tracked.result.current.sequenceId).toBe("seq-one"));
  expect(tracked.result.current.editSummary?.cuts).toBe(1);
  return { ...tracked, gets };
}

/** The page's order: reload(nextRoot) first, the new root prop in the same batch. */
function switchLikeThePage(tracked: Tracked, nextRoot: string): Promise<void> {
  let reloaded: Promise<void> = Promise.resolve();
  act(() => {
    reloaded = tracked.result.current.reload(nextRoot);
    tracked.rerender({ root: nextRoot });
  });
  return reloaded;
}

async function settle(): Promise<void> {
  for (let i = 0; i < 4; i += 1) {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
  }
}

async function advance(ms: number): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
  await settle();
}

async function releaseView(tracked: Tracked, root: string, view: TestView): Promise<void> {
  await settle();
  let pending = tracked.gets.pending.get(root) ?? [];
  if (pending.length === 0) {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    pending = tracked.gets.pending.get(root) ?? [];
  }
  expect(pending.length).toBeGreaterThan(0);
  await act(async () => {
    tracked.gets.release(root, view);
    await vi.advanceTimersByTimeAsync(0);
  });
  await settle();
}

afterEach(() => {
  vi.useRealTimers();
  cleanup();
});

describe("useSequence transport retry across a project switch", () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it("drops an old edit's failure without losing the new project's queued cut", async () => {
    const tracked = await openOne();
    vi.useFakeTimers();

    const finalCall = held<SequenceOperationResult>();
    let calls = 0;
    const bSuccess = cutOf(PROJECT_TWO, twoLoaded, ["y"]);
    postMock.mockImplementation(() => {
      calls += 1;
      if (calls <= 3) {
        return Promise.reject(new TypeError("Failed to fetch"));
      }
      if (calls === 4) {
        return finalCall.promise;
      }
      return Promise.resolve({ ok: true, view: bSuccess });
    });

    act(() => tracked.result.current.removeRange(1, 1));
    await settle();
    expect(postMock).toHaveBeenCalledTimes(1);
    await advance(200);
    expect(postMock).toHaveBeenCalledTimes(2);
    await advance(400);
    expect(postMock).toHaveBeenCalledTimes(3);
    await advance(800);
    expect(postMock).toHaveBeenCalledTimes(4);

    const reloaded = switchLikeThePage(tracked, TWO);
    await releaseView(tracked, TWO, twoLoaded);
    expect(tracked.result.current.sequenceId).toBe("seq-two");

    const onFailB = vi.fn();
    act(() => {
      tracked.result.current.removeKeys(tracked.result.current.keysAt(1, 1), { onFail: onFailB });
    });
    await settle();
    expect(postMock).toHaveBeenCalledTimes(4);

    await act(async () => {
      finalCall.fail(new TypeError("Failed to fetch"));
      await vi.advanceTimersByTimeAsync(0);
    });
    await settle();

    await releaseView(tracked, TWO, twoLoaded);
    await act(async () => {
      await reloaded;
      await vi.advanceTimersByTimeAsync(0);
    });
    await settle();

    expect(tracked.result.current.saveMessage).toBeNull();
    expect(onFailB).not.toHaveBeenCalled();
    const bCalls = postMock.mock.calls.filter(
      ([body]) => body.root === TWO && body.sequenceId === "seq-two" && body.op.kind === "cut",
    );
    expect(bCalls).toHaveLength(1);
    expect(postMock).toHaveBeenCalledTimes(5);
  });

  it("sends the new project's queued cut once after a switch during a retry delay", async () => {
    const tracked = await openOne();
    vi.useFakeTimers();

    const bSuccess = cutOf(PROJECT_TWO, twoLoaded, ["y"]);
    let calls = 0;
    postMock.mockImplementation(() => {
      calls += 1;
      if (calls <= 3) {
        return Promise.reject(new TypeError("Failed to fetch"));
      }
      return Promise.resolve({ ok: true, view: bSuccess });
    });

    act(() => tracked.result.current.removeRange(1, 1));
    await settle();
    expect(postMock).toHaveBeenCalledTimes(1);
    await advance(200);
    expect(postMock).toHaveBeenCalledTimes(2);
    await advance(400);
    expect(postMock).toHaveBeenCalledTimes(3);

    switchLikeThePage(tracked, TWO);
    await releaseView(tracked, TWO, twoLoaded);
    expect(tracked.result.current.sequenceId).toBe("seq-two");

    const onFailB = vi.fn();
    act(() => {
      tracked.result.current.removeKeys(tracked.result.current.keysAt(1, 1), { onFail: onFailB });
    });
    await settle();
    expect(postMock).toHaveBeenCalledTimes(3);

    await advance(800);

    const crossCalls = postMock.mock.calls.filter(
      ([body]) => body.root === TWO && body.sequenceId === "seq-one",
    );
    expect(crossCalls).toEqual([]);
    const bCalls = postMock.mock.calls.filter(
      ([body]) => body.root === TWO && body.sequenceId === "seq-two",
    );
    expect(bCalls).toHaveLength(1);
    expect(bCalls[0]?.[0].op.kind).toBe("cut");
    expect(tracked.result.current.dirty).toBe(false);
    expect(onFailB).not.toHaveBeenCalled();
  });

  it("still reports the last failure and notifies every dropped edit without a switch", async () => {
    const tracked = await openOne();
    vi.useFakeTimers();
    postMock.mockImplementation(() => Promise.reject(new TypeError("Failed to fetch")));

    const onFailA = vi.fn();
    const onFailB = vi.fn();
    act(() => {
      tracked.result.current.removeKeys(tracked.result.current.keysAt(1, 1), { onFail: onFailA });
      tracked.result.current.removeKeys(tracked.result.current.keysAt(2, 2), { onFail: onFailB });
    });
    await settle();
    expect(postMock).toHaveBeenCalledTimes(1);
    await advance(200);
    expect(postMock).toHaveBeenCalledTimes(2);
    await advance(400);
    expect(postMock).toHaveBeenCalledTimes(3);
    await advance(800);

    await releaseView(tracked, ONE, oneLoaded);

    expect(postMock).toHaveBeenCalledTimes(4);
    expect(tracked.result.current.saveMessage).toBe(
      'Could not cut "bravo" and 1 more edit. Check the transcript and try again.',
    );
    expect(onFailA).toHaveBeenCalledTimes(1);
    expect(onFailB).toHaveBeenCalledTimes(1);
    expect(tracked.result.current.dirty).toBe(false);
  });
});

describe("useSequence history jump to a changed row", () => {
  const HISTORY: HistoryEntry[] = [
    { seq: 9, label: "Deleted “charlie”", atSeconds: 1, state: "current" },
    { seq: 6, label: "Deleted “bravo”", atSeconds: 0.5, state: "past" },
  ];
  const historyView: TestView = { ...oneLoaded, revision: 3, history: HISTORY };

  async function openWithHistory() {
    getMock.mockResolvedValue(historyView);
    const tracked = renderHook(() => useSequence(ONE));
    await waitFor(() => expect(tracked.result.current.sequenceId).toBe("seq-one"));
    return tracked;
  }

  beforeEach(() => {
    vi.resetAllMocks();
  });

  it("shows the changed-row message for a history jump whose row disappeared", async () => {
    const { result } = await openWithHistory();

    await act(async () => {
      result.current.jumpTo(4);
      await Promise.resolve();
      await Promise.resolve();
    });

    const message: string | null = result.current.saveMessage;
    expect(message).not.toBeNull();
    expect(message).toContain("The project changed in another window.");
    expect(message).toContain("Check the transcript and try again.");
    expect(postMock).not.toHaveBeenCalled();
    expect(result.current.dirty).toBe(false);
  });

  it("keeps a history jump to the current row silent", async () => {
    const { result } = await openWithHistory();

    await act(async () => {
      result.current.jumpTo(9);
      await Promise.resolve();
    });

    expect(result.current.saveMessage).toBeNull();
    expect(postMock).not.toHaveBeenCalled();
    expect(result.current.dirty).toBe(false);
  });
});

/** Reads the new public loading flag before the type carries it. */
function loadingOf(controller: SequenceController): boolean {
  return Boolean((controller as unknown as { loading?: unknown }).loading);
}

describe("useSequence loading state", () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it("is true from the first render of a root and until its first read succeeds", async () => {
    const gets = routeGets();
    const frames: boolean[] = [];
    const tracked = renderHook(
      ({ root }: { root: string | null }) => {
        const controller = useSequence(root);
        frames.push(loadingOf(controller));
        return controller;
      },
      { initialProps: { root: ONE } },
    );
    expect(frames[0]).toBe(true);
    expect(loadingOf(tracked.result.current)).toBe(true);
    await waitFor(() => expect(gets.pending.get(ONE)?.length ?? 0).toBeGreaterThan(0));
    expect(loadingOf(tracked.result.current)).toBe(true);

    await act(async () => {
      gets.release(ONE, oneLoaded);
    });
    await waitFor(() => expect(tracked.result.current.sequenceId).toBe("seq-one"));
    expect(loadingOf(tracked.result.current)).toBe(false);
  });

  it("ends loading when the first read fails", async () => {
    const gets = routeGets();
    const tracked = renderTracked(ONE);
    await waitFor(() => expect(gets.pending.get(ONE)?.length ?? 0).toBeGreaterThan(0));
    expect(loadingOf(tracked.result.current)).toBe(true);

    await act(async () => {
      for (const answer of gets.pending.get(ONE) ?? []) answer.fail(new Error("server down"));
      gets.pending.set(ONE, []);
    });

    await waitFor(() => expect(loadingOf(tracked.result.current)).toBe(false));
    expect(tracked.result.current.document).toBeNull();
  });

  it("is false for a null root", () => {
    const tracked = renderTracked(null);
    expect(loadingOf(tracked.result.current)).toBe(false);
    expect(tracked.result.current.document).toBeNull();
    expect(getMock).not.toHaveBeenCalled();
  });

  it("sets loading on a switch and keeps it until the new root's read succeeds", async () => {
    const tracked = await openOne();
    const reloaded = switchLikeThePage(tracked, TWO);
    expect(loadingOf(tracked.result.current)).toBe(true);
    await waitFor(() => expect(tracked.gets.pending.get(TWO)?.length ?? 0).toBeGreaterThan(0));
    expect(loadingOf(tracked.result.current)).toBe(true);

    await act(async () => {
      tracked.gets.release(TWO, twoLoaded);
      await reloaded;
    });
    await waitFor(() => expect(tracked.result.current.sequenceId).toBe("seq-two"));
    expect(loadingOf(tracked.result.current)).toBe(false);
  });

  it("sets loading when the root prop changes alone", async () => {
    const tracked = await openOne();
    act(() => tracked.rerender({ root: TWO }));
    expect(loadingOf(tracked.result.current)).toBe(true);
    await waitFor(() => expect(tracked.gets.pending.get(TWO)?.length ?? 0).toBeGreaterThan(0));

    await act(async () => {
      tracked.gets.release(TWO, twoLoaded);
    });
    await waitFor(() => expect(tracked.result.current.sequenceId).toBe("seq-two"));
    expect(loadingOf(tracked.result.current)).toBe(false);
  });

  it("ends loading when the new root's read fails", async () => {
    const tracked = await openOne();
    const reloaded = switchLikeThePage(tracked, TWO);
    expect(loadingOf(tracked.result.current)).toBe(true);
    await waitFor(() => expect(tracked.gets.pending.get(TWO)?.length ?? 0).toBeGreaterThan(0));

    await act(async () => {
      for (const answer of tracked.gets.pending.get(TWO) ?? []) answer.fail(new Error("gone"));
      tracked.gets.pending.set(TWO, []);
      await reloaded;
    });
    await waitFor(() => expect(loadingOf(tracked.result.current)).toBe(false));
    expect(tracked.result.current.document).toBeNull();
  });

  it("does not end loading when an old root's read answers after a switch", async () => {
    const tracked = await openOne();
    let oldReload: Promise<void> = Promise.resolve();
    act(() => {
      oldReload = tracked.result.current.reload(ONE);
    });
    await waitFor(() => expect(tracked.gets.pending.get(ONE)?.length ?? 0).toBeGreaterThan(0));
    expect(loadingOf(tracked.result.current)).toBe(false);

    const reloaded = switchLikeThePage(tracked, TWO);
    expect(loadingOf(tracked.result.current)).toBe(true);
    await waitFor(() => expect(tracked.gets.pending.get(TWO)?.length ?? 0).toBeGreaterThan(0));

    await act(async () => {
      tracked.gets.release(ONE, oneLoaded);
      await oldReload;
    });
    expect(loadingOf(tracked.result.current)).toBe(true);

    await act(async () => {
      tracked.gets.release(TWO, twoLoaded);
      await reloaded;
    });
    await waitFor(() => expect(tracked.result.current.sequenceId).toBe("seq-two"));
    expect(loadingOf(tracked.result.current)).toBe(false);
  });

  it("does not set loading during a reload of the same root that keeps the view", async () => {
    const tracked = await openOne();
    let reloaded: Promise<void> = Promise.resolve();
    act(() => {
      reloaded = tracked.result.current.reload(ONE);
    });
    expect(loadingOf(tracked.result.current)).toBe(false);
    expect(tracked.result.current.sequenceId).toBe("seq-one");
    await waitFor(() => expect(tracked.gets.pending.get(ONE)?.length ?? 0).toBeGreaterThan(0));
    expect(loadingOf(tracked.result.current)).toBe(false);

    await act(async () => {
      tracked.gets.release(ONE, { ...oneLoaded, revision: 4 });
      await reloaded;
    });
    expect(tracked.result.current.revision).toBe(4);
    expect(loadingOf(tracked.result.current)).toBe(false);
  });
});
