// @vitest-environment jsdom
// Adversarial tests for the project switch of the acknowledged view (spec FR1:
// "useSequence exposes projection: readonly ProjectedWord[] and editSummary:
// EditTotals | null from the same acknowledged snapshot as document." and the
// Phase 1 acceptance fix F2: a new project must not inherit the previous
// projection, totals or caret while its own view is still loading).
//
// Two projects with distinct sequence ids, words and lengths. Every server
// answer is held behind a gate, so the tests choose the order in which the old
// and the new project answer.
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
import { useSequence, type SequenceController, type WordKey } from "./use-sequence";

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
const ONE_IDS = new Set(ONE_WORDS.map((word) => word.id));
/** The key of project one's word "bravo", as the Edit view keeps it for a selection. */
const BRAVO: WordKey = { wordId: "b", occurrence: 0 };

type TestView = SequenceView & { sourceWarning: string | null };

interface Fixture {
  sequenceId: string;
  sourceId: string;
  duration: number;
  words: SourceWord[];
}

const PROJECT_ONE: Fixture = { sequenceId: "seq-one", sourceId: "src-one", duration: 5, words: ONE_WORDS };
const PROJECT_TWO: Fixture = { sequenceId: "seq-two", sourceId: "src-two", duration: 8, words: TWO_WORDS };

