// @vitest-environment jsdom
// Phase 2 adversarial round 6 (audited HEAD fd849dd) for the Cleanup recovery
// (spec F3). The sixth remediation ends a running recovery on a matching or
// absent answer, and ends a recovery that waited for the edit queue when the
// root or the local view changed during the wait. Part one runs the hook on a
// fake SequenceController. Part two runs the hook on the real useSequence
// controller with only the HTTP calls mocked.
import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { CleanupProposal } from "@verbal/cleanup";
import type { SequenceView } from "@verbal/core/project-db";
import {
  createSequence,
  project as projectSequence,
  recordedCutInput,
  type Operation,
  type SequenceItem,
  type SequenceState,
  type SourceWord,
} from "@verbal/sequence";
import {
  getCleanup,
  getSequence,
  postSequenceOperation,
  type CleanupAnswer,
} from "../lib/api-client";
import { useCleanupReview } from "./use-cleanup-review";
import {
  useSequence,
  type CleanupInput,
  type IntentOptions,
  type SequenceController,
} from "./use-sequence";

vi.mock("../lib/api-client", () => ({
  getCleanup: vi.fn(),
  getSequence: vi.fn(),
  postSequenceOperation: vi.fn(),
}));

const getCleanupMock = vi.mocked(getCleanup);
const getSequenceMock = vi.mocked(getSequence);
const postMock = vi.mocked(postSequenceOperation);

const WORDS: SourceWord[] = ["so", "um", "today", "um", "end"].map((text, index) => ({
  id: `w${index}`,
  text,
  start: index * 0.5,
  end: index * 0.5 + 0.4,
}));

type Outcome = "loaded" | "absent" | "failed" | "superseded";
type ReloadFn = (root?: string) => Promise<Outcome>;
type ApplyFn = (op: Operation, subject: string, options?: IntentOptions) => void;

type Fake = SequenceController & {
  reloadForCleanup: ReturnType<typeof vi.fn<ReloadFn>>;
  applyPrepared: ReturnType<typeof vi.fn<ApplyFn>>;
};

function stateWith(items: SequenceItem[], sequenceId = "seq-1"): SequenceState {
  return { ...createSequence(sequenceId, "src-1", 10), items };
}

function inputFor(state: SequenceState): CleanupInput {
  const projection = projectSequence(state, WORDS.map((word) => ({ ...word })));
  const input = recordedCutInput(state.items, projection);
  return { ...input, state: { ...state, sourceDurationSeconds: input.sourceDurationSeconds } };
}

const PLAIN = stateWith([{ kind: "clip", id: "c0", inSeconds: 0, outSeconds: 10 }]);

function fake(overrides: Partial<SequenceController> = {}): Fake {
  return {
    sequenceId: "seq-1",
    revision: 0,
    transcriptVersion: 1,
    dirty: false,
    cleanupInput: inputFor(PLAIN),
    reloadForCleanup: vi.fn<ReloadFn>(async () => "loaded"),
    applyPrepared: vi.fn<ApplyFn>(),
    ...overrides,
  } as unknown as Fake;
}

function filler(id: string, index: number): CleanupProposal {
  return {
    id,
    category: "filler",
    fromIndex: index,
    toIndex: index,
    confidence: 0.95,
    reason: "filler",
    cover: "punch-in",
  };
}

function answer(overrides: Partial<CleanupAnswer> = {}): CleanupAnswer {
  return {
    sequenceId: "seq-1",
    revision: 0,
    transcriptVersion: 1,
    proposals: [filler("p1", 1), filler("p2", 3)],
    audioFixes: [],
    ...overrides,
  };
}

/** A GET the test settles by hand. */
function heldGet() {
  let resolve: (value: CleanupAnswer) => void = () => undefined;
  let reject: (error: Error) => void = () => undefined;
  const promise = new Promise<CleanupAnswer>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  getCleanupMock.mockImplementationOnce(() => promise);
  return { resolve, reject };
}

