// @vitest-environment jsdom
// Phase 2 adversarial round 7 (audited HEAD edc7726) for the Cleanup recovery
// (spec F3). The seventh remediation lets Retry supersede a running recovery,
// adopts an in-flight reload for the same root (reloadRef), and hands over
// Retry on every exit that does not fetch. Part one runs the hook on a fake
// SequenceController whose reloads the test settles by hand. Part two runs the
// hook on the real useSequence controller with only the HTTP calls mocked, and
// every HTTP call stays open until the test settles it.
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
import { useCleanupReview, type CleanupReviewController } from "./use-cleanup-review";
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

/** One call that the test settles by hand. */
type Held<T> = {
  root: string;
  settled: boolean;
  resolve: (value: T) => void;
  reject: (error: Error) => void;
};

/** A mock body that records every call and keeps it open until the test settles it. */
function controlled<T>(list: Held<T>[], maxOpen?: Map<string, number>) {
  return (root?: string): Promise<T> =>
    new Promise<T>((res, rej) => {
      const entry: Held<T> = {
        root: root ?? "",
        settled: false,
        resolve: (value) => {
          entry.settled = true;
          res(value);
        },
        reject: (error) => {
          entry.settled = true;
          rej(error);
        },
      };
      list.push(entry);
      if (maxOpen !== undefined) {
        const open = openCount(list, entry.root);
        maxOpen.set(entry.root, Math.max(maxOpen.get(entry.root) ?? 0, open));
      }
    });
}

function openCount<T>(list: Held<T>[], root: string): number {
  return list.filter((entry) => entry.root === root && !entry.settled).length;
}

type Props = { root: string | null; editing: SequenceController };