function baseState(fixture: Fixture): SequenceState {
  return {
    ...createSequence(fixture.sequenceId, fixture.sourceId, fixture.duration),
    items: [{ kind: "clip", id: `${fixture.sequenceId}-c0`, inSeconds: 0, outSeconds: fixture.duration }],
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
    projection: projectSequence(state, fixture.words.map((word) => ({ ...word }))),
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
  const out = apply(state, { kind: "cut", targets }, "adversarial-cut");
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

/** Project one after a cut of "a": one cut, an undo label. */
const oneLoaded = cutOf(PROJECT_ONE, viewOf(PROJECT_ONE, baseState(PROJECT_ONE), 0), ["a"]);
/** Project two, untouched: no cut, no undo. */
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

/** Routes getSequence by root: each call for a root takes the next held answer. */
function routeGets(): { pending: Map<string, Array<Held<TestView>>>; release: (root: string, view: TestView) => void } {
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

interface Frame {
  root: string | null;
  sequenceId: string | null;
  words: string[];
  projectionWords: string[];
  cuts: number | null;
  undoLabel: string | null;
}

/** Renders the hook and records what every render exposes. */
function renderTracked(initialRoot: string | null) {
  const frames: Frame[] = [];
  const hook = renderHook(
    ({ root }: { root: string | null }) => {
      const controller = useSequence(root);
      frames.push({
        root,
        sequenceId: controller.sequenceId,
        words: controller.document?.words.map((word) => word.id) ?? [],
        projectionWords: controller.projection.map((entry) => entry.wordId),
        cuts: controller.editSummary?.cuts ?? null,
        undoLabel: controller.undoLabel,
      });
      return controller;
    },
    { initialProps: { root: initialRoot } },
  );
  return { ...hook, frames };
}

/** True when a frame shows any part of project one. */
function showsProjectOne(frame: Frame): boolean {
  return (
    frame.sequenceId === "seq-one" ||
    frame.words.some((id) => ONE_IDS.has(id)) ||
    frame.projectionWords.some((id) => ONE_IDS.has(id)) ||
    frame.cuts === 1 ||
    frame.undoLabel !== null
  );
}

function expectEmpty(controller: SequenceController): void {
  expect(controller.document).toBeNull();
  expect(controller.projection).toEqual([]);
  expect(controller.editSummary).toBeNull();
  expect(controller.sequenceId).toBeNull();
  expect(controller.revision).toBeNull();
  expect(controller.canUndo).toBe(false);
  expect(controller.undoLabel).toBeNull();
  expect(controller.keysAt(0, 0)).toEqual([]);
  expect(controller.selectionTargets(0, 0)).toBeNull();
}

function expectProjectTwo(controller: SequenceController): void {
  expect(controller.sequenceId).toBe("seq-two");
  expect(controller.document?.words.map((word) => word.id)).toEqual(["x", "y"]);
  expect(controller.projection.map((entry) => entry.wordId)).toEqual(["x", "y"]);
  expect(controller.editSummary).toEqual({ cuts: 0, removedSeconds: 0, keptSeconds: 8 });
  expect(controller.canUndo).toBe(false);
  expect(controller.undoLabel).toBeNull();
}

/** Opens project one and waits for its view. */
async function openOne(): Promise<ReturnType<typeof renderTracked> & { gets: ReturnType<typeof routeGets> }> {
  const gets = routeGets();
  const tracked = renderTracked(ONE);
  await waitFor(() => expect(gets.pending.get(ONE)?.length ?? 0).toBeGreaterThan(0));
  await act(async () => {
    gets.release(ONE, oneLoaded);
  });
  await waitFor(() => expect(tracked.result.current.sequenceId).toBe("seq-one"));
  expect(tracked.result.current.editSummary?.cuts).toBe(1);
  expect(tracked.result.current.undoLabel).toBe("Deleted words");
  return { ...tracked, gets };
}

/** The page's order: reload(nextRoot) first, the new root prop in the same batch. */
function switchLikeThePage(
  tracked: ReturnType<typeof renderTracked>,
  nextRoot: string,
): Promise<void> {
  let reloaded: Promise<void> = Promise.resolve();
  act(() => {
    reloaded = tracked.result.current.reload(nextRoot);
    tracked.rerender({ root: nextRoot });
  });
  return reloaded;
}

describe("useSequence project switch", () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it("never shows project one in any render after the page switches to project two", async () => {
    const tracked = await openOne();
    // Project one resolves the selection key to its index.
    expect(tracked.result.current.indexRangeOf([BRAVO])).toEqual({ fromIndex: 1, toIndex: 1 });
    expect(tracked.result.current.keysAt(1, 1)).toEqual([BRAVO]);
    const firstFrameAfterSwitch = tracked.frames.length;

    const reloaded = switchLikeThePage(tracked, TWO);
    expectEmpty(tracked.result.current);
    expect(tracked.result.current.indexRangeOf([BRAVO])).toBeNull();

    await act(async () => {
      tracked.gets.release(TWO, twoLoaded);
      await reloaded;
    });
    expectProjectTwo(tracked.result.current);
    // A selection key of project one does not land on a word of project two.
    expect(tracked.result.current.indexRangeOf([BRAVO])).toBeNull();

    const afterSwitch = tracked.frames.slice(firstFrameAfterSwitch).filter((frame) => frame.root === TWO);
    expect(afterSwitch.length).toBeGreaterThan(0);
    expect(afterSwitch.filter(showsProjectOne)).toEqual([]);
  });

  it("drops a late acknowledgement of an old edit after the page switches", async () => {
    const tracked = await openOne();
    const ack = held<SequenceOperationResult>();
    postMock.mockReturnValueOnce(ack.promise);
    act(() => tracked.result.current.removeRange(1, 1));
    await waitFor(() => expect(postMock).toHaveBeenCalledTimes(1));
    const firstFrameAfterSwitch = tracked.frames.length;

    const reloaded = switchLikeThePage(tracked, TWO);
    expectEmpty(tracked.result.current);

    // The old project answers first: its cut of "b" must not appear.
    await act(async () => {
      ack.open({ ok: true, view: cutOf(PROJECT_ONE, oneLoaded, ["b"]) });
    });
    expectEmpty(tracked.result.current);

    await act(async () => {
      tracked.gets.release(TWO, twoLoaded);
      await reloaded;
    });
    expectProjectTwo(tracked.result.current);
    expect(tracked.frames.slice(firstFrameAfterSwitch).filter(showsProjectOne)).toEqual([]);
  });

  it("drops a late reload answer of the old project after the page switches", async () => {
    const tracked = await openOne();
    let oldReload: Promise<void> = Promise.resolve();
    act(() => {
      oldReload = tracked.result.current.reload();
    });
    // The same-project reload keeps project one on screen while it loads.
    expect(tracked.result.current.sequenceId).toBe("seq-one");
    expect(tracked.result.current.editSummary?.cuts).toBe(1);
    const firstFrameAfterSwitch = tracked.frames.length;

    const reloaded = switchLikeThePage(tracked, TWO);
    await act(async () => {
      tracked.gets.release(ONE, { ...oneLoaded, revision: 9 });
      await oldReload;
    });
    expectEmpty(tracked.result.current);

    await act(async () => {
      tracked.gets.release(TWO, twoLoaded);
      await reloaded;
    });
    expectProjectTwo(tracked.result.current);
    expect(tracked.frames.slice(firstFrameAfterSwitch).filter(showsProjectOne)).toEqual([]);
  });

  it("keeps the next project's queued edit when an old edit is refused late", async () => {
    const tracked = await openOne();
    const refusal = held<SequenceOperationResult>();
    postMock.mockReturnValueOnce(refusal.promise);
    act(() => tracked.result.current.removeRange(1, 1));
    await waitFor(() => expect(postMock).toHaveBeenCalledTimes(1));

    const reloaded = switchLikeThePage(tracked, TWO);
    // The root effect loads project two while the reload waits for the old request.
    await act(async () => {
      tracked.gets.release(TWO, twoLoaded);
    });
    await waitFor(() => expect(tracked.result.current.sequenceId).toBe("seq-two"));

    postMock.mockResolvedValueOnce({ ok: true, view: cutOf(PROJECT_TWO, twoLoaded, ["x"]) });
    act(() => tracked.result.current.removeRange(0, 0));
    expect(postMock).toHaveBeenCalledTimes(1);

    await act(async () => {
      refusal.open({ ok: false, status: 422, code: "invalid-operation", message: "Old project refusal." });
    });
    await act(async () => {
      tracked.gets.release(TWO, twoLoaded);
      await reloaded;
    });

    await waitFor(() => expect(postMock).toHaveBeenCalledTimes(2));
    const sent = postMock.mock.calls[1]![0];
    expect(sent.root).toBe(TWO);
    expect(sent.sequenceId).toBe("seq-two");
    expect(sent.expectedRevision).toBe(3);
    await waitFor(() => expect(tracked.result.current.editSummary?.cuts).toBe(1));
    expect(tracked.result.current.sequenceId).toBe("seq-two");
    expect(tracked.result.current.saveMessage).toBeNull();
  });

  it("ignores an edit and an undo while the next project loads, then sends the edit with its ids", async () => {
    const tracked = await openOne();
    const reloaded = switchLikeThePage(tracked, TWO);

    act(() => {
      tracked.result.current.removeRange(0, 0);
      tracked.result.current.removeKeys([BRAVO]);
      tracked.result.current.undo();
      tracked.result.current.redo();
    });
    expect(postMock).not.toHaveBeenCalled();
    expect(tracked.result.current.dirty).toBe(false);

    await act(async () => {
      tracked.gets.release(TWO, twoLoaded);
      await reloaded;
    });
    expectProjectTwo(tracked.result.current);

    // Project two has no history: Undo and Redo send nothing.
    act(() => {
      tracked.result.current.undo();
      tracked.result.current.redo();
    });
    expect(postMock).not.toHaveBeenCalled();

    postMock.mockResolvedValueOnce({ ok: true, view: cutOf(PROJECT_TWO, twoLoaded, ["y"]) });
    act(() => tracked.result.current.removeRange(1, 1));
    await waitFor(() => expect(postMock).toHaveBeenCalledTimes(1));
    const sent = postMock.mock.calls[0]![0];
    expect(sent.root).toBe(TWO);
    expect(sent.sequenceId).toBe("seq-two");
    expect(sent.expectedRevision).toBe(3);
    await waitFor(() => expect(tracked.result.current.editSummary?.cuts).toBe(1));
    expect(tracked.result.current.document?.removedWordIds).toEqual(["y"]);
  });

  it("drops the queue of the old project, so its waiting undo never reaches the next project", async () => {
    const tracked = await openOne();
    const ack = held<SequenceOperationResult>();
    postMock.mockReturnValueOnce(ack.promise);
    act(() => {
      tracked.result.current.removeRange(1, 1);
      tracked.result.current.undo();
    });
    await waitFor(() => expect(postMock).toHaveBeenCalledTimes(1));
    expect(tracked.result.current.dirty).toBe(true);

    const reloaded = switchLikeThePage(tracked, TWO);
    expect(tracked.result.current.dirty).toBe(false);
    await act(async () => {
      ack.open({ ok: true, view: cutOf(PROJECT_ONE, oneLoaded, ["b"]) });
    });
    await act(async () => {
      tracked.gets.release(TWO, twoLoaded);
      await reloaded;
    });
    expectProjectTwo(tracked.result.current);
    // Only the old cut was ever sent; the queued undo was dropped.
    expect(postMock).toHaveBeenCalledTimes(1);
  });

  it("shows only the newest project when the page goes one, two, one with held answers", async () => {
    const tracked = await openOne();
    const toTwo = switchLikeThePage(tracked, TWO);
    const firstFrameBack = tracked.frames.length;
    const backToOne = switchLikeThePage(tracked, ONE);
    expectEmpty(tracked.result.current);

    const newest = { ...oneLoaded, revision: 7 };
    await act(async () => {
      tracked.gets.release(ONE, newest);
      await backToOne;
    });
    await waitFor(() => expect(tracked.result.current.revision).toBe(7));

    // Project two answers last: too late to replace project one.
    await act(async () => {
      tracked.gets.release(TWO, twoLoaded);
      await toTwo;
    });
    expect(tracked.result.current.sequenceId).toBe("seq-one");
    expect(tracked.result.current.revision).toBe(7);
    expect(tracked.result.current.editSummary?.cuts).toBe(1);
    expect(tracked.frames.slice(firstFrameBack).filter((frame) => frame.sequenceId === "seq-two")).toEqual([]);
  });

  it("keeps the totals on screen during a reload of the same project, by argument or without", async () => {
    const tracked = await openOne();
    const before = tracked.result.current.editSummary;
    const firstFrame = tracked.frames.length;

    let byArgument: Promise<void> = Promise.resolve();
    act(() => {
      byArgument = tracked.result.current.reload(ONE);
    });
    expect(tracked.result.current.editSummary).toEqual(before);
    expect(tracked.result.current.sequenceId).toBe("seq-one");
    await act(async () => {
      tracked.gets.release(ONE, { ...oneLoaded, revision: 4 });
      await byArgument;
    });
    expect(tracked.result.current.revision).toBe(4);

    let bare: Promise<void> = Promise.resolve();
    act(() => {
      bare = tracked.result.current.reload();
    });
    expect(tracked.result.current.editSummary).toEqual(before);
    await act(async () => {
      tracked.gets.release(ONE, { ...oneLoaded, revision: 5 });
      await bare;
    });
    expect(tracked.result.current.revision).toBe(5);

    // No render of the two reloads dropped the totals.
    expect(tracked.frames.slice(firstFrame).filter((frame) => frame.cuts !== 1)).toEqual([]);
  });

  it("returns to the cleared state when the next project fails to load", async () => {
    const tracked = await openOne();
    let reloaded: Promise<void> = Promise.resolve();
    act(() => {
      reloaded = tracked.result.current.reload(TWO);
      tracked.rerender({ root: TWO });
    });
    await act(async () => {
      for (const answer of tracked.gets.pending.get(TWO) ?? []) answer.fail(new Error("gone"));
      await reloaded;
    });
    expectEmpty(tracked.result.current);
    expect(tracked.result.current.saveMessage).toBeNull();
  });

  it("clears the view on a root prop change alone and drops the old initial load", async () => {
    const gets = routeGets();
    const tracked = renderTracked(ONE);
    await waitFor(() => expect(gets.pending.get(ONE)?.length ?? 0).toBe(1));

    // Project one's first load is still open when the root changes.
    act(() => tracked.rerender({ root: TWO }));
    await act(async () => {
      gets.release(ONE, oneLoaded);
    });
    expectEmpty(tracked.result.current);

    await act(async () => {
      gets.release(TWO, twoLoaded);
    });
    await waitFor(() => expect(tracked.result.current.sequenceId).toBe("seq-two"));
    expectProjectTwo(tracked.result.current);
  });

  it("clears a loaded view on a root prop change alone", async () => {
    const tracked = await openOne();
    act(() => tracked.rerender({ root: TWO }));
    expectEmpty(tracked.result.current);
    await act(async () => {
      tracked.gets.release(TWO, twoLoaded);
    });
    await waitFor(() => expect(tracked.result.current.sequenceId).toBe("seq-two"));
    expectProjectTwo(tracked.result.current);
  });

});
