// @vitest-environment jsdom
// Phase 2 adversarial round 4 (audited HEAD bb22507) for the Cleanup recovery
// (spec F3). The hook runs against a fake SequenceController and a mocked
// GET /api/cleanup, so each test controls the order of the answers and reloads.
//
// The probes attack the fourth remediation: the answeredKeyRef guard on the
// failed branch and the answeredKeyRef + openGetKeyRef guard on the superseded
// branch. Spec F3: "Cancel recovery if the root or local view changes first."
// "An absent transcript clears the review and ends recovery."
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

beforeEach(() => {
  vi.resetAllMocks();
});

describe("useCleanupReview r4 adversarial: an absent transcript ends recovery", () => {
  it("shows no Retry when a stale reload ends superseded after the newer view settled absent", async () => {
    const editing = fake();
    const reload = heldReload(editing);
    // The first read names transcript 2, so a recovery starts.
    getCleanupMock.mockResolvedValueOnce(answer({ transcriptVersion: 2 }));
    const { result, rerender } = mount({ root: "/a", editing });
    await waitFor(() => expect(editing.reloadForCleanup).toHaveBeenCalledTimes(1));

    // The local view moves on. Its GET settles with the 404 of an absent
    // transcript, which clears the review and ends recovery (spec F3).
    getCleanupMock.mockRejectedValueOnce(new Error("no transcript at /a"));
    rerender({
      root: "/a",
      editing: fake({ revision: 1, reloadForCleanup: editing.reloadForCleanup }),
    });
    await waitFor(() => expect(getCleanupMock).toHaveBeenCalledTimes(2));
    await flush();
    expect(result.current.refreshFailed).toBe(false);

    // The obsolete reload ends superseded. The real controller returns this
    // because the local view version changed (use-sequence.ts:1241-1250).
    await act(async () => reload.resolve("superseded"));
    await flush();

    // The settled absent view owns the review: no "The transcript changed" alert.
    expect(result.current.refreshFailed).toBe(false);
    expect(result.current.rows).toEqual([]);
    expect(result.current.busy).toBe(false);
  });

  it("shows no Retry when a stale reload fails after the newer view settled absent", async () => {
    const editing = fake();
    const reload = heldReload(editing);
    getCleanupMock.mockResolvedValueOnce(answer({ transcriptVersion: 2 }));
    const { result, rerender } = mount({ root: "/a", editing });
    await waitFor(() => expect(editing.reloadForCleanup).toHaveBeenCalledTimes(1));

    getCleanupMock.mockRejectedValueOnce(new Error("no transcript at /a"));
    rerender({
      root: "/a",
      editing: fake({ revision: 1, reloadForCleanup: editing.reloadForCleanup }),
    });
    await waitFor(() => expect(getCleanupMock).toHaveBeenCalledTimes(2));
    await flush();
    expect(result.current.refreshFailed).toBe(false);

    // The real controller returns "failed" for a null read before it checks
    // for supersession (use-sequence.ts:1240), so a stale failure is reachable.
    await act(async () => reload.resolve("failed"));
    await flush();

    expect(result.current.refreshFailed).toBe(false);
    expect(result.current.rows).toEqual([]);
  });
});

describe("useCleanupReview r4 adversarial: a stale failed reload while the newer GET is open", () => {
  it("shows no Retry while the newer view's GET is open and keeps it off when that GET matches", async () => {
    const editing = fake();
    const reload = heldReload(editing);
    getCleanupMock.mockResolvedValueOnce(answer({ transcriptVersion: 2 }));
    const { result, rerender } = mount({ root: "/a", editing });
    await waitFor(() => expect(editing.reloadForCleanup).toHaveBeenCalledTimes(1));

    const newer = heldGet();
    rerender({
      root: "/a",
      editing: fake({ revision: 1, reloadForCleanup: editing.reloadForCleanup }),
    });
    await waitFor(() => expect(getCleanupMock).toHaveBeenCalledTimes(2));

    // The obsolete reload fails while the GET of the newer view is open. Spec
    // F3 cancels a recovery when the local view changes first, so the open GET
    // owns the next step, the same as on the superseded branch.
    await act(async () => reload.resolve("failed"));
    await flush();
    expect(result.current.refreshFailed).toBe(false);

    await act(async () => newer.resolve(answer({ revision: 1 })));
    await waitFor(() => expect(result.current.rows).toHaveLength(2));
    expect(result.current.refreshFailed).toBe(false);
    expect(editing.reloadForCleanup).toHaveBeenCalledTimes(1);
  });
});