type Props = { root: string | null; editing: SequenceController };

function mount(initial: Props, setMessage = vi.fn<(message: string | null) => void>()) {
  const hook = renderHook(
    ({ root, editing }: Props) => useCleanupReview(root, editing, setMessage),
    { initialProps: initial },
  );
  return { ...hook, setMessage };
}

async function flush(rounds = 10) {
  for (let round = 0; round < rounds; round += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

async function sleep(ms: number) {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });
}

beforeEach(() => {
  vi.resetAllMocks();
  // A GET with no queued answer stays open, so every call gets a Promise.
  getCleanupMock.mockImplementation(() => new Promise<CleanupAnswer>(() => undefined));
});

/** Mounts A with an edit pending and a mismatched first GET: the recovery waits. */
async function waitingRecovery() {
  const editing = fake({ dirty: true });
  const reloads = editing.reloadForCleanup;
  getCleanupMock.mockResolvedValueOnce(answer({ transcriptVersion: 2 }));
  const hook = mount({ root: "/a", editing });
  await waitFor(() => expect(getCleanupMock).toHaveBeenCalledTimes(1));
  await sleep(60);
  expect(reloads).not.toHaveBeenCalled();
  expect(hook.result.current.busy).toBe(true);
  return { ...hook, reloads };
}

describe("useCleanupReview r6 adversarial: settled answers end a recovery that waits for the queue", () => {
  it("ends the waiting recovery when the newer view's transcript is absent", async () => {
    const { result, rerender, reloads } = await waitingRecovery();

    getCleanupMock.mockRejectedValueOnce(new Error("No transcript for this project"));
    rerender({ root: "/a", editing: fake({ revision: 1, dirty: false, reloadForCleanup: reloads }) });
    await waitFor(() => expect(getCleanupMock).toHaveBeenCalledTimes(2));
    await sleep(120);
    await flush();

    expect({
      reloads: reloads.mock.calls.length,
      gets: getCleanupMock.mock.calls.length,
      busy: result.current.busy,
      refreshFailed: result.current.refreshFailed,
      rows: result.current.rows,
    }).toEqual({ reloads: 0, gets: 2, busy: false, refreshFailed: false, rows: [] });
  });

  it("ends the waiting recovery on a match while the queue is still busy, and a later mismatch gets its own single reload", async () => {
    const { result, rerender, reloads } = await waitingRecovery();

    // The first edit is acknowledged (revision 1) while a second one waits.
    getCleanupMock.mockResolvedValueOnce(answer({ revision: 1, transcriptVersion: 2 }));
    rerender({
      root: "/a",
      editing: fake({ revision: 1, transcriptVersion: 2, dirty: true, reloadForCleanup: reloads }),
    });
    await waitFor(() => expect(result.current.rows).toHaveLength(2));

    // The second edit is acknowledged on a server that moved on: a new mismatch.
    getCleanupMock.mockResolvedValueOnce(answer({ revision: 2, transcriptVersion: 3 }));
    rerender({
      root: "/a",
      editing: fake({ revision: 2, transcriptVersion: 2, dirty: true, reloadForCleanup: reloads }),
    });
    await waitFor(() => expect(getCleanupMock).toHaveBeenCalledTimes(3));
    await sleep(60);
    expect(reloads).not.toHaveBeenCalled();

    // The queue drains. Only the new recovery reloads, once, for A.
    getCleanupMock.mockResolvedValueOnce(answer({ revision: 2, transcriptVersion: 2 }));
    rerender({
      root: "/a",
      editing: fake({ revision: 2, transcriptVersion: 2, dirty: false, reloadForCleanup: reloads }),
    });
    await waitFor(() => expect(result.current.rows).toHaveLength(2));
    await sleep(120);
    expect(reloads.mock.calls).toEqual([["/a"]]);
    expect(getCleanupMock).toHaveBeenCalledTimes(4);
    expect(result.current.busy).toBe(false);
    expect(result.current.refreshFailed).toBe(false);
  });
});