function mount(initial: Props) {
  const setMessage = vi.fn<(message: string | null) => void>();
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

/**
 * The spec F3 invariant: a review with no settled answer is never idle and
 * silent. It shows Retry, is busy, or has an open GET that owns the next step.
 */
function stranded(review: CleanupReviewController, openGets: number): boolean {
  return (
    review.rows.length === 0 &&
    review.pending &&
    !review.busy &&
    !review.refreshFailed &&
    openGets === 0
  );
}

function allOpen<T>(list: Held<T>[]): number {
  return list.filter((entry) => !entry.settled).length;
}

beforeEach(() => {
  vi.resetAllMocks();
  // A GET with no queued answer stays open, so every call gets a Promise.
  getCleanupMock.mockImplementation(() => new Promise<CleanupAnswer>(() => undefined));
});

// ---------------------------------------------------------------------------
// Part one: the hook on a fake controller.
// ---------------------------------------------------------------------------

function fakeWith(reloads: Fake["reloadForCleanup"], overrides: Partial<SequenceController> = {}): Fake {
  return {
    sequenceId: "seq-1",
    revision: 0,
    transcriptVersion: 1,
    dirty: false,
    cleanupInput: inputFor(PLAIN),
    reloadForCleanup: reloads,
    applyPrepared: vi.fn<ApplyFn>(),
    ...overrides,
  } as unknown as Fake;
}

/**
 * A mismatch starts the automatic recovery R1 and its reload L1 (held). An
 * acknowledged edit moves the view to revision 1, and that view's GET fails in
 * transport: Retry shows while L1 still reads.
 */
async function retryVisibleWhileReloading() {
  const reloadCalls: Held<Outcome>[] = [];
  const maxOpen = new Map<string, number>();
  const reloads = vi.fn<ReloadFn>(controlled(reloadCalls, maxOpen));
  const gets: Held<CleanupAnswer>[] = [];
  getCleanupMock.mockImplementation(controlled(gets));
  const hook = mount({ root: "/a", editing: fakeWith(reloads) });
  await waitFor(() => expect(gets).toHaveLength(1));
  await act(async () => gets[0]!.resolve(answer({ transcriptVersion: 2 })));
  await waitFor(() => expect(reloadCalls).toHaveLength(1));

  hook.rerender({ root: "/a", editing: fakeWith(reloads, { revision: 1 }) });
  await waitFor(() => expect(gets).toHaveLength(2));
  await act(async () => gets[1]!.reject(new TypeError("Failed to fetch")));
  await waitFor(() => expect(hook.result.current.refreshFailed).toBe(true));
  expect(hook.result.current.busy).toBe(true);
  return { ...hook, reloads, reloadCalls, maxOpen, gets };
}

/** Settles every open reload with `outcome`, also the ones each settle starts. */
async function settleReloads(list: Held<Outcome>[], outcome: Outcome) {
  for (let round = 0; round < 5; round += 1) {
    const open = list.filter((entry) => !entry.settled);
    if (open.length === 0) return;
    await act(async () => {
      for (const entry of open) entry.resolve(outcome);
    });
    await flush();
    await sleep(30);
  }
}

describe("useCleanupReview r7 adversarial: Retry on a fake controller", () => {
  it("Retry pressed three times while the reload reads runs one reload at a time and ends in the matched review", async () => {
    const { result, reloadCalls, maxOpen, gets } = await retryVisibleWhileReloading();

    for (let press = 0; press < 3; press += 1) {
      act(() => result.current.onRetry());
      await flush(3);
      expect(result.current.refreshFailed).toBe(false);
      expect(result.current.busy).toBe(true);
    }
    expect(openCount(reloadCalls, "/a")).toBe(1);

    await settleReloads(reloadCalls, "loaded");
    await waitFor(() => expect(gets).toHaveLength(3));
    await act(async () => gets[2]!.resolve(answer({ revision: 1 })));
    await flush();

    expect({
      maxOpenReloads: maxOpen.get("/a"),
      gets: gets.length,
      rows: result.current.rows.map((row) => row.id),
      refreshFailed: result.current.refreshFailed,
      busy: result.current.busy,
    }).toEqual({ maxOpenReloads: 1, gets: 3, rows: ["p1", "p2"], refreshFailed: false, busy: false });
  });

  it.each(["failed", "superseded"] as const)(
    "Retry during an in-flight reload that ends %s shows Retry again, and the next press reloads afresh",
    async (outcome) => {
      const { result, reloadCalls, maxOpen, gets } = await retryVisibleWhileReloading();

      act(() => result.current.onRetry());
      await flush();
      await act(async () => reloadCalls[0]!.resolve(outcome));
      await flush();
      await sleep(30);

      expect(stranded(result.current, allOpen(gets))).toBe(false);
      // A failed reload shows Retry. A superseded adopted reload of an older
      // view starts one fresh reload at once (r8): busy, and no Retry.
      expect(result.current.refreshFailed).toBe(outcome === "failed");
      expect(result.current.busy).toBe(outcome === "superseded");

      act(() => result.current.onRetry());
      await flush();
      expect(reloadCalls).toHaveLength(2);
      await settleReloads(reloadCalls, "loaded");
      await waitFor(() => expect(gets).toHaveLength(3));
      await act(async () => gets[2]!.resolve(answer({ revision: 1 })));
      await flush();
      expect(result.current.rows).toHaveLength(2);
      expect(result.current.refreshFailed).toBe(false);
      expect(result.current.busy).toBe(false);
      expect(maxOpen.get("/a")).toBe(1);
    },
  );

  it("Retry then a root switch: B's matched review and its checks survive A's late reload", async () => {
    const { result, rerender, reloads, reloadCalls, gets } = await retryVisibleWhileReloading();

    act(() => result.current.onRetry());
    await flush();
    rerender({ root: "/b", editing: fakeWith(reloads) });
    await waitFor(() => expect(gets).toHaveLength(3));
    await act(async () => gets[2]!.resolve(answer({ proposals: [filler("b1", 1)] })));
    await waitFor(() => expect(result.current.rows.map((row) => row.id)).toEqual(["b1"]));
    act(() => result.current.setAcceptance({ ...result.current.acceptance, ids: ["b1"] }));

    await act(async () => reloadCalls[0]!.resolve("loaded"));
    await flush();
    await sleep(60);

    expect({
      rows: result.current.rows.map((row) => row.id),
      ids: result.current.acceptance.ids,
      removeCount: result.current.removeCount,
      getRoots: gets.map((entry) => entry.root),
      reloadRoots: reloadCalls.map((entry) => entry.root),
      busy: result.current.busy,
      refreshFailed: result.current.refreshFailed,
    }).toEqual({
      rows: ["b1"],
      ids: ["b1"],
      removeCount: 1,
      getRoots: ["/a", "/a", "/b"],
      reloadRoots: ["/a"],
      busy: false,
      refreshFailed: false,
    });
  });

  it("Retry then a root switch whose GET is still open: A's late reload fetches nothing for B", async () => {
    const { result, rerender, reloads, reloadCalls, gets } = await retryVisibleWhileReloading();

    act(() => result.current.onRetry());
    await flush();
    rerender({ root: "/b", editing: fakeWith(reloads) });
    await waitFor(() => expect(gets).toHaveLength(3));
    await act(async () => reloadCalls[0]!.resolve("loaded"));
    await flush();
    await sleep(60);
    expect(gets).toHaveLength(3);

    await act(async () => gets[2]!.resolve(answer({ proposals: [filler("b1", 1)] })));
    await flush();
    expect(result.current.rows.map((row) => row.id)).toEqual(["b1"]);
    expect(result.current.busy).toBe(false);
    expect(result.current.refreshFailed).toBe(false);
    expect(gets).toHaveLength(3);
  });

  it("Retry then a match: the user's checks survive the adopted reload that settles later", async () => {
    const { result, rerender, reloads, reloadCalls, gets } = await retryVisibleWhileReloading();

    act(() => result.current.onRetry());
    await flush();
    // A second acknowledged edit moves the view; its GET matches.
    rerender({ root: "/a", editing: fakeWith(reloads, { revision: 2 }) });
    await waitFor(() => expect(gets).toHaveLength(3));
    await act(async () => gets[2]!.resolve(answer({ revision: 2 })));
    await waitFor(() => expect(result.current.rows).toHaveLength(2));
    expect(result.current.busy).toBe(false);
    act(() => result.current.setAcceptance({ ...result.current.acceptance, ids: ["p1"] }));

    await act(async () => reloadCalls[0]!.resolve("loaded"));
    await flush();
    await sleep(60);

    expect({
      ids: result.current.acceptance.ids,
      removeCount: result.current.removeCount,
      rows: result.current.rows.length,
      gets: gets.length,
      reloads: reloadCalls.length,
      busy: result.current.busy,
      refreshFailed: result.current.refreshFailed,
    }).toEqual({ ids: ["p1"], removeCount: 1, rows: 2, gets: 3, reloads: 1, busy: false, refreshFailed: false });
  });

  it("Retry then an absent reload: the review clears, settles, and offers no Retry", async () => {
    const { result, reloadCalls, gets } = await retryVisibleWhileReloading();

    act(() => result.current.onRetry());
    await flush();
    await act(async () => reloadCalls[0]!.resolve("absent"));
    await flush();
    await sleep(60);

    expect({
      rows: result.current.rows,
      busy: result.current.busy,
      refreshFailed: result.current.refreshFailed,
      gets: gets.length,
      reloads: reloadCalls.length,
    }).toEqual({ rows: [], busy: false, refreshFailed: false, gets: 2, reloads: 1 });
  });

  it("Retry then an absent transcript for a newer view: the adopted reload fetches nothing over it", async () => {
    const { result, rerender, reloads, reloadCalls, gets } = await retryVisibleWhileReloading();

    act(() => result.current.onRetry());
    await flush();
    rerender({ root: "/a", editing: fakeWith(reloads, { revision: 2 }) });
    await waitFor(() => expect(gets).toHaveLength(3));
    await act(async () => gets[2]!.reject(new Error("No transcript for this project")));
    await flush();
    expect(result.current.busy).toBe(false);

    await act(async () => reloadCalls[0]!.resolve("loaded"));
    await flush();
    await sleep(60);
    expect({
      rows: result.current.rows,
      busy: result.current.busy,
      refreshFailed: result.current.refreshFailed,
      gets: gets.length,
    }).toEqual({ rows: [], busy: false, refreshFailed: false, gets: 3 });
  });

  it("refused edit during the Retry reload: never empty and silent, and the next press recovers", async () => {
    const { result, rerender, reloads, reloadCalls, gets, maxOpen } = await retryVisibleWhileReloading();

    act(() => result.current.onRetry());
    await flush();
    // An edit queues and is refused (422) with no view change.
    rerender({ root: "/a", editing: fakeWith(reloads, { revision: 1, dirty: true }) });
    await flush();
    rerender({ root: "/a", editing: fakeWith(reloads, { revision: 1, dirty: false }) });
    // The real controller answers "superseded" for a read that overlapped pending work.
    await act(async () => reloadCalls[0]!.resolve("superseded"));
    await flush();
    await sleep(60);
    expect(stranded(result.current, allOpen(gets))).toBe(false);

    if (result.current.refreshFailed) {
      act(() => result.current.onRetry());
      await flush();
    }
    await settleReloads(reloadCalls, "loaded");
    await waitFor(() => expect(allOpen(gets)).toBe(1));
    const open = gets.find((entry) => !entry.settled)!;
    await act(async () => open.resolve(answer({ revision: 1 })));
    await flush();
    expect(result.current.rows).toHaveLength(2);
    expect(result.current.refreshFailed).toBe(false);
    expect(result.current.busy).toBe(false);
    expect(maxOpen.get("/a")).toBe(1);
  });

  it("Review A F2: A -> B -> A, then Retry while A's newer reload reads, starts no second concurrent reload for A", async () => {
    const reloadCalls: Held<Outcome>[] = [];
    const reloads = vi.fn<ReloadFn>(controlled(reloadCalls));
    const gets: Held<CleanupAnswer>[] = [];
    getCleanupMock.mockImplementation(controlled(gets));
    const { result, rerender } = mount({ root: "/a", editing: fakeWith(reloads) });

    // A mismatches: R1 reloads A (LA1).
    await waitFor(() => expect(gets).toHaveLength(1));
    await act(async () => gets[0]!.resolve(answer({ transcriptVersion: 2 })));
    await waitFor(() => expect(reloadCalls).toHaveLength(1));
    // B mismatches: R2 reloads B (LB).
    rerender({ root: "/b", editing: fakeWith(reloads) });
    await waitFor(() => expect(gets).toHaveLength(2));
    await act(async () => gets[1]!.resolve(answer({ transcriptVersion: 2 })));
    await waitFor(() => expect(reloadCalls).toHaveLength(2));
    // Back on A, A mismatches again: R3 reloads A (LA2).
    rerender({ root: "/a", editing: fakeWith(reloads) });
    await waitFor(() => expect(gets).toHaveLength(3));
    await act(async () => gets[2]!.resolve(answer({ transcriptVersion: 2 })));
    await waitFor(() => expect(reloadCalls).toHaveLength(3));
    expect(reloadCalls.map((entry) => entry.root)).toEqual(["/a", "/b", "/a"]);

    // The obsolete LA1 and LB settle (the real controller: superseded).
    await act(async () => reloadCalls[0]!.resolve("superseded"));
    await act(async () => reloadCalls[1]!.resolve("superseded"));
    await flush();
    expect(openCount(reloadCalls, "/a")).toBe(1);

    // An acknowledged edit moves A's view; its GET fails in transport: Retry shows.
    rerender({ root: "/a", editing: fakeWith(reloads, { revision: 1 }) });
    await waitFor(() => expect(gets).toHaveLength(4));
    await act(async () => gets[3]!.reject(new TypeError("Failed to fetch")));
    await waitFor(() => expect(result.current.refreshFailed).toBe(true));

    act(() => result.current.onRetry());
    await flush();
    await sleep(30);
    // One reload per view: LA2 still reads, so Retry must not start a second one now.
    expect(openCount(reloadCalls, "/a")).toBe(1);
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

/** Mounts the real controller with every sequence read and cleanup GET held. */
function mountReal(initialRoot: string | null) {
  const reads: Held<ServerView>[] = [];
  const gets: Held<CleanupAnswer>[] = [];
  getSequenceMock.mockImplementation(controlled(reads) as never);
  getCleanupMock.mockImplementation(controlled(gets));
  const setMessage = vi.fn<(message: string | null) => void>();
  const hook = renderHook(
    ({ root }: { root: string | null }) => {
      const editing = useSequence(root);
      const review = useCleanupReview(root, editing, setMessage);
      return { editing, review };
    },
    { initialProps: { root: initialRoot } },
  );
  return { ...hook, reads, gets, setMessage };
}

/** Answers every later read and GET at once: the server sits on `view` and `cleanup`. */
function serverSettlesOn(
  reads: Held<ServerView>[],
  gets: Held<CleanupAnswer>[],
  view: ServerView,
  cleanup: CleanupAnswer,
) {
  getSequenceMock.mockImplementation(((root: string) => {
    reads.push({ root, settled: true, resolve: () => undefined, reject: () => undefined });
    return Promise.resolve(view);
  }) as never);
  getCleanupMock.mockImplementation((root?: string) => {
    gets.push({ root: root ?? "", settled: true, resolve: () => undefined, reject: () => undefined });
    return Promise.resolve(cleanup);
  });
}

/**
 * Real controller: A's first GET names transcript 2, so the automatic recovery
 * R1 reloads (read L1, held). An edit is acknowledged on revision 1 and
 * transcript 2 while L1 reads; that view's GET fails in transport: Retry shows.
 */
async function realRetryVisibleWhileReloading() {
  const hook = mountReal("/a");
  const { result, reads, gets } = hook;
  await waitFor(() => expect(reads).toHaveLength(1));
  await act(async () => reads[0]!.resolve(serverView(0, 1)));
  await waitFor(() => expect(result.current.editing.document).not.toBeNull());
  await waitFor(() => expect(gets).toHaveLength(1));
  await act(async () => gets[0]!.resolve(answer({ transcriptVersion: 2 })));
  await waitFor(() => expect(reads).toHaveLength(2));
  expect(result.current.review.busy).toBe(true);

  const post = heldPost();
  act(() => result.current.editing.removeRange(0, 0));
  await waitFor(() => expect(postMock).toHaveBeenCalledTimes(1));
  await act(async () => post.resolve({ ok: true, view: serverView(1, 2) }));
  await waitFor(() => expect(result.current.editing.dirty).toBe(false));
  await waitFor(() => expect(gets).toHaveLength(2));
  await act(async () => gets[1]!.reject(new TypeError("Failed to fetch")));
  await waitFor(() => expect(result.current.review.refreshFailed).toBe(true));
  expect(openCount(reads, "/a")).toBe(1);
  return hook;
}

describe("useCleanupReview r7 adversarial: real controller", () => {
  it("Review A F1: one Retry press during a reload that began before the view moved restarts the reload and fetch", async () => {
    const { result, reads, gets } = await realRetryVisibleWhileReloading();

    act(() => result.current.review.onRetry());
    await flush();
    await sleep(40);
    // L1 answers; its read began before the acknowledged edit moved the view.
    const l1 = reads[1]!;
    serverSettlesOn(reads, gets, serverView(1, 2), answer({ revision: 1, transcriptVersion: 2 }));
    await act(async () => l1.resolve(serverView(1, 2)));
    await flush();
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

  it("Review A F1 bound: the press never leaves an empty idle review without Retry, and a second press recovers", async () => {
    const { result, reads, gets } = await realRetryVisibleWhileReloading();

    act(() => result.current.review.onRetry());
    await flush();
    await sleep(40);
    const l1 = reads[1]!;
    await act(async () => l1.resolve(serverView(1, 2)));
    await flush();
    await sleep(60);
    expect(stranded(result.current.review, allOpen(gets))).toBe(false);
    expect(openCount(reads, "/a")).toBeLessThanOrEqual(1);

    serverSettlesOn(reads, gets, serverView(1, 2), answer({ revision: 1, transcriptVersion: 2 }));
    // The fresh reload (r8) may still read: the server answers it now.
    for (const entry of reads.filter((call) => !call.settled)) {
      await act(async () => entry.resolve(serverView(1, 2)));
    }
    if (result.current.review.refreshFailed) {
      act(() => result.current.review.onRetry());
    }
    await waitFor(() => expect(result.current.review.rows).toHaveLength(2));
    await sleep(60);
    expect(result.current.review.refreshFailed).toBe(false);
    expect(result.current.review.busy).toBe(false);
  });

  it("Retry then a match: checks made on the matched review survive the adopted reload", async () => {
    const { result, reads, gets } = await realRetryVisibleWhileReloading();

    act(() => result.current.review.onRetry());
    await flush();
    // A second edit is acknowledged; its GET matches.
    const post = heldPost();
    act(() => result.current.editing.removeRange(0, 0));
    await waitFor(() => expect(postMock).toHaveBeenCalledTimes(2));
    await act(async () => post.resolve({ ok: true, view: serverView(2, 2) }));
    await waitFor(() => expect(gets).toHaveLength(3));
    await act(async () => gets[2]!.resolve(answer({ revision: 2, transcriptVersion: 2 })));
    await waitFor(() => expect(result.current.review.rows).toHaveLength(2));
    act(() =>
      result.current.review.setAcceptance({ ...result.current.review.acceptance, ids: ["p2"] }),
    );

    await act(async () => reads[1]!.resolve(serverView(2, 2)));
    await flush();
    await sleep(80);

    expect({
      ids: result.current.review.acceptance.ids,
      removeCount: result.current.review.removeCount,
      rows: result.current.review.rows.length,
      gets: gets.length,
      reads: reads.length,
      busy: result.current.review.busy,
      refreshFailed: result.current.review.refreshFailed,
    }).toEqual({ ids: ["p2"], removeCount: 1, rows: 2, gets: 3, reads: 2, busy: false, refreshFailed: false });
  });

  it.each(["reload first", "refusal read first"] as const)(
    "refused edit during a Retry reload (%s): the review recovers with no Retry left and no stranded state",
    async (order) => {
      const hook = mountReal("/a");
      const { result, reads, gets } = hook;
      await waitFor(() => expect(reads).toHaveLength(1));
      await act(async () => reads[0]!.resolve(serverView(0, 1)));
      await waitFor(() => expect(gets).toHaveLength(1));
      await act(async () => gets[0]!.resolve(answer({ transcriptVersion: 2 })));
      await waitFor(() => expect(reads).toHaveLength(2));
      // The automatic reload fails: Retry shows.
      await act(async () => reads[1]!.reject(new TypeError("Failed to fetch")));
      await waitFor(() => expect(result.current.review.refreshFailed).toBe(true));

      act(() => result.current.review.onRetry());
      await waitFor(() => expect(reads).toHaveLength(3));
      // A cut is refused (422) while the Retry reload reads.
      const post = heldPost();
      act(() => result.current.editing.removeRange(0, 0));
      await waitFor(() => expect(postMock).toHaveBeenCalledTimes(1));
      await act(async () =>
        post.resolve({ ok: false, status: 422, code: "invalid-op", message: "Nothing to cut." }),
      );
      await waitFor(() => expect(reads).toHaveLength(4));
      const retryRead = reads[2]!;
      const refusalRead = reads[3]!;
      if (order === "reload first") {
        await act(async () => retryRead.resolve(serverView(0, 2)));
        await flush();
        expect(stranded(result.current.review, allOpen(gets))).toBe(false);
        await act(async () => refusalRead.resolve(serverView(0, 2)));
      } else {
        await act(async () => refusalRead.resolve(serverView(0, 2)));
        await flush();
        await act(async () => retryRead.resolve(serverView(0, 2)));
      }
      await flush();
      await waitFor(() => expect(allOpen(gets)).toBe(1));
      const open = gets.find((entry) => !entry.settled)!;
      await act(async () => open.resolve(answer({ transcriptVersion: 2 })));
      await flush();
      await sleep(60);

      expect({
        rows: result.current.review.rows.length,
        refreshFailed: result.current.review.refreshFailed,
        busy: result.current.review.busy,
        openReads: allOpen(reads),
      }).toEqual({ rows: 2, refreshFailed: false, busy: false, openReads: 0 });
    },
  );

  /**
   * A -> B -> A with a reload in flight on each visit. The obsolete LA1 settles
   * after LA2 started. An edit then moves A's view, its GET fails in
   * transport, and the user presses Retry while LA2 still reads.
   */
  async function abaRetryWhileNewerReloadReads() {
    const hook = mountReal("/a");
    const { result, rerender, reads, gets } = hook;
    const readsFor = (root: string) => reads.filter((entry) => entry.root === root);
    // A root switch renders once with the old view before the controller clears
    // it, so a stale GET can open for the new root. The hook discards it; the
    // test answers the newest open GET for the root.
    const newestOpenGet = (root: string) =>
      gets.filter((entry) => entry.root === root && !entry.settled).at(-1);

    // A: load, mismatch, R1 reload LA1 held.
    await waitFor(() => expect(reads).toHaveLength(1));
    await act(async () => reads[0]!.resolve(serverView(0, 1)));
    await waitFor(() => expect(gets).toHaveLength(1));
    await act(async () => gets[0]!.resolve(answer({ transcriptVersion: 2 })));
    await waitFor(() => expect(readsFor("/a")).toHaveLength(2));
    const la1 = readsFor("/a")[1]!;

    // B: load, mismatch, R2 reload LB held.
    rerender({ root: "/b" });
    await waitFor(() => expect(readsFor("/b")).toHaveLength(1));
    const bGetsBefore = gets.length;
    await act(async () => readsFor("/b")[0]!.resolve(serverView(0, 1)));
    await waitFor(() => expect(gets.length).toBeGreaterThan(bGetsBefore));
    await act(async () => newestOpenGet("/b")!.resolve(answer({ transcriptVersion: 2 })));
    await waitFor(() => expect(readsFor("/b")).toHaveLength(2));
    const lb = readsFor("/b")[1]!;

    // Back on A: load, mismatch, R3 reload LA2 held.
    rerender({ root: "/a" });
    await waitFor(() => expect(readsFor("/a")).toHaveLength(3));
    const aGetsBefore = gets.length;
    await act(async () => readsFor("/a")[2]!.resolve(serverView(0, 1)));
    await waitFor(() => expect(gets.length).toBeGreaterThan(aGetsBefore));
    await act(async () => newestOpenGet("/a")!.resolve(answer({ transcriptVersion: 2 })));
    await waitFor(() => expect(readsFor("/a")).toHaveLength(4));

    // The obsolete LA1 and LB settle; the controller answers superseded.
    await act(async () => la1.resolve(serverView(0, 2)));
    await act(async () => lb.resolve(serverView(0, 2)));
    await flush();
    expect(openCount(reads, "/a")).toBe(1);

    // An edit is acknowledged on A; that view's GET fails in transport.
    const post = heldPost();
    act(() => result.current.editing.removeRange(0, 0));
    await waitFor(() => expect(postMock).toHaveBeenCalledTimes(1));
    const ackGetsBefore = gets.length;
    await act(async () => post.resolve({ ok: true, view: serverView(1, 2) }));
    await waitFor(() => expect(gets.length).toBeGreaterThan(ackGetsBefore));
    await act(async () => newestOpenGet("/a")!.reject(new TypeError("Failed to fetch")));
    await waitFor(() => expect(result.current.review.refreshFailed).toBe(true));
    expect(openCount(reads, "/a")).toBe(1);

    act(() => result.current.review.onRetry());
    await flush();
    await sleep(30);
    return hook;
  }

  it("Review A F2: A -> B -> A, then Retry while A's newer reload reads, sends no second concurrent read for A", async () => {
    const { reads } = await abaRetryWhileNewerReloadReads();
    // One reload per view: LA2 still reads, so Retry must not open a second read for A.
    expect(openCount(reads, "/a")).toBe(1);
  });

  it("Review A F2 end state: after A -> B -> A and Retry, A ends in its matched review with no Retry, at most after a second press", async () => {
    const { result, reads, gets } = await abaRetryWhileNewerReloadReads();
    const open = reads.filter((entry) => !entry.settled);
    serverSettlesOn(reads, gets, serverView(1, 2), answer({ revision: 1, transcriptVersion: 2 }));
    for (const entry of open) {
      await act(async () => entry.resolve(serverView(1, 2)));
      await flush();
    }
    await sleep(150);
    await flush();
    if (result.current.review.refreshFailed) {
      act(() => result.current.review.onRetry());
      await sleep(150);
      await flush();
    }
    expect({
      rows: result.current.review.rows.length,
      refreshFailed: result.current.review.refreshFailed,
      busy: result.current.review.busy,
      pending: result.current.review.pending,
    }).toEqual({ rows: 2, refreshFailed: false, busy: false, pending: false });
  });
});