describe("useCleanupReview r4 adversarial: recovery hands over to the newer view", () => {
  it("shows Retry when a stale reload fails after the newer view also mismatched", async () => {
    const editing = fake();
    const reload = heldReload(editing);
    getCleanupMock.mockResolvedValueOnce(answer({ transcriptVersion: 2 }));
    const { result, rerender } = mount({ root: "/a", editing });
    await waitFor(() => expect(editing.reloadForCleanup).toHaveBeenCalledTimes(1));

    getCleanupMock.mockResolvedValueOnce(answer({ revision: 1, transcriptVersion: 2 }));
    rerender({
      root: "/a",
      editing: fake({ revision: 1, reloadForCleanup: editing.reloadForCleanup }),
    });
    await waitFor(() => expect(getCleanupMock).toHaveBeenCalledTimes(2));
    await flush();
    // The running recovery owns the mismatch of the newer view.
    expect(result.current.refreshFailed).toBe(false);
    expect(result.current.busy).toBe(true);

    await act(async () => reload.resolve("failed"));
    await waitFor(() => expect(result.current.refreshFailed).toBe(true));
    expect(result.current.busy).toBe(false);
    expect(result.current.rows).toEqual([]);
  });

  it("shows Retry when a stale reload ends superseded after the newer view also mismatched", async () => {
    const editing = fake();
    const reload = heldReload(editing);
    getCleanupMock.mockResolvedValueOnce(answer({ transcriptVersion: 2 }));
    const { result, rerender } = mount({ root: "/a", editing });
    await waitFor(() => expect(editing.reloadForCleanup).toHaveBeenCalledTimes(1));

    getCleanupMock.mockResolvedValueOnce(answer({ revision: 1, transcriptVersion: 2 }));
    rerender({
      root: "/a",
      editing: fake({ revision: 1, reloadForCleanup: editing.reloadForCleanup }),
    });
    await waitFor(() => expect(getCleanupMock).toHaveBeenCalledTimes(2));
    await flush();

    await act(async () => reload.resolve("superseded"));
    await waitFor(() => expect(result.current.refreshFailed).toBe(true));
    expect(result.current.busy).toBe(false);
  });

  it("shows Retry when a stale reload ends superseded after the newer view's GET failed", async () => {
    const editing = fake();
    const reload = heldReload(editing);
    getCleanupMock.mockResolvedValueOnce(answer({ transcriptVersion: 2 }));
    const { result, rerender } = mount({ root: "/a", editing });
    await waitFor(() => expect(editing.reloadForCleanup).toHaveBeenCalledTimes(1));

    getCleanupMock.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    rerender({
      root: "/a",
      editing: fake({ revision: 1, reloadForCleanup: editing.reloadForCleanup }),
    });
    await waitFor(() => expect(result.current.refreshFailed).toBe(true));

    await act(async () => reload.resolve("superseded"));
    await flush();
    expect(result.current.refreshFailed).toBe(true);
    expect(result.current.busy).toBe(false);
  });

  it("refetches once and settles when the Retry reload loads after a failed recovery", async () => {
    const editing = fake();
    editing.reloadForCleanup.mockResolvedValueOnce("failed");
    getCleanupMock.mockResolvedValueOnce(answer({ transcriptVersion: 2 }));
    const { result } = mount({ root: "/a", editing });
    await waitFor(() => expect(result.current.refreshFailed).toBe(true));
    expect(getCleanupMock).toHaveBeenCalledTimes(1);

    // Retry restarts the reload and fetch. The reload adopts nothing new here,
    // and the one fresh GET matches the local tuple.
    editing.reloadForCleanup.mockResolvedValueOnce("loaded");
    getCleanupMock.mockResolvedValueOnce(answer());
    act(() => result.current.onRetry());
    await waitFor(() => expect(result.current.rows).toHaveLength(2));
    expect(result.current.refreshFailed).toBe(false);
    expect(editing.reloadForCleanup).toHaveBeenCalledTimes(2);
    expect(getCleanupMock).toHaveBeenCalledTimes(2);
  });
});