describe("useCleanupReview r6 adversarial: a view change during the queue wait", () => {
  it("hands Retry to a newer view that mismatched, without a reload, and Retry then recovers", async () => {
    const { result, rerender, reloads } = await waitingRecovery();

    // The newer view mismatches while the recovery still waits.
    getCleanupMock.mockResolvedValueOnce(answer({ revision: 1, transcriptVersion: 2 }));
    rerender({ root: "/a", editing: fake({ revision: 1, dirty: true, reloadForCleanup: reloads }) });
    await waitFor(() => expect(getCleanupMock).toHaveBeenCalledTimes(2));
    await flush();

    // The queue drains with no view change.
    rerender({ root: "/a", editing: fake({ revision: 1, dirty: false, reloadForCleanup: reloads }) });
    await waitFor(() => expect(result.current.refreshFailed).toBe(true));
    await sleep(60);
    expect(reloads).not.toHaveBeenCalled();
    expect(result.current.busy).toBe(false);
    expect(getCleanupMock).toHaveBeenCalledTimes(2);

    getCleanupMock.mockResolvedValueOnce(answer({ revision: 1 }));
    act(() => result.current.onRetry());
    await waitFor(() => expect(result.current.rows).toHaveLength(2));
    expect(reloads.mock.calls).toEqual([["/a"]]);
    expect(result.current.refreshFailed).toBe(false);
  });

  it("lets the newer view's open GET own the next step and shows Retry when it then mismatches", async () => {
    const { result, rerender, reloads } = await waitingRecovery();

    const newer = heldGet();
    rerender({ root: "/a", editing: fake({ revision: 1, dirty: false, reloadForCleanup: reloads }) });
    await waitFor(() => expect(getCleanupMock).toHaveBeenCalledTimes(2));
    await sleep(80);
    // The recovery ended; the open GET owns the next step, so no Retry yet.
    expect(result.current.busy).toBe(false);
    expect(result.current.refreshFailed).toBe(false);
    expect(reloads).not.toHaveBeenCalled();

    await act(async () => newer.resolve(answer({ revision: 1, transcriptVersion: 2 })));
    await flush();
    // A second mismatch for the same root shows Retry, never an empty idle review.
    expect(result.current.refreshFailed).toBe(true);
    expect(result.current.busy).toBe(false);
    expect(reloads).not.toHaveBeenCalled();
  });

  it("keeps Retry for a newer view whose GET failed in transport during the wait", async () => {
    const { result, rerender, reloads } = await waitingRecovery();

    getCleanupMock.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    rerender({ root: "/a", editing: fake({ revision: 1, dirty: true, reloadForCleanup: reloads }) });
    await waitFor(() => expect(result.current.refreshFailed).toBe(true));

    rerender({ root: "/a", editing: fake({ revision: 1, dirty: false, reloadForCleanup: reloads }) });
    await sleep(80);
    expect(result.current.refreshFailed).toBe(true);
    expect(result.current.busy).toBe(false);
    expect(reloads).not.toHaveBeenCalled();
  });

  it("restarts the reload and fetch when Retry is pressed while the recovery waits for the queue", async () => {
    const { result, rerender, reloads } = await waitingRecovery();

    // The first edit is acknowledged and the newer view's GET fails in
    // transport while a second edit still waits: Retry shows.
    getCleanupMock.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    rerender({ root: "/a", editing: fake({ revision: 1, dirty: true, reloadForCleanup: reloads }) });
    await waitFor(() => expect(result.current.refreshFailed).toBe(true));

    // The user presses Retry (the button is enabled while Remove is busy).
    act(() => result.current.onRetry());
    await flush();
    expect(result.current.refreshFailed).toBe(false);

    // The second edit is refused (422): the queue drains with no view change.
    getCleanupMock.mockResolvedValueOnce(answer({ revision: 1 }));
    rerender({ root: "/a", editing: fake({ revision: 1, dirty: false, reloadForCleanup: reloads }) });
    await sleep(120);
    await flush();

    // Spec F3: "The button restarts the reload and fetch." The review must
    // not sit empty, idle, with no reload, no open GET and no Retry.
    expect({
      reloads: reloads.mock.calls.length,
      rows: result.current.rows.length,
      refreshFailed: result.current.refreshFailed,
      busy: result.current.busy,
    }).toEqual({ reloads: 1, rows: 2, refreshFailed: false, busy: false });
  });
});

