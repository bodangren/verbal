// @vitest-environment jsdom
// Phase 2 adversarial round 5 (audited HEAD 054171a) for the Cleanup recovery
// (spec F3). Part one runs the hook against a fake SequenceController, so each
// test controls the order of the answers and reloads. Part two runs the hook
// on the real useSequence controller with only the HTTP calls mocked, so the
// real reloadForCleanup, queue and refusal paths feed the hook.
//
// The probes attack the fifth remediation: the absent transcript recorded as
// settled, the open-GET guard on the failed branch, and the per-recovery token
// that lets only the latest recovery clear busy and hand over.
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

/** A reload the test settles by hand. */
function heldReload(controller: Fake) {
  let resolve: (value: Outcome) => void = () => undefined;
  const promise = new Promise<Outcome>((res) => {
    resolve = res;
  });
  controller.reloadForCleanup.mockImplementationOnce(() => promise);
  return { resolve };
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
  // Harness guard (r6): a GET with no queued answer stays open. The hook
  // always receives a Promise, so no unqueued call throws in an effect.
  getCleanupMock.mockImplementation(() => new Promise<CleanupAnswer>(() => undefined));
});

describe("useCleanupReview r5 adversarial: Retry while the latest recovery runs", () => {
  it("starts no second reload from Retry and settles once when the running recovery loads", async () => {
    const editing = fake();
    const reload = heldReload(editing);
    getCleanupMock.mockResolvedValueOnce(answer({ transcriptVersion: 2 }));
    const { result, rerender } = mount({ root: "/a", editing });
    await waitFor(() => expect(editing.reloadForCleanup).toHaveBeenCalledTimes(1));

    // The newer local view's GET fails in transport, so Retry shows while the
    // first recovery still runs for the same root.
    getCleanupMock.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    rerender({ root: "/a", editing: fake({ revision: 1, reloadForCleanup: editing.reloadForCleanup }) });
    await waitFor(() => expect(result.current.refreshFailed).toBe(true));

    act(() => result.current.onRetry());
    await flush();
    expect(editing.reloadForCleanup).toHaveBeenCalledTimes(1);
    expect(result.current.refreshFailed).toBe(false);
    expect(result.current.busy).toBe(true);

    getCleanupMock.mockResolvedValueOnce(answer({ revision: 1 }));
    await act(async () => reload.resolve("loaded"));
    await waitFor(() => expect(result.current.rows).toHaveLength(2));
    expect(result.current.busy).toBe(false);
    expect(result.current.refreshFailed).toBe(false);
    expect(editing.reloadForCleanup).toHaveBeenCalledTimes(1);
    expect(getCleanupMock).toHaveBeenCalledTimes(3);
  });
});