describe("useCleanupReview r4 adversarial: A -> B -> A with two recoveries", () => {
  it("keeps A busy and silent while A's second recovery runs after its first one ends", async () => {
    const editingA = fake();
    const firstA = heldReload(editingA);
    getCleanupMock.mockResolvedValueOnce(answer({ transcriptVersion: 2 }));
    const { result, rerender } = mount({ root: "/a", editing: editingA });
    await waitFor(() => expect(editingA.reloadForCleanup).toHaveBeenCalledTimes(1));

    // Project B also mismatches, so B starts its own recovery.
    const editingB = fake({ reloadForCleanup: editingA.reloadForCleanup });
    const recoveryB = heldReload(editingA);
    getCleanupMock.mockResolvedValueOnce(answer({ transcriptVersion: 2 }));
    rerender({ root: "/b", editing: editingB });
    await waitFor(() => expect(editingA.reloadForCleanup).toHaveBeenCalledTimes(2));

    // Back on A, A mismatches again and starts a second recovery for A.
    const secondA = heldReload(editingA);
    getCleanupMock.mockResolvedValueOnce(answer({ transcriptVersion: 2 }));
    rerender({ root: "/a", editing: fake({ reloadForCleanup: editingA.reloadForCleanup }) });
    await waitFor(() => expect(editingA.reloadForCleanup).toHaveBeenCalledTimes(3));
    expect(result.current.busy).toBe(true);

    // A's first, obsolete recovery ends while A's second one still runs.
    await act(async () => firstA.resolve("superseded"));
    await flush();

    // The second recovery owns the next step: the review stays busy and shows
    // no "The transcript changed" alert until that recovery ends.
    expect(result.current.busy).toBe(true);
    expect(result.current.refreshFailed).toBe(false);

    await act(async () => recoveryB.resolve("superseded"));
    getCleanupMock.mockResolvedValueOnce(answer());
    await act(async () => secondA.resolve("loaded"));
    await waitFor(() => expect(result.current.rows).toHaveLength(2));
    expect(result.current.refreshFailed).toBe(false);
    expect(result.current.busy).toBe(false);
  });
});

describe("useCleanupReview r4 adversarial: same-content projects stay bound to their root", () => {
  it("drops A's late recovery outcome and late GET on project B with the same tuple", async () => {
    const editing = fake();
    const reloadA = heldReload(editing);
    getCleanupMock.mockResolvedValueOnce(answer({ transcriptVersion: 2 }));
    const { result, rerender } = mount({ root: "/a", editing });
    await waitFor(() => expect(editing.reloadForCleanup).toHaveBeenCalledTimes(1));

    // B has the same sequence id, revision and transcript version as A.
    const getB = heldGet();
    rerender({ root: "/b", editing: fake({ reloadForCleanup: editing.reloadForCleanup }) });
    await waitFor(() => expect(getCleanupMock).toHaveBeenCalledTimes(2));
    expect(getCleanupMock).toHaveBeenLastCalledWith("/b");
    expect(result.current.busy).toBe(false);

    // A's recovery fails and ends after the switch. It must not touch B.
    await act(async () => reloadA.resolve("failed"));
    await flush();
    expect(result.current.refreshFailed).toBe(false);
    expect(getCleanupMock).toHaveBeenCalledTimes(2);

    await act(async () => getB.resolve(answer({ proposals: [filler("b1", 1)] })));
    await waitFor(() => expect(result.current.rows).toHaveLength(1));
    expect(result.current.rows[0]?.id).toBe("b1");
    expect(result.current.refreshFailed).toBe(false);
    expect(editing.reloadForCleanup).toHaveBeenCalledTimes(1);
  });
});