describe("useCleanupReview r6 adversarial: root switches during the queue wait", () => {
  it("A -> B (match) -> A: A's mismatch on return gets exactly one reload for A", async () => {
    const { result, rerender, reloads } = await waitingRecovery();

    getCleanupMock.mockResolvedValueOnce(answer({ proposals: [filler("b1", 1)] }));
    rerender({ root: "/b", editing: fake({ dirty: false, reloadForCleanup: reloads }) });
    await waitFor(() => expect(result.current.rows.map((row) => row.id)).toEqual(["b1"]));
    await sleep(60);
    expect(reloads).not.toHaveBeenCalled();
    expect(result.current.busy).toBe(false);

    getCleanupMock.mockResolvedValueOnce(answer({ transcriptVersion: 2 }));
    getCleanupMock.mockResolvedValueOnce(answer());
    rerender({ root: "/a", editing: fake({ dirty: false, reloadForCleanup: reloads }) });
    await waitFor(() => expect(result.current.rows.map((row) => row.id)).toEqual(["p1", "p2"]));
    await sleep(60);
    expect(reloads.mock.calls).toEqual([["/a"]]);
    expect(getCleanupMock.mock.calls.map(([root]) => root)).toEqual(["/a", "/b", "/a", "/a"]);
    expect(result.current.busy).toBe(false);
    expect(result.current.refreshFailed).toBe(false);
  });

  it("A -> B (absent) -> A: A's return is never an empty idle review", async () => {
    const { result, rerender, reloads } = await waitingRecovery();

    getCleanupMock.mockRejectedValueOnce(new Error("No transcript for this project"));
    rerender({ root: "/b", editing: fake({ dirty: false, reloadForCleanup: reloads }) });
    await waitFor(() => expect(getCleanupMock).toHaveBeenCalledTimes(2));
    await sleep(60);
    expect(reloads).not.toHaveBeenCalled();
    expect(result.current.busy).toBe(false);
    expect(result.current.refreshFailed).toBe(false);

    getCleanupMock.mockResolvedValueOnce(answer({ transcriptVersion: 2 }));
    rerender({ root: "/a", editing: fake({ dirty: false, reloadForCleanup: reloads }) });
    await waitFor(() => expect(getCleanupMock).toHaveBeenCalledTimes(3));
    await sleep(60);
    await flush();
    // Either a reload for A runs or Retry shows; B's settle must not strand A.
    const reloaded = reloads.mock.calls.some(([root]) => root === "/a");
    expect(reloaded || result.current.refreshFailed).toBe(true);
    expect(reloads.mock.calls.every(([root]) => root === "/a")).toBe(true);
    expect(result.current.rows).toEqual([]);
  });

  it("same-content projects: B's own mismatch reloads B only, never A", async () => {
    const { result, rerender, reloads } = await waitingRecovery();

    getCleanupMock.mockResolvedValueOnce(answer({ transcriptVersion: 2 }));
    getCleanupMock.mockResolvedValueOnce(answer({ proposals: [filler("b1", 3)] }));
    rerender({ root: "/b", editing: fake({ dirty: false, reloadForCleanup: reloads }) });
    await waitFor(() => expect(result.current.rows.map((row) => row.id)).toEqual(["b1"]));
    await sleep(80);
    expect(reloads.mock.calls).toEqual([["/b"]]);
    expect(result.current.busy).toBe(false);
    expect(result.current.refreshFailed).toBe(false);
    expect(getCleanupMock.mock.calls.map(([root]) => root)).toEqual(["/a", "/b", "/b"]);
  });
});

