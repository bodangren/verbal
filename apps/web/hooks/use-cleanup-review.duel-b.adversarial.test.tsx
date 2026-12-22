// @vitest-environment jsdom
// Duel B adversarial tests for the remediated Cleanup review (76ce660, spec FR3
// F3-F4). The hook runs against a fake SequenceController and a mocked
// GET /api/cleanup, so each test controls the order of the answers, reloads and
// edits.
//
// Spec F3: "Cancel recovery if the root or local view changes first."
// Spec F3: "A second mismatch or failed reload shows 'The transcript changed.
// Refresh Cleanup.' with a retry button."
// Spec F3: "Return 'superseded' on a changed view ... Adopt nothing and let the
// next settled view own the refresh."
import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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

const TEXTS = ["so", "um", "today", "um", "end"];
const WORDS: SourceWord[] = TEXTS.map((text, index) => ({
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

const EMPTY_VIEW: Partial<SequenceController> = {
  sequenceId: null,
  revision: null,
  transcriptVersion: null,
  cleanupInput: null,
};

function filler(id: string, index: number, confidence = 0.95): CleanupProposal {
  return {
    id,
    category: "filler",
    fromIndex: index,
    toIndex: index,
    confidence,
    reason: "filler",
    cover: "punch-in",
  };
}

function answer(
  overrides: Partial<CleanupAnswer> = {},
  proposals: CleanupProposal[] = [filler("p1", 1), filler("p2", 3)],
): CleanupAnswer {
  return {
    sequenceId: "seq-1",
    revision: 0,
    transcriptVersion: 1,
    proposals,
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

async function flush(rounds = 5) {
  for (let round = 0; round < rounds; round += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

beforeEach(() => {
  vi.resetAllMocks();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("duel B: recovery that outlives the view it started for", () => {
  it("shows Retry when the reload fails after an acknowledged edit moved the local view", async () => {
    const editing = fake();
    const reload = heldReload(editing);
    getCleanupMock.mockResolvedValueOnce(answer({ transcriptVersion: 2 }));
    const { result, rerender } = mount({ root: "/a", editing });
    await waitFor(() => expect(editing.reloadForCleanup).toHaveBeenCalledTimes(1));

    // An acknowledged edit moves the local view to revision 1. The server is
    // still on transcript 2, so the refresh for the new view is a mismatch.
    getCleanupMock.mockResolvedValueOnce(answer({ revision: 1, transcriptVersion: 2 }));
    rerender({
      root: "/a",
      editing: fake({ revision: 1, reloadForCleanup: editing.reloadForCleanup }),
    });
    await waitFor(() => expect(getCleanupMock).toHaveBeenCalledTimes(2));
    await flush();

    // The original reload cannot read the server.
    await act(async () => reload.resolve("failed"));
    await flush(10);

    // Spec F3: a failed reload shows Retry. The review must not sit empty and idle.
    expect(result.current.rows).toEqual([]);
    expect(result.current.busy).toBe(false);
    expect(result.current.refreshFailed).toBe(true);
  });

  it("refreshes the new view when the earlier recovery ends as superseded", async () => {
    const editing = fake();
    const reload = heldReload(editing);
    getCleanupMock.mockResolvedValueOnce(answer({ transcriptVersion: 2 }));
    const { result, rerender } = mount({ root: "/a", editing });
    await waitFor(() => expect(editing.reloadForCleanup).toHaveBeenCalledTimes(1));

    // The local view moves on while the recovery waits; its refresh also mismatches.
    getCleanupMock.mockResolvedValueOnce(answer({ revision: 1, transcriptVersion: 2 }));
    rerender({
      root: "/a",
      editing: fake({ revision: 1, reloadForCleanup: editing.reloadForCleanup }),
    });
    await waitFor(() => expect(getCleanupMock).toHaveBeenCalledTimes(2));
    await flush();

    // useSequence answers "superseded" for a changed view: adopt nothing.
    await act(async () => reload.resolve("superseded"));
    await flush(10);

    // Spec F3: "let the next settled view own the refresh". Something must own
    // it: another reload, or Retry. An empty, idle, silent review is a dead end.
    await waitFor(
      () =>
        expect(
          editing.reloadForCleanup.mock.calls.length >= 2 || result.current.refreshFailed,
        ).toBe(true),
      { timeout: 500 },
    );
  });

  it("refreshes a reopened project when its previous recovery ends as superseded", async () => {
    const editingA1 = fake();
    const reloadA1 = heldReload(editingA1);
    getCleanupMock.mockResolvedValueOnce(answer({ transcriptVersion: 2 }));
    const { result, rerender } = mount({ root: "/a", editing: editingA1 });
    await waitFor(() => expect(editingA1.reloadForCleanup).toHaveBeenCalledTimes(1));

    // The user opens B and then reopens A before the first recovery returns.
    rerender({ root: "/b", editing: fake(EMPTY_VIEW) });
    rerender({ root: "/a", editing: fake(EMPTY_VIEW) });
    const editingA2 = fake({ reloadForCleanup: editingA1.reloadForCleanup });
    getCleanupMock.mockResolvedValueOnce(answer({ transcriptVersion: 3 }));
    rerender({ root: "/a", editing: editingA2 });
    await waitFor(() => expect(getCleanupMock.mock.calls.filter((c) => c[0] === "/a").length).toBeGreaterThanOrEqual(2));
    await flush();

    // useSequence answers "superseded" for a read that started in the old epoch.
    await act(async () => reloadA1.resolve("superseded"));
    await flush(10);

    await waitFor(
      () =>
        expect(
          editingA1.reloadForCleanup.mock.calls.length >= 2 || result.current.refreshFailed,
        ).toBe(true),
      { timeout: 500 },
    );
  });
});

describe("duel B: same-content projects and rapid switches (F6)", () => {
  it("never shows another project's rows or checks, whatever order the answers return", async () => {
    // Every project here shares one sequence id, revision and transcript version.
    const a1 = heldGet();
    const { result, rerender } = mount({ root: "/a", editing: fake() });
    await waitFor(() => expect(getCleanupMock).toHaveBeenCalledTimes(1));

    const b1 = heldGet();
    rerender({ root: "/b", editing: fake(EMPTY_VIEW) });
    rerender({ root: "/b", editing: fake() });
    await waitFor(() => expect(getCleanupMock).toHaveBeenLastCalledWith("/b"));

    const a2 = heldGet();
    rerender({ root: "/a", editing: fake(EMPTY_VIEW) });
    rerender({ root: "/a", editing: fake() });
    await waitFor(() => expect(getCleanupMock.mock.calls.filter((c) => c[0] === "/a").length).toBeGreaterThanOrEqual(2));

    // The answers return out of order. Only the latest request (A, second open) lands.
    await act(async () => b1.resolve(answer({}, [filler("pb", 3)])));
    await flush();
    expect(result.current.rows).toEqual([]);
    await act(async () => a1.resolve(answer({}, [filler("pa-old", 1)])));
    await flush();
    expect(result.current.rows).toEqual([]);
    expect(result.current.removeCount).toBe(0);

    await act(async () => a2.resolve(answer({}, [filler("pa-new", 1)])));
    await waitFor(() => expect(result.current.rows.map((row) => row.id)).toEqual(["pa-new"]));
    act(() => result.current.setAcceptance({ ...result.current.acceptance, ids: ["pa-new"] }));
    expect(result.current.removeCount).toBe(1);

    // The user leaves for B again. Its same-tuple answer must not inherit the check.
    const b2 = heldGet();
    rerender({ root: "/b", editing: fake(EMPTY_VIEW) });
    rerender({ root: "/b", editing: fake() });
    expect(result.current.acceptance.ids).toEqual([]);
    expect(result.current.removeCount).toBe(0);
    expect(result.current.rows).toEqual([]);
    await act(async () => b2.resolve(answer({}, [filler("pa-new", 1)])));
    await waitFor(() => expect(result.current.rows).toHaveLength(1));
    expect(result.current.acceptance.ids).toEqual([]);
    expect(result.current.removeCount).toBe(0);
  });

  it("reports no busy state or failure of project A while project B is shown", async () => {
    const editingA = fake();
    heldReload(editingA);
    getCleanupMock.mockResolvedValueOnce(answer({ transcriptVersion: 2 }));
    const { result, rerender } = mount({ root: "/a", editing: editingA });
    await waitFor(() => expect(result.current.busy).toBe(true));

    rerender({ root: "/b", editing: fake(EMPTY_VIEW) });
    getCleanupMock.mockResolvedValueOnce(answer());
    rerender({ root: "/b", editing: fake() });
    await waitFor(() => expect(result.current.rows).toHaveLength(2));
    expect(result.current.busy).toBe(false);
    expect(result.current.refreshFailed).toBe(false);
  });
});

describe("duel B: superseded completion races", () => {
  it("keeps the review empty and idle after a superseded recovery until the newer answer lands", async () => {
    const editing = fake();
    const reload = heldReload(editing);
    getCleanupMock.mockResolvedValueOnce(answer({ transcriptVersion: 2 }));
    const { result, rerender } = mount({ root: "/a", editing });
    await waitFor(() => expect(editing.reloadForCleanup).toHaveBeenCalledTimes(1));

    // The newer view's GET is still pending when the old recovery ends.
    const newer = heldGet();
    rerender({
      root: "/a",
      editing: fake({ revision: 1, reloadForCleanup: editing.reloadForCleanup }),
    });
    await waitFor(() => expect(getCleanupMock).toHaveBeenCalledTimes(2));
    await act(async () => reload.resolve("superseded"));
    await flush(10);
    expect(result.current.rows).toEqual([]);
    expect(result.current.busy).toBe(false);
    expect(result.current.removeCount).toBe(0);

    await act(async () => newer.resolve(answer({ revision: 1 })));
    await waitFor(() => expect(result.current.rows).toHaveLength(2));
    expect(editing.reloadForCleanup).toHaveBeenCalledTimes(1);
  });

  it("ends a loaded recovery with one fresh review after the view moved on", async () => {
    const editing = fake();
    const reload = heldReload(editing);
    getCleanupMock.mockResolvedValueOnce(answer({ transcriptVersion: 2 }));
    const { result, rerender } = mount({ root: "/a", editing });
    await waitFor(() => expect(editing.reloadForCleanup).toHaveBeenCalledTimes(1));

    getCleanupMock.mockResolvedValueOnce(answer({ revision: 1, transcriptVersion: 2 }));
    const moved = fake({ revision: 1, transcriptVersion: 2, reloadForCleanup: editing.reloadForCleanup });
    rerender({ root: "/a", editing: moved });
    await flush();

    getCleanupMock.mockResolvedValue(answer({ revision: 1, transcriptVersion: 2 }));
    await act(async () => reload.resolve("loaded"));
    await waitFor(() => expect(result.current.rows).toHaveLength(2));
    expect(result.current.refreshFailed).toBe(false);
    expect(result.current.busy).toBe(false);
  });
});

describe("duel B: refusal refetch and Retry", () => {
  async function reviewed(editing: Fake = fake()) {
    getCleanupMock.mockResolvedValueOnce(answer());
    const mounted = mount({ root: "/a", editing });
    await waitFor(() => expect(mounted.result.current.rows).toHaveLength(2));
    return { ...mounted, editing };
  }

  function lastOptions(editing: Fake): IntentOptions {
    const call = editing.applyPrepared.mock.calls.at(-1);
    if (call === undefined) throw new Error("nothing was applied");
    return call[2] ?? {};
  }

  it("empties the review during the refusal refetch and restores it after a failed GET and Retry", async () => {
    const { result, editing } = await reviewed();
    act(() => result.current.setAcceptance({ ...result.current.acceptance, ids: ["p1"] }));
    act(() => result.current.onRemove());

    getCleanupMock.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    act(() => lastOptions(editing).onFail?.());
    expect(result.current.rows).toEqual([]);
    expect(result.current.acceptance.ids).toEqual([]);
    await waitFor(() => expect(result.current.refreshFailed).toBe(true));

    getCleanupMock.mockResolvedValueOnce(answer());
    act(() => result.current.onRetry());
    await waitFor(() => expect(result.current.rows).toHaveLength(2));
    expect(result.current.refreshFailed).toBe(false);
    expect(result.current.acceptance.ids).toEqual([]);
  });

  it("restores the review when a refusal lands during a recovery", async () => {
    const { result, editing } = await reviewed();
    act(() => result.current.setAcceptance({ ...result.current.acceptance, ids: ["p1"] }));
    act(() => result.current.onRemove());

    // The refusal refetch finds a newer transcript: recovery starts.
    const reload = heldReload(editing);
    getCleanupMock.mockResolvedValueOnce(answer({ transcriptVersion: 2 }));
    act(() => lastOptions(editing).onFail?.());
    await waitFor(() => expect(editing.reloadForCleanup).toHaveBeenCalledTimes(1));

    // A second refusal arrives while that recovery runs.
    getCleanupMock.mockResolvedValueOnce(answer({ transcriptVersion: 2 }));
    act(() => lastOptions(editing).onFail?.());
    await flush();
    expect(result.current.rows).toEqual([]);
    expect(result.current.busy).toBe(true);

    getCleanupMock.mockResolvedValue(answer());
    await act(async () => reload.resolve("loaded"));
    await waitFor(() => expect(result.current.rows).toHaveLength(2));
    expect(result.current.refreshFailed).toBe(false);
    expect(result.current.busy).toBe(false);
    expect(editing.reloadForCleanup).toHaveBeenCalledTimes(1);
  });

  it("sends nothing after the view moved, even when a row was checked before", async () => {
    const { result, rerender, editing } = await reviewed();
    act(() => result.current.setAcceptance({ ...result.current.acceptance, ids: ["p1", "p2"] }));
    expect(result.current.removeCount).toBe(2);

    const next = heldGet();
    rerender({ root: "/a", editing: fake({ revision: 1, reloadForCleanup: editing.reloadForCleanup, applyPrepared: editing.applyPrepared }) });
    expect(result.current.removeCount).toBe(0);
    expect(result.current.acceptance.ids).toEqual([]);
    act(() => result.current.onRemove());
    expect(editing.applyPrepared).not.toHaveBeenCalled();

    await act(async () => next.resolve(answer({ revision: 1 })));
    await waitFor(() => expect(result.current.rows).toHaveLength(2));
    expect(result.current.acceptance.ids).toEqual([]);
    act(() => result.current.onRemove());
    expect(editing.applyPrepared).not.toHaveBeenCalled();
  });

  it("keeps the slider when the proposals refresh within a project", async () => {
    const { result, rerender, editing } = await reviewed();
    act(() => result.current.setAcceptance({ ...result.current.acceptance, aggressiveness: 0.8 }));
    getCleanupMock.mockResolvedValueOnce(answer({ revision: 1 }));
    rerender({ root: "/a", editing: fake({ revision: 1, reloadForCleanup: editing.reloadForCleanup }) });
    await waitFor(() => expect(result.current.rows).toHaveLength(2));
    expect(result.current.acceptance.aggressiveness).toBe(0.8);
    expect(result.current.acceptance.ids).toEqual([]);
  });
});