describe("useCleanupReview r5 adversarial: obsolete recoveries after A -> B -> A", () => {
  it("ignores every obsolete recovery after A's latest recovery settles absent", async () => {
    const editingA = fake();
    const reloads = editingA.reloadForCleanup;
    const firstA = heldReload(editingA);
    getCleanupMock.mockResolvedValueOnce(answer({ transcriptVersion: 2 }));
    const { result, rerender } = mount({ root: "/a", editing: editingA });
    await waitFor(() => expect(reloads).toHaveBeenCalledTimes(1));

    const recoveryB = heldReload(editingA);
    getCleanupMock.mockResolvedValueOnce(answer({ transcriptVersion: 2 }));
    rerender({ root: "/b", editing: fake({ reloadForCleanup: reloads }) });
    await waitFor(() => expect(reloads).toHaveBeenCalledTimes(2));

    const secondA = heldReload(editingA);
    getCleanupMock.mockResolvedValueOnce(answer({ transcriptVersion: 2 }));
    rerender({ root: "/a", editing: fake({ reloadForCleanup: reloads }) });
    await waitFor(() => expect(reloads).toHaveBeenCalledTimes(3));

    // A's latest recovery finds no transcript: the review clears and recovery ends.
    await act(async () => secondA.resolve("absent"));
    await flush();
    expect(result.current.busy).toBe(false);
    expect(result.current.refreshFailed).toBe(false);

    // The obsolete recoveries end after it, one failed and one superseded.
    await act(async () => firstA.resolve("failed"));
    await act(async () => recoveryB.resolve("superseded"));
    await flush();
    expect(result.current.refreshFailed).toBe(false);
    expect(result.current.busy).toBe(false);
    expect(result.current.rows).toEqual([]);
    expect(getCleanupMock).toHaveBeenCalledTimes(3);
  });

  it("keeps A's rows and checks when A's first, obsolete recovery ends loaded after the second one", async () => {
    const editingA = fake();
    const reloads = editingA.reloadForCleanup;
    const firstA = heldReload(editingA);
    getCleanupMock.mockResolvedValueOnce(answer({ transcriptVersion: 2 }));
    const { result, rerender } = mount({ root: "/a", editing: editingA });
    await waitFor(() => expect(reloads).toHaveBeenCalledTimes(1));

    getCleanupMock.mockResolvedValueOnce(answer({ transcriptVersion: 2 }));
    // B's recovery loads at once and issues one fresh GET for B. The harness
    // holds that GET open, so it does not take A's queued answer (r6 fix).
    heldGet();
    rerender({ root: "/b", editing: fake({ reloadForCleanup: reloads }) });
    await waitFor(() => expect(reloads).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(getCleanupMock).toHaveBeenCalledTimes(3));

    const secondA = heldReload(editingA);
    getCleanupMock.mockResolvedValueOnce(answer({ transcriptVersion: 2 }));
    rerender({ root: "/a", editing: fake({ reloadForCleanup: reloads }) });
    await waitFor(() => expect(reloads).toHaveBeenCalledTimes(3));
    expect(getCleanupMock.mock.calls.map(([root]) => root)).toEqual(["/a", "/b", "/b", "/a"]);

    getCleanupMock.mockResolvedValueOnce(answer());
    await act(async () => secondA.resolve("loaded"));
    await waitFor(() => expect(result.current.rows).toHaveLength(2));
    act(() => result.current.setAcceptance({ ...result.current.acceptance, ids: ["p1"] }));
    const gets = getCleanupMock.mock.calls.length;

    // The obsolete first recovery for A ends "loaded". It owns nothing, so it
    // must not refetch, empty the rows or clear the user's check.
    await act(async () => firstA.resolve("loaded"));
    await flush();
    expect(getCleanupMock).toHaveBeenCalledTimes(gets);
    expect(result.current.rows).toHaveLength(2);
    expect(result.current.acceptance.ids).toEqual(["p1"]);
    expect(result.current.busy).toBe(false);
  });

  it("leaves A idle when B's latest recovery ends while A is shown with a matched answer", async () => {
    const editingA = fake();
    const reloads = editingA.reloadForCleanup;
    const firstA = heldReload(editingA);
    getCleanupMock.mockResolvedValueOnce(answer({ transcriptVersion: 2 }));
    const { result, rerender } = mount({ root: "/a", editing: editingA });
    await waitFor(() => expect(reloads).toHaveBeenCalledTimes(1));

    const recoveryB = heldReload(editingA);
    getCleanupMock.mockResolvedValueOnce(answer({ transcriptVersion: 2 }));
    rerender({ root: "/b", editing: fake({ reloadForCleanup: reloads }) });
    await waitFor(() => expect(reloads).toHaveBeenCalledTimes(2));

    // Back on A, A's GET matches.
    getCleanupMock.mockResolvedValueOnce(answer());
    rerender({ root: "/a", editing: fake({ reloadForCleanup: reloads }) });
    await waitFor(() => expect(result.current.rows).toHaveLength(2));
    expect(result.current.busy).toBe(false);
    const gets = getCleanupMock.mock.calls.length;

    await act(async () => recoveryB.resolve("loaded"));
    await act(async () => firstA.resolve("failed"));
    await flush();
    expect(getCleanupMock).toHaveBeenCalledTimes(gets);
    expect(result.current.rows).toHaveLength(2);
    expect(result.current.refreshFailed).toBe(false);
    expect(result.current.busy).toBe(false);
  });
});