// ---------------------------------------------------------------------------
// Part two: the hook on the real useSequence controller.
// ---------------------------------------------------------------------------

type ServerView = SequenceView & { sourceWarning: string | null };

function serverView(revision: number, transcriptVersion: number | null, state = PLAIN): ServerView {
  const projection = projectSequence(state, WORDS.map((word) => ({ ...word })));
  return {
    sequenceId: state.sequenceId,
    sourceId: state.sourceId,
    revision,
    items: state.items.map((item) => ({ ...item })),
    paragraphBreaks: [...state.paragraphBreaks],
    projection,
    transcriptVersion,
    undo: null,
    redo: null,
    history: [],
    sourceWarning: null,
  } as ServerView;
}

function mountReal(initialRoot: string | null) {
  const setMessage = vi.fn<(message: string | null) => void>();
  const hook = renderHook(
    ({ root }: { root: string | null }) => {
      const editing = useSequence(root);
      const review = useCleanupReview(root, editing, setMessage);
      return { editing, review };
    },
    { initialProps: { root: initialRoot } },
  );
  return { ...hook, setMessage };
}

/** A POST the test settles by hand. */
function heldPost() {
  let resolve: (value: unknown) => void = () => undefined;
  postMock.mockImplementationOnce(
    () => new Promise((res) => {
      resolve = res;
    }) as never,
  );
  return { resolve: (value: unknown) => resolve(value) };
}

describe("useCleanupReview r6 adversarial: real controller", () => {
  it("restarts the reload and fetch when Retry is pressed during the queue wait and the last edit is refused", async () => {
    getSequenceMock.mockResolvedValueOnce(serverView(0, 1) as never);
    const firstGet = heldGet();
    const { result } = mountReal("/a");
    await waitFor(() => expect(result.current.editing.document).not.toBeNull());
    await waitFor(() => expect(getCleanupMock).toHaveBeenCalledTimes(1));

    // Two cuts queue; both answers are held.
    const first = heldPost();
    const second = heldPost();
    act(() => result.current.editing.removeRange(0, 0));
    act(() => result.current.editing.removeRange(0, 0));
    await waitFor(() => expect(postMock).toHaveBeenCalledTimes(1));
    expect(result.current.editing.dirty).toBe(true);

    // The first GET names transcript 2: the recovery waits for the queue.
    await act(async () => firstGet.resolve(answer({ transcriptVersion: 2 })));
    await sleep(60);
    expect(getSequenceMock).toHaveBeenCalledTimes(1);

    // The first cut is acknowledged on transcript 2. Its GET fails in transport.
    getCleanupMock.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    await act(async () => first.resolve({ ok: true, view: serverView(1, 2) }));
    await waitFor(() => expect(result.current.review.refreshFailed).toBe(true));
    await waitFor(() => expect(postMock).toHaveBeenCalledTimes(2));

    // The user presses Retry while the second cut is in flight.
    act(() => result.current.review.onRetry());
    await flush();

    // The second cut is refused (422). The controller reads the same view.
    getSequenceMock.mockResolvedValue(serverView(1, 2) as never);
    getCleanupMock.mockResolvedValue(answer({ revision: 1, transcriptVersion: 2 }));
    await act(async () =>
      second.resolve({ ok: false, status: 422, code: "invalid-op", message: "Nothing to cut." }),
    );
    await waitFor(() => expect(result.current.editing.dirty).toBe(false));
    await sleep(150);
    await flush();

    // Spec F3: "The button restarts the reload and fetch."
    expect({
      rows: result.current.review.rows.length,
      refreshFailed: result.current.review.refreshFailed,
      busy: result.current.review.busy,
      pending: result.current.review.pending,
    }).toEqual({ rows: 2, refreshFailed: false, busy: false, pending: false });
  });
});
