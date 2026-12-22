// @vitest-environment jsdom
// Phase 2 adversarial round 8 (audited HEAD e92c787) for the Cleanup recovery
// (spec F3). The eighth remediation clears reloadRef by identity and, when a
// Retry adopts a reload that served an older view and that reload settles
// "superseded", starts one fresh reload F after the old read
// (use-cleanup-review.ts:231-263). Review A (review-a-e92c787 F1) reports, by
// code reading, that F runs after end(), so a matching GET during F does not
// end it, and F's "loaded" outcome refetches over the matched review.
//
// Part one runs the hook on a fake SequenceController whose reloads the test
// settles by hand. Part two runs the hook on the real useSequence controller
// with only the HTTP calls mocked; every HTTP call stays open until the test
// settles it.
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

function allOpen<T>(list: Held<T>[]): number {
  return list.filter((entry) => !entry.settled).length;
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
 * R1 reload L1 in flight (key k0); an acknowledged edit moves the view to k1
 * (revision 1); the k1 GET fails in transport: Retry shows. Retry: R2 adopts L1.
 */
async function retryAdoptsOldReload() {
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

  act(() => hook.result.current.onRetry());
  await flush();
  // R2 adopted L1: no second reload.
  expect(reloadCalls).toHaveLength(1);
  return { ...hook, reloads, reloadCalls, maxOpen, gets };
}

/**
 * Review A F1 path up to the match: after the Retry, a second acknowledged edit
 * moves the view to k2 (revision 2) and its GET opens; L1 settles superseded,
 * so the fresh reload F starts; the k2 GET matches; the user checks p1.
 */
async function matchDuringFreshReload() {
  const hook = await retryAdoptsOldReload();
  const { result, rerender, reloads, reloadCalls, gets } = hook;
  rerender({ root: "/a", editing: fakeWith(reloads, { revision: 2 }) });
  await waitFor(() => expect(gets).toHaveLength(3));
  await act(async () => reloadCalls[0]!.resolve("superseded"));
  await flush();
  await waitFor(() => expect(reloadCalls).toHaveLength(2));
  await act(async () => gets[2]!.resolve(answer({ revision: 2 })));
  await waitFor(() => expect(result.current.rows).toHaveLength(2));
  act(() => result.current.setAcceptance({ ...result.current.acceptance, ids: ["p1"] }));
  await flush();
  return hook;
}

describe("useCleanupReview r8 adversarial: the fresh Retry reload on a fake controller", () => {
  it("Review A F1: a match during the fresh reload ends it; F's 'loaded' outcome refetches nothing and keeps the checks", async () => {
    const { result, reloadCalls, gets, maxOpen } = await matchDuringFreshReload();
    expect(result.current.acceptance.ids).toEqual(["p1"]);

    await act(async () => reloadCalls[1]!.resolve("loaded"));
    await flush();
    await sleep(60);

    // Spec F3: "A matching response ends recovery."
    expect({
      gets: gets.length,
      rows: result.current.rows.map((row) => row.id),
      ids: result.current.acceptance.ids,
      removeCount: result.current.removeCount,
      pending: result.current.pending,
      refreshFailed: result.current.refreshFailed,
      busy: result.current.busy,
      reloads: reloadCalls.length,
      maxOpenReloads: maxOpen.get("/a"),
    }).toEqual({
      gets: 3,
      rows: ["p1", "p2"],
      ids: ["p1"],
      removeCount: 1,
      pending: false,
      refreshFailed: false,
      busy: false,
      reloads: 2,
      maxOpenReloads: 1,
    });
  });

  it("Review A F1: the user's check survives F's 'loaded' outcome even after any refetch for the same view answers", async () => {
    const { result, reloadCalls, gets } = await matchDuringFreshReload();
    await act(async () => reloadCalls[1]!.resolve("loaded"));
    await flush();
    await sleep(60);
    // Any extra GET answers the same server view.
    for (const entry of gets.filter((call) => !call.settled)) {
      await act(async () => entry.resolve(answer({ revision: 2 })));
    }
    await flush();
    await sleep(30);
    expect({
      rows: result.current.rows.map((row) => row.id),
      ids: result.current.acceptance.ids,
      removeCount: result.current.removeCount,
    }).toEqual({ rows: ["p1", "p2"], ids: ["p1"], removeCount: 1 });
  });

  it("Review A F1: while the fresh reload reads, the review is busy, so removal is disabled (spec.md:94)", async () => {
    const { result, reloadCalls } = await matchDuringFreshReload();
    // F still reads.
    expect(openCount(reloadCalls, "/a")).toBe(1);
    expect(result.current.busy).toBe(true);
  });

  it("Review A F1 (no match yet): while the fresh reload reads with no open GET, the review is busy and shows no Retry", async () => {
    const { result, reloadCalls, gets } = await retryAdoptsOldReload();
    // The view stays on k1; L1 served k0 and settles superseded; F starts.
    await act(async () => reloadCalls[0]!.resolve("superseded"));
    await flush();
    await waitFor(() => expect(reloadCalls).toHaveLength(2));
    expect(allOpen(gets)).toBe(0);
    expect({ busy: result.current.busy, refreshFailed: result.current.refreshFailed }).toEqual({
      busy: true,
      refreshFailed: false,
    });
  });

  it.each(["failed", "superseded"] as const)(
    "match during the fresh reload, then F settles %s: rows and checks kept, no Retry, no extra GET",
    async (outcome) => {
      const { result, reloadCalls, gets, maxOpen } = await matchDuringFreshReload();

      await act(async () => reloadCalls[1]!.resolve(outcome));
      await flush();
      await sleep(60);

      expect({
        gets: gets.length,
        rows: result.current.rows.map((row) => row.id),
        ids: result.current.acceptance.ids,
        refreshFailed: result.current.refreshFailed,
        busy: result.current.busy,
        reloads: reloadCalls.length,
        maxOpenReloads: maxOpen.get("/a"),
      }).toEqual({
        gets: 3,
        rows: ["p1", "p2"],
        ids: ["p1"],
        refreshFailed: false,
        busy: false,
        reloads: 2,
        maxOpenReloads: 1,
      });
    },
  );

  it.each(["failed", "superseded"] as const)(
    "no match: F settles %s; the review is never stranded, and the next Retry recovers with one reload at a time",
    async (outcome) => {
      const { result, reloadCalls, gets, maxOpen } = await retryAdoptsOldReload();
      await act(async () => reloadCalls[0]!.resolve("superseded"));
      await flush();
      await waitFor(() => expect(reloadCalls).toHaveLength(2));
      expect(stranded(result.current, allOpen(gets))).toBe(false);

      await act(async () => reloadCalls[1]!.resolve(outcome));
      await flush();
      await sleep(60);
      expect(stranded(result.current, allOpen(gets))).toBe(false);
      expect(result.current.refreshFailed).toBe(true);
      expect(result.current.busy).toBe(false);

      // The next press restarts the reload and the fetch (spec F3). The server
      // now sits on revision 1: every reload loads, and the GET for the view
      // answers the match.
      act(() => result.current.onRetry());
      for (let round = 0; round < 5; round += 1) {
        await flush();
        await sleep(30);
        for (const entry of reloadCalls.filter((call) => !call.settled)) {
          await act(async () => entry.resolve("loaded"));
        }
        const open = gets.filter((entry) => !entry.settled);
        for (const entry of open) {
          await act(async () => entry.resolve(answer({ revision: 1 })));
        }
      }
      await flush();
      await sleep(30);

      expect({
        rows: result.current.rows.map((row) => row.id),
        refreshFailed: result.current.refreshFailed,
        busy: result.current.busy,
        maxOpenReloads: maxOpen.get("/a"),
        openGets: allOpen(gets),
      }).toEqual({ rows: ["p1", "p2"], refreshFailed: false, busy: false, maxOpenReloads: 1, openGets: 0 });
    },
  );

  it("no match: F settles absent; the review settles empty with no Retry, no GET and no further reload", async () => {
    const { result, reloadCalls, gets, maxOpen } = await retryAdoptsOldReload();
    await act(async () => reloadCalls[0]!.resolve("superseded"));
    await flush();
    await waitFor(() => expect(reloadCalls).toHaveLength(2));

    await act(async () => reloadCalls[1]!.resolve("absent"));
    await flush();
    await sleep(60);

    // Spec F3: "An absent transcript clears the review and ends recovery."
    expect({
      rows: result.current.rows,
      ids: result.current.acceptance.ids,
      refreshFailed: result.current.refreshFailed,
      busy: result.current.busy,
      gets: gets.length,
      reloads: reloadCalls.length,
      maxOpenReloads: maxOpen.get("/a"),
    }).toEqual({ rows: [], ids: [], refreshFailed: false, busy: false, gets: 2, reloads: 2, maxOpenReloads: 1 });
  });

  it("Retry pressed while the fresh reload reads starts no second concurrent reload", async () => {
    const { result, reloadCalls, gets, maxOpen } = await retryAdoptsOldReload();
    await act(async () => reloadCalls[0]!.resolve("superseded"));
    await flush();
    await waitFor(() => expect(reloadCalls).toHaveLength(2));

    for (let press = 0; press < 3; press += 1) {
      act(() => result.current.onRetry());
      await flush();
      await sleep(30);
      expect(openCount(reloadCalls, "/a")).toBe(1);
    }
    await act(async () => reloadCalls[1]!.resolve("loaded"));
    await flush();
    await sleep(30);
    for (const entry of gets.filter((call) => !call.settled)) {
      await act(async () => entry.resolve(answer({ revision: 1 })));
    }
    await flush();
    await sleep(30);
    expect({
      rows: result.current.rows.length,
      refreshFailed: result.current.refreshFailed,
      busy: result.current.busy,
      maxOpenReloads: maxOpen.get("/a"),
      openGets: allOpen(gets),
    }).toEqual({ rows: 2, refreshFailed: false, busy: false, maxOpenReloads: 1, openGets: 0 });
  });

  it("mismatch for k2 during the fresh reload: the automatic recovery adopts F, and no second reload opens", async () => {
    const { result, rerender, reloads, reloadCalls, gets, maxOpen } = await retryAdoptsOldReload();
    rerender({ root: "/a", editing: fakeWith(reloads, { revision: 2 }) });
    await waitFor(() => expect(gets).toHaveLength(3));
    await act(async () => reloadCalls[0]!.resolve("superseded"));
    await flush();
    await waitFor(() => expect(reloadCalls).toHaveLength(2));
    // The k2 GET answers another view.
    await act(async () => gets[2]!.resolve(answer({ revision: 2, transcriptVersion: 2 })));
    await flush();
    await sleep(30);
    expect(openCount(reloadCalls, "/a")).toBe(1);
    expect(stranded(result.current, allOpen(gets))).toBe(false);

    await act(async () => reloadCalls[1]!.resolve("loaded"));
    await flush();
    await sleep(30);
    for (const entry of gets.filter((call) => !call.settled)) {
      await act(async () => entry.resolve(answer({ revision: 2 })));
    }
    await flush();
    await sleep(30);
    expect({
      rows: result.current.rows.length,
      refreshFailed: result.current.refreshFailed,
      busy: result.current.busy,
      maxOpenReloads: maxOpen.get("/a"),
    }).toEqual({ rows: 2, refreshFailed: false, busy: false, maxOpenReloads: 1 });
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

/**
 * Real controller, Review A F1 path: R1 reload L1 (reads[1]) in flight; an
 * edit is acknowledged on revision 1; that GET fails in transport; Retry
 * adopts L1; a second edit is acknowledged on revision 2 and its GET opens;
 * L1 settles (the controller answers superseded); the fresh read F opens.
 */
async function realFreshReloadReads() {
  const hook = mountReal("/a");
  const { result, reads, gets } = hook;
  await waitFor(() => expect(reads).toHaveLength(1));
  await act(async () => reads[0]!.resolve(serverView(0, 1)));
  await waitFor(() => expect(result.current.editing.document).not.toBeNull());
  await waitFor(() => expect(gets).toHaveLength(1));
  await act(async () => gets[0]!.resolve(answer({ transcriptVersion: 2 })));
  await waitFor(() => expect(reads).toHaveLength(2));

  const first = heldPost();
  act(() => result.current.editing.removeRange(0, 0));
  await waitFor(() => expect(postMock).toHaveBeenCalledTimes(1));
  await act(async () => first.resolve({ ok: true, view: serverView(1, 2) }));
  await waitFor(() => expect(result.current.editing.dirty).toBe(false));
  await waitFor(() => expect(gets).toHaveLength(2));
  await act(async () => gets[1]!.reject(new TypeError("Failed to fetch")));
  await waitFor(() => expect(result.current.review.refreshFailed).toBe(true));

  act(() => result.current.review.onRetry());
  await flush();
  await sleep(40);
  expect(reads).toHaveLength(2);

  const second = heldPost();
  act(() => result.current.editing.removeRange(0, 0));
  await waitFor(() => expect(postMock).toHaveBeenCalledTimes(2));
  await act(async () => second.resolve({ ok: true, view: serverView(2, 2) }));
  await waitFor(() => expect(result.current.editing.dirty).toBe(false));
  await waitFor(() => expect(gets).toHaveLength(3));

  // L1 began before both edits; the controller answers superseded.
  await act(async () => reads[1]!.resolve(serverView(2, 2)));
  await flush();
  await sleep(40);
  return hook;
}

describe("useCleanupReview r8 adversarial: the fresh Retry reload on the real controller", () => {
  it("the fresh read opens after the adopted read settles, never beside it", async () => {
    const { reads } = await realFreshReloadReads();
    // Records the e92c787 behaviour the next tests rely on: F is reads[2].
    expect({ reads: reads.length, open: openCount(reads, "/a") }).toEqual({ reads: 3, open: 1 });
  });

  it("Review A F1: a match during the fresh read ends it; F's settle refetches nothing and keeps the checks", async () => {
    const { result, reads, gets } = await realFreshReloadReads();
    await act(async () => gets[2]!.resolve(answer({ revision: 2, transcriptVersion: 2 })));
    await waitFor(() => expect(result.current.review.rows).toHaveLength(2));
    act(() =>
      result.current.review.setAcceptance({ ...result.current.review.acceptance, ids: ["p1"] }),
    );
    await flush();

    // F answers the same server view; the real controller adopts it: "loaded".
    await act(async () => reads[2]!.resolve(serverView(2, 2)));
    await flush();
    await sleep(80);

    expect({
      gets: gets.length,
      rows: result.current.review.rows.map((row) => row.id),
      ids: result.current.review.acceptance.ids,
      removeCount: result.current.review.removeCount,
      pending: result.current.review.pending,
      refreshFailed: result.current.review.refreshFailed,
      busy: result.current.review.busy,
      reads: reads.length,
    }).toEqual({
      gets: 3,
      rows: ["p1", "p2"],
      ids: ["p1"],
      removeCount: 1,
      pending: false,
      refreshFailed: false,
      busy: false,
      reads: 3,
    });
  });

  it("Review A F1: after the match, while the fresh read is open, the review is busy (removal disabled)", async () => {
    const { result, reads, gets } = await realFreshReloadReads();
    await act(async () => gets[2]!.resolve(answer({ revision: 2, transcriptVersion: 2 })));
    await waitFor(() => expect(result.current.review.rows).toHaveLength(2));
    expect(openCount(reads, "/a")).toBe(1);
    expect(result.current.review.busy).toBe(true);
  });

  it("match during the fresh read, then F fails in transport: rows and checks kept, no Retry", async () => {
    const { result, reads, gets } = await realFreshReloadReads();
    await act(async () => gets[2]!.resolve(answer({ revision: 2, transcriptVersion: 2 })));
    await waitFor(() => expect(result.current.review.rows).toHaveLength(2));
    act(() =>
      result.current.review.setAcceptance({ ...result.current.review.acceptance, ids: ["p2"] }),
    );
    await act(async () => reads[2]!.reject(new TypeError("Failed to fetch")));
    await flush();
    await sleep(80);
    expect({
      gets: gets.length,
      rows: result.current.review.rows.length,
      ids: result.current.review.acceptance.ids,
      refreshFailed: result.current.review.refreshFailed,
    }).toEqual({ gets: 3, rows: 2, ids: ["p2"], refreshFailed: false });
  });
});
