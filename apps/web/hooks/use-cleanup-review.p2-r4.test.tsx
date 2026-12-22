// @vitest-environment jsdom
// Phase 2 remediation r4 regression tests for the Cleanup recovery (spec F3).
// The hook runs against a fake SequenceController and a mocked
// GET /api/cleanup, so each test controls the order of the answers and reloads.
//
// Review A duel F1: a failed reload must not mark a view that already settled
// with a matching answer. Review A F2: a Retry that ends superseded with no
// open GET must offer Retry again, so the review never sits empty and silent.
import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { CleanupProposal } from "@verbal/cleanup";
import {
  createSequence,
  project as projectSequence,
  recordedCutInput,
  type Operation,
  type SequenceItem,
  type SequenceState,
  type SourceWord,
} from "@verbal/sequence";
import { getCleanup, type CleanupAnswer } from "../lib/api-client";
import { useCleanupReview } from "./use-cleanup-review";
import type { CleanupInput, IntentOptions, SequenceController } from "./use-sequence";

vi.mock("../lib/api-client", () => ({
  getCleanup: vi.fn(),
  getSequence: vi.fn(),
  postSequenceOperation: vi.fn(),
}));

const getCleanupMock = vi.mocked(getCleanup);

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
  const promise = new Promise<CleanupAnswer>((res) => {
    resolve = res;
  });
  getCleanupMock.mockImplementationOnce(() => promise);
  return { resolve };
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

beforeEach(() => {
  vi.resetAllMocks();
});

describe("useCleanupReview r4: a failed reload never marks a settled matched view", () => {
  it("keeps refreshFailed off and the rows enabled when the held reload fails after the view settled matched", async () => {
    const editing = fake();
    const reload = heldReload(editing);
    // The first read names transcript 2, so a recovery starts.
    getCleanupMock.mockResolvedValueOnce(answer({ transcriptVersion: 2 }));
    const { result, rerender } = mount({ root: "/a", editing });
    await waitFor(() => expect(editing.reloadForCleanup).toHaveBeenCalledTimes(1));

    // An acknowledged edit moves the local view to revision 1. Its GET matches,
    // so the review settles with rows for the view on screen.
    getCleanupMock.mockResolvedValueOnce(answer({ revision: 1 }));
    rerender({
      root: "/a",
      editing: fake({ revision: 1, reloadForCleanup: editing.reloadForCleanup }),
    });
    await waitFor(() => expect(result.current.rows).toHaveLength(2));
    expect(result.current.refreshFailed).toBe(false);

    // The held reload fails late. It belonged to the view that started it.
    await act(async () => reload.resolve("failed"));
    await flush();

    // Spec F3: cancel a recovery when the local view changed first. The
    // settled review stays enabled and no alert shows over correct rows.
    expect(result.current.refreshFailed).toBe(false);
    expect(result.current.busy).toBe(false);
    expect(result.current.rows).toHaveLength(2);
    act(() => result.current.setAcceptance({ ...result.current.acceptance, ids: ["p1"] }));
    expect(result.current.removeCount).toBe(1);
  });

  it("keeps refreshFailed off when a superseded reload lands after the view settled matched", async () => {
    const editing = fake();
    const reload = heldReload(editing);
    getCleanupMock.mockResolvedValueOnce(answer({ transcriptVersion: 2 }));
    const { result, rerender } = mount({ root: "/a", editing });
    await waitFor(() => expect(editing.reloadForCleanup).toHaveBeenCalledTimes(1));

    getCleanupMock.mockResolvedValueOnce(answer({ revision: 1 }));
    rerender({
      root: "/a",
      editing: fake({ revision: 1, reloadForCleanup: editing.reloadForCleanup }),
    });
    await waitFor(() => expect(result.current.rows).toHaveLength(2));

    await act(async () => reload.resolve("superseded"));
    await flush();

    // A settled matched answer needs no alert over its rows.
    expect(result.current.refreshFailed).toBe(false);
    expect(result.current.rows).toHaveLength(2);
  });

  it("keeps refreshFailed off while the newer view's GET is open when the old reload ends superseded", async () => {
    const editing = fake();
    const reload = heldReload(editing);
    getCleanupMock.mockResolvedValueOnce(answer({ transcriptVersion: 2 }));
    const { result, rerender } = mount({ root: "/a", editing });
    await waitFor(() => expect(editing.reloadForCleanup).toHaveBeenCalledTimes(1));

    // The newer view's GET is still open when the old recovery ends.
    const newer = heldGet();
    rerender({
      root: "/a",
      editing: fake({ revision: 1, reloadForCleanup: editing.reloadForCleanup }),
    });
    await waitFor(() => expect(getCleanupMock).toHaveBeenCalledTimes(2));

    await act(async () => reload.resolve("superseded"));
    await flush();

    // The open GET owns the next step, so no alert shows while it runs.
    expect(result.current.refreshFailed).toBe(false);
    expect(result.current.rows).toEqual([]);

    await act(async () => newer.resolve(answer({ revision: 1 })));
    await waitFor(() => expect(result.current.rows).toHaveLength(2));
    expect(result.current.refreshFailed).toBe(false);
    expect(editing.reloadForCleanup).toHaveBeenCalledTimes(1);
  });
});

describe("useCleanupReview r4: a Retry that ends superseded offers Retry again", () => {
  it("shows Retry when a Retry reload ends superseded after a failed GET with no mismatch", async () => {
    const editing = fake();
    // The proposal GET fails as a transport error, so no mismatch is known.
    getCleanupMock.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    const { result } = mount({ root: "/a", editing });
    await waitFor(() => expect(result.current.refreshFailed).toBe(true));
    expect(result.current.rows).toEqual([]);

    // The user clicks Retry. A concurrent same-tuple adopt supersedes that
    // reload, and no GET is open to own the refresh.
    editing.reloadForCleanup.mockResolvedValueOnce("superseded");
    act(() => result.current.onRetry());
    await waitFor(() => expect(result.current.refreshFailed).toBe(true));
    await flush();

    // Spec F3: the review never sits empty, idle and silent. Retry shows.
    expect(editing.reloadForCleanup).toHaveBeenCalledTimes(1);
    expect(result.current.rows).toEqual([]);
    expect(result.current.busy).toBe(false);
  });

  it("keeps Retry quiet when the Retry reload ends superseded but a GET for the view is open", async () => {
    const editing = fake();
    getCleanupMock.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    const { result, rerender } = mount({ root: "/a", editing });
    await waitFor(() => expect(result.current.refreshFailed).toBe(true));

    // The view moves on, its GET runs open, and the Retry reload ends superseded.
    const newer = heldGet();
    rerender({
      root: "/a",
      editing: fake({ revision: 1, reloadForCleanup: editing.reloadForCleanup }),
    });
    await waitFor(() => expect(getCleanupMock).toHaveBeenCalledTimes(2));
    editing.reloadForCleanup.mockResolvedValueOnce("superseded");
    act(() => result.current.onRetry());
    await flush();

    // The open GET owns the next step, so no alert shows over its wait.
    expect(result.current.refreshFailed).toBe(false);
    expect(result.current.rows).toEqual([]);

    await act(async () => newer.resolve(answer({ revision: 1 })));
    await waitFor(() => expect(result.current.rows).toHaveLength(2));
    expect(result.current.refreshFailed).toBe(false);
  });
});