describe("useCleanupReview r5 adversarial: a matching view ends a recovery that waits for the queue", () => {
  it("does not reload or refetch after the local view changed and matched while edits drained", async () => {
    // An edit is pending when the GET names transcript 2, so the recovery
    // waits for the queue before it calls reloadForCleanup (spec F3).
    const editing = fake({ dirty: true });
    getCleanupMock.mockResolvedValueOnce(answer({ transcriptVersion: 2 }));
    const { result, rerender } = mount({ root: "/a", editing });
    await waitFor(() => expect(getCleanupMock).toHaveBeenCalledTimes(1));
    await sleep(60);
    expect(editing.reloadForCleanup).not.toHaveBeenCalled();

    // The edit is acknowledged. The acknowledged view carries transcript 2,
    // so the local view changed first and its GET matches. Spec F3: "Cancel
    // recovery if the root or local view changes first." "A matching response
    // ends recovery."
    getCleanupMock.mockResolvedValueOnce(answer({ revision: 1, transcriptVersion: 2 }));
    getCleanupMock.mockResolvedValue(answer({ revision: 1, transcriptVersion: 2 }));
    rerender({
      root: "/a",
      editing: fake({
        revision: 1,
        transcriptVersion: 2,
        dirty: false,
        reloadForCleanup: editing.reloadForCleanup,
      }),
    });
    await waitFor(() => expect(result.current.rows).toHaveLength(2));
    act(() => result.current.setAcceptance({ ...result.current.acceptance, ids: ["p1"] }));

    // Give the queue poll (20 ms) time to run.
    await sleep(120);
    await flush();

    // The matched view owns the review: the user's check stays, and no reload
    // or second GET runs for a recovery that the view change cancelled.
    expect({
      checked: result.current.acceptance.ids,
      busy: result.current.busy,
      cleanupGets: getCleanupMock.mock.calls.length,
      reloads: editing.reloadForCleanup.mock.calls.length,
    }).toEqual({ checked: ["p1"], busy: false, cleanupGets: 2, reloads: 0 });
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

/** A getSequence read the test settles by hand. */
function heldRead() {
  let resolve: (value: ServerView) => void = () => undefined;
  let reject: (error: Error) => void = () => undefined;
  const promise = new Promise<ServerView>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  getSequenceMock.mockImplementationOnce(() => promise as never);
  return { resolve, reject };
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

describe("useCleanupReview r5 adversarial: real controller recovery", () => {
  it("adopts the newer view and issues exactly one fresh GET after a mismatch", async () => {
    getSequenceMock.mockResolvedValueOnce(serverView(0, 1) as never);
    getCleanupMock.mockResolvedValueOnce(answer({ transcriptVersion: 2 }));
    getSequenceMock.mockResolvedValueOnce(serverView(0, 2) as never);
    getCleanupMock.mockResolvedValueOnce(answer({ transcriptVersion: 2 }));

    const { result } = mountReal("/a");
    await waitFor(() => expect(result.current.review.rows).toHaveLength(2));
    await sleep(60);

    expect(result.current.editing.transcriptVersion).toBe(2);
    // One mismatched GET and one fresh GET for the adopted tuple (coalesced).
    expect(getCleanupMock).toHaveBeenCalledTimes(2);
    expect(getSequenceMock).toHaveBeenCalledTimes(2);
    expect(result.current.review.busy).toBe(false);
    expect(result.current.review.refreshFailed).toBe(false);
  });

  it("keeps the last view and shows Retry when the reload read fails, and Retry recovers", async () => {
    getSequenceMock.mockResolvedValueOnce(serverView(0, 1) as never);
    getCleanupMock.mockResolvedValueOnce(answer({ transcriptVersion: 2 }));
    getSequenceMock.mockRejectedValueOnce(new TypeError("Failed to fetch"));

    const { result } = mountReal("/a");
    await waitFor(() => expect(result.current.review.refreshFailed).toBe(true));
    expect(result.current.editing.transcriptVersion).toBe(1);
    expect(result.current.editing.document).not.toBeNull();
    expect(result.current.review.rows).toEqual([]);
    expect(result.current.review.busy).toBe(false);

    getSequenceMock.mockResolvedValueOnce(serverView(0, 2) as never);
    getCleanupMock.mockResolvedValueOnce(answer({ transcriptVersion: 2 }));
    act(() => result.current.review.onRetry());
    await waitFor(() => expect(result.current.review.rows).toHaveLength(2));
    expect(result.current.review.refreshFailed).toBe(false);
    expect(getCleanupMock).toHaveBeenCalledTimes(2);
  });

  it("ends recovery without Retry when the reload adopts a view without a transcript", async () => {
    getSequenceMock.mockResolvedValueOnce(serverView(0, 1) as never);
    getCleanupMock.mockResolvedValueOnce(answer({ transcriptVersion: 2 }));
    getSequenceMock.mockResolvedValueOnce(serverView(0, null) as never);

    const { result } = mountReal("/a");
    await waitFor(() => expect(result.current.editing.transcriptVersion).toBeNull());
    await sleep(60);
    expect(result.current.review.refreshFailed).toBe(false);
    expect(result.current.review.busy).toBe(false);
    expect(result.current.review.rows).toEqual([]);
    expect(getCleanupMock).toHaveBeenCalledTimes(1);
  });

  it("leaves project B untouched when A's reload read ends after the switch", async () => {
    getSequenceMock.mockResolvedValueOnce(serverView(0, 1) as never);
    getCleanupMock.mockResolvedValueOnce(answer({ transcriptVersion: 2 }));
    const readA = heldRead();

    const { result, rerender } = mountReal("/a");
    await waitFor(() => expect(getSequenceMock).toHaveBeenCalledTimes(2));
    expect(result.current.review.busy).toBe(true);

    // B has the same tuple and its GET matches. The switch can issue more than
    // one GET for B (one is discarded when the old view clears), so B's answer
    // stays in place for every call.
    getSequenceMock.mockResolvedValueOnce(serverView(0, 1) as never);
    getCleanupMock.mockResolvedValue(answer({ proposals: [filler("b1", 1)] }));
    rerender({ root: "/b" });
    await waitFor(() => expect(result.current.review.rows).toHaveLength(1));
    expect(result.current.review.rows[0]?.id).toBe("b1");
    expect(result.current.review.busy).toBe(false);
    const gets = getCleanupMock.mock.calls.length;
    expect(getCleanupMock.mock.calls.slice(1).every(([root]) => root === "/b")).toBe(true);

    // A's read returns transcript 2 after the switch. It must adopt nothing.
    await act(async () => readA.resolve(serverView(0, 2)));
    await sleep(60);
    expect(result.current.editing.transcriptVersion).toBe(1);
    expect(result.current.review.rows.map((row) => row.id)).toEqual(["b1"]);
    expect(result.current.review.refreshFailed).toBe(false);
    expect(result.current.review.busy).toBe(false);
    expect(getCleanupMock).toHaveBeenCalledTimes(gets);
    expect(getSequenceMock).toHaveBeenCalledTimes(3);
  });

  it("keeps the matched review and its checks when an edit acknowledged during the queue wait moved the view", async () => {
    getSequenceMock.mockResolvedValueOnce(serverView(0, 1) as never);
    const firstGet = heldGet();
    const { result } = mountReal("/a");
    await waitFor(() => expect(result.current.editing.document).not.toBeNull());
    await waitFor(() => expect(getCleanupMock).toHaveBeenCalledTimes(1));

    // The user cuts a word; the answer is held, so the queue is busy.
    let ack: (value: unknown) => void = () => undefined;
    postMock.mockImplementationOnce(
      () => new Promise((resolve) => {
        ack = resolve;
      }) as never,
    );
    act(() => result.current.editing.removeRange(0, 0));
    await waitFor(() => expect(postMock).toHaveBeenCalledTimes(1));
    expect(result.current.editing.dirty).toBe(true);

    // The first GET names transcript 2. The recovery waits for the queue.
    await act(async () => firstGet.resolve(answer({ transcriptVersion: 2 })));
    await sleep(60);
    expect(getSequenceMock).toHaveBeenCalledTimes(1);

    // The edit is acknowledged with revision 1 on transcript 2: the local view
    // changed first, and its GET matches (spec F3).
    getCleanupMock.mockResolvedValue(answer({ revision: 1, transcriptVersion: 2 }));
    const reread = heldRead();
    await act(async () => ack({ ok: true, view: serverView(1, 2) }));
    await waitFor(() => expect(result.current.review.rows).toHaveLength(2));
    act(() =>
      result.current.review.setAcceptance({ ...result.current.review.acceptance, ids: ["p1"] }),
    );
    await sleep(60);

    // Any reload the recovery still issues returns the same view.
    await act(async () => reread.resolve(serverView(1, 2)));
    await sleep(60);

    // The matched view ends the recovery: the check stays, Remove is not busy,
    // and no reload read or second proposal GET follows.
    expect({
      checked: result.current.review.acceptance.ids,
      busy: result.current.review.busy,
      cleanupGets: getCleanupMock.mock.calls.length,
      sequenceReads: getSequenceMock.mock.calls.length,
    }).toEqual({ checked: ["p1"], busy: false, cleanupGets: 2, sequenceReads: 1 });
  });

  it("sends a refused cleanup cut once, clears the checks, and refetches the proposals", async () => {
    getSequenceMock.mockResolvedValueOnce(serverView(0, 1) as never);
    getCleanupMock.mockResolvedValueOnce(answer());
    const { result, setMessage } = mountReal("/a");
    await waitFor(() => expect(result.current.review.rows).toHaveLength(2));

    act(() =>
      result.current.review.setAcceptance({ ...result.current.review.acceptance, ids: ["p1"] }),
    );
    expect(result.current.review.removeCount).toBe(1);

    // The server refuses the cut: the transcript changed (409). The controller
    // reloads the view; the review refetches for the reloaded view.
    postMock.mockResolvedValueOnce({
      ok: false,
      status: 409,
      code: "stale-transcript",
      message: "The transcript changed.",
    } as never);
    getSequenceMock.mockResolvedValueOnce(serverView(0, 2) as never);
    getCleanupMock.mockResolvedValue(answer({ transcriptVersion: 2, proposals: [filler("q1", 3)] }));
    act(() => result.current.review.onRemove());

    await waitFor(() => expect(result.current.review.rows.map((row) => row.id)).toEqual(["q1"]));
    await sleep(60);
    expect(postMock).toHaveBeenCalledTimes(1);
    expect(postMock.mock.calls[0]?.[0].op).toMatchObject({
      kind: "cut",
      cleanup: { transcriptVersion: 1, proposalIds: ["p1"] },
    });
    expect(result.current.review.acceptance.ids).toEqual([]);
    expect(result.current.editing.transcriptVersion).toBe(2);
    expect(setMessage).not.toHaveBeenCalledWith(expect.stringMatching(/^Removed/));
    expect(result.current.review.refreshFailed).toBe(false);
    expect(result.current.review.busy).toBe(false);
  });
});
