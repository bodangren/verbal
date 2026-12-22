// @vitest-environment jsdom
// Adversarial tests for the bound Cleanup review (spec FR3, F2-F4). The hook
// runs against a fake SequenceController and a mocked GET /api/cleanup, so
// each test controls the order of the answers, the reloads and the edits.
//
// Spec F3: "Disable removal during a pending edit or refresh. On refusal,
// clear choices, reload the view and fetch proposals again."
// Spec F3: "If the latest GET returns a different tuple, keep the review empty
// and disable removal. ... Cancel recovery if the root or local view changes
// first."
import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CleanupProposal } from "@verbal/cleanup";
import {
  createSequence,
  project as projectSequence,
  recordedCutInput,
  resolveCut,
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

function inputFor(state: SequenceState, words: SourceWord[] = WORDS): CleanupInput {
  const projection = projectSequence(state, words.map((word) => ({ ...word })));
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

describe("useCleanupReview: tuple binding (F3)", () => {
  it("discards the answer of an older tuple and shows only the newer one", async () => {
    const first = heldGet();
    const editing = fake();
    const { result, rerender } = mount({ root: "/a", editing });
    await waitFor(() => expect(getCleanupMock).toHaveBeenCalledTimes(1));

    getCleanupMock.mockResolvedValueOnce(answer({ revision: 1 }, [filler("p1", 3)]));
    rerender({ root: "/a", editing: fake({ revision: 1 }) });
    await waitFor(() => expect(result.current.rows.map((row) => row.id)).toEqual(["p1"]));

    // The late answer for revision 0 names other proposals and must not land.
    await act(async () => first.resolve(answer({ revision: 0 }, [filler("p9", 1)])));
    await flush();

    expect(result.current.rows.map((row) => row.words)).toEqual(["um"]);
    expect(result.current.rows[0]?.atSeconds).toBe(1.5);
    expect(editing.reloadForCleanup).not.toHaveBeenCalled();
  });

  it.each([
    ["a new transcript at the same revision", { transcriptVersion: 2 }],
    ["another sequence id", { sequenceId: "seq-other" }],
    ["a newer revision", { revision: 4 }],
  ])("reloads once and fetches once after %s", async (_name, mismatch) => {
    const editing = fake();
    getCleanupMock.mockResolvedValueOnce(answer(mismatch));
    getCleanupMock.mockResolvedValueOnce(answer());
    const { result } = mount({ root: "/a", editing });

    await waitFor(() => expect(result.current.rows).toHaveLength(2));
    expect(editing.reloadForCleanup).toHaveBeenCalledTimes(1);
    expect(editing.reloadForCleanup).toHaveBeenCalledWith("/a");
    expect(getCleanupMock).toHaveBeenCalledTimes(2);
    expect(result.current.refreshFailed).toBe(false);
  });

  it("keeps the review empty and removal off while a mismatch recovers", async () => {
    const editing = fake();
    const reload = heldReload(editing);
    getCleanupMock.mockResolvedValueOnce(answer({ transcriptVersion: 2 }));
    const { result } = mount({ root: "/a", editing });

    await waitFor(() => expect(editing.reloadForCleanup).toHaveBeenCalledTimes(1));
    act(() => result.current.setAcceptance({ ...result.current.acceptance, ids: ["p1", "p2"] }));
    expect(result.current.rows).toEqual([]);
    expect(result.current.removeCount).toBe(0);
    expect(result.current.busy).toBe(true);

    getCleanupMock.mockResolvedValueOnce(answer());
    await act(async () => reload.resolve("loaded"));
    await waitFor(() => expect(result.current.rows).toHaveLength(2));
    expect(result.current.acceptance.ids).toEqual([]);
  });

  it("shows Retry after a second mismatch, stops, and Retry reloads and fetches once", async () => {
    const editing = fake();
    getCleanupMock.mockResolvedValue(answer({ transcriptVersion: 9 }));
    const { result } = mount({ root: "/a", editing });

    await waitFor(() => expect(result.current.refreshFailed).toBe(true));
    await flush(10);
    expect(editing.reloadForCleanup).toHaveBeenCalledTimes(1);
    expect(getCleanupMock).toHaveBeenCalledTimes(2);
    expect(result.current.rows).toEqual([]);

    getCleanupMock.mockReset();
    getCleanupMock.mockResolvedValue(answer());
    act(() => result.current.onRetry());

    await waitFor(() => expect(result.current.rows).toHaveLength(2));
    expect(result.current.refreshFailed).toBe(false);
    expect(editing.reloadForCleanup).toHaveBeenCalledTimes(2);
    expect(getCleanupMock).toHaveBeenCalledTimes(1);
  });

  it("keeps Retry after a failed reload and issues no GET for it", async () => {
    const editing = fake();
    editing.reloadForCleanup.mockResolvedValue("failed");
    getCleanupMock.mockResolvedValue(answer({ transcriptVersion: 2 }));
    const { result } = mount({ root: "/a", editing });

    await waitFor(() => expect(result.current.refreshFailed).toBe(true));
    await flush(10);
    expect(getCleanupMock).toHaveBeenCalledTimes(1);
    expect(result.current.busy).toBe(false);
    expect(result.current.rows).toEqual([]);

    // A second failed reload keeps Retry and still reads no proposals.
    act(() => result.current.onRetry());
    await waitFor(() => expect(editing.reloadForCleanup).toHaveBeenCalledTimes(2));
    await flush(10);
    expect(result.current.refreshFailed).toBe(true);
    expect(getCleanupMock).toHaveBeenCalledTimes(1);
  });

  it("clears the review and ends recovery without Retry when the transcript is absent", async () => {
    const editing = fake();
    editing.reloadForCleanup.mockResolvedValue("absent");
    getCleanupMock.mockResolvedValueOnce(answer());
    const { result, rerender } = mount({ root: "/a", editing });
    await waitFor(() => expect(result.current.rows).toHaveLength(2));
    act(() => result.current.setAcceptance({ ...result.current.acceptance, ids: ["p1"] }));

    getCleanupMock.mockResolvedValueOnce(answer({ revision: 1, transcriptVersion: 5 }));
    rerender({ root: "/a", editing: { ...editing, revision: 1 } as SequenceController });

    await waitFor(() => expect(editing.reloadForCleanup).toHaveBeenCalledTimes(1));
    await flush(10);
    expect(result.current.rows).toEqual([]);
    expect(result.current.refreshFailed).toBe(false);
    expect(result.current.acceptance.ids).toEqual([]);
    expect(getCleanupMock).toHaveBeenCalledTimes(2);
  });

  it("treats a 404 for a missing transcript as an empty review without Retry", async () => {
    const editing = fake();
    getCleanupMock.mockRejectedValueOnce(new Error("no transcript at /a"));
    const { result } = mount({ root: "/a", editing });

    await flush(10);
    expect(getCleanupMock).toHaveBeenCalledTimes(1);
    expect(result.current.rows).toEqual([]);
    expect(result.current.refreshFailed).toBe(false);
    expect(editing.reloadForCleanup).not.toHaveBeenCalled();
  });

  it("shows Retry for a failed proposal GET and Retry restores the review", async () => {
    const editing = fake();
    getCleanupMock.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    const { result } = mount({ root: "/a", editing });

    await waitFor(() => expect(result.current.refreshFailed).toBe(true));
    getCleanupMock.mockResolvedValueOnce(answer());
    act(() => result.current.onRetry());

    await waitFor(() => expect(result.current.rows).toHaveLength(2));
    expect(result.current.refreshFailed).toBe(false);
  });

  it("does not adopt anything after a superseded reload", async () => {
    const editing = fake();
    editing.reloadForCleanup.mockResolvedValue("superseded");
    getCleanupMock.mockResolvedValueOnce(answer({ transcriptVersion: 2 }));
    const { result } = mount({ root: "/a", editing });

    await waitFor(() => expect(editing.reloadForCleanup).toHaveBeenCalledTimes(1));
    await flush(10);
    expect(getCleanupMock).toHaveBeenCalledTimes(1);
    expect(result.current.rows).toEqual([]);
    expect(result.current.removeCount).toBe(0);
  });

  it("waits for a pending edit before it reloads for a mismatch", async () => {
    const editing = fake({ dirty: true });
    getCleanupMock.mockResolvedValueOnce(answer({ transcriptVersion: 2 }));
    const { result, rerender } = mount({ root: "/a", editing });

    await waitFor(() => expect(getCleanupMock).toHaveBeenCalledTimes(1));
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(editing.reloadForCleanup).not.toHaveBeenCalled();
    expect(result.current.busy).toBe(true);

    // The edit settles; the recovery reads the newest controller through its ref.
    getCleanupMock.mockResolvedValueOnce(answer());
    const settled = { ...editing, dirty: false } as Fake;
    rerender({ root: "/a", editing: settled });
    await waitFor(() => expect(editing.reloadForCleanup).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(result.current.rows).toHaveLength(2));
  });
});

describe("useCleanupReview: project switch (F3)", () => {
  it("drops the old project's answer after a switch", async () => {
    const held = heldGet();
    const { result, rerender } = mount({ root: "/a", editing: fake() });
    await waitFor(() => expect(getCleanupMock).toHaveBeenCalledTimes(1));

    rerender({ root: "/b", editing: fake(EMPTY_VIEW) });
    getCleanupMock.mockResolvedValueOnce(answer({ sequenceId: "seq-b" }, [filler("p1", 3)]));
    const stateB = stateWith([{ kind: "clip", id: "c0", inSeconds: 0, outSeconds: 10 }], "seq-b");
    rerender({ root: "/b", editing: fake({ sequenceId: "seq-b", cleanupInput: inputFor(stateB) }) });
    await waitFor(() => expect(result.current.rows.map((row) => row.atSeconds)).toEqual([1.5]));

    await act(async () => held.resolve(answer({}, [filler("p1", 1), filler("p2", 3)])));
    await flush();
    expect(result.current.rows.map((row) => row.atSeconds)).toEqual([1.5]);
  });

  it("recovers the new project's mismatch when the old project's recovery was still running", async () => {
    const editingA = fake();
    const reloadA = heldReload(editingA);
    getCleanupMock.mockResolvedValueOnce(answer({ transcriptVersion: 2 }));
    const { result, rerender } = mount({ root: "/a", editing: editingA });
    await waitFor(() => expect(editingA.reloadForCleanup).toHaveBeenCalledWith("/a"));

    // The user opens project B. Its view loads, and its server is one transcript ahead.
    rerender({ root: "/b", editing: fake(EMPTY_VIEW) });
    const stateB = stateWith([{ kind: "clip", id: "c0", inSeconds: 0, outSeconds: 10 }], "seq-b");
    const editingB = fake({ sequenceId: "seq-b", cleanupInput: inputFor(stateB) });
    getCleanupMock.mockResolvedValueOnce(answer({ sequenceId: "seq-b", transcriptVersion: 3 }));
    getCleanupMock.mockResolvedValueOnce(answer({ sequenceId: "seq-b", transcriptVersion: 1 }));
    rerender({ root: "/b", editing: editingB });
    await waitFor(() => expect(getCleanupMock).toHaveBeenCalledWith("/b"));
    await flush();

    // Project A's read ends late, as useSequence answers for a root it left.
    await act(async () => reloadA.resolve("superseded"));
    await flush(10);

    // Project B must not sit with an empty review, no recovery and no Retry.
    await waitFor(
      () =>
        expect(
          editingB.reloadForCleanup.mock.calls.some((call) => call[0] === "/b") ||
            result.current.refreshFailed,
        ).toBe(true),
      { timeout: 500 },
    );
  });
});

describe("useCleanupReview: refusal and refresh (F3)", () => {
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

  it("keeps removal disabled while the proposals refresh after a refusal", async () => {
    const { result, editing } = await reviewed();
    act(() => result.current.setAcceptance({ ...result.current.acceptance, ids: ["p1"] }));
    act(() => result.current.onRemove());
    expect(editing.applyPrepared).toHaveBeenCalledTimes(1);

    // The server refuses the cut (422). The proposals refresh for the same tuple.
    const refresh = heldGet();
    act(() => lastOptions(editing).onFail?.());
    expect(result.current.acceptance.ids).toEqual([]);
    await waitFor(() => expect(getCleanupMock).toHaveBeenCalledTimes(2));

    // While that GET is pending, the user checks the row again.
    act(() => result.current.setAcceptance({ ...result.current.acceptance, ids: ["p1"] }));
    const removable =
      !result.current.busy && !result.current.refreshFailed && result.current.removeCount > 0;
    expect(removable).toBe(false);

    await act(async () => refresh.resolve(answer({}, [filler("p1", 3)])));
  });

  it("empties the review when a refresh after a refusal returns another tuple", async () => {
    const { result, editing } = await reviewed();
    act(() => result.current.setAcceptance({ ...result.current.acceptance, ids: ["p1"] }));
    act(() => result.current.onRemove());

    const reload = heldReload(editing);
    getCleanupMock.mockResolvedValueOnce(answer({ transcriptVersion: 2 }));
    act(() => lastOptions(editing).onFail?.());
    await waitFor(() => expect(editing.reloadForCleanup).toHaveBeenCalledTimes(1));

    // The latest GET named transcript 2; the rows of transcript 1 must go.
    expect(result.current.rows).toEqual([]);

    await act(async () => reload.resolve("superseded"));
    await flush(10);
    act(() => result.current.setAcceptance({ ...result.current.acceptance, ids: ["p1"] }));
    expect(result.current.rows).toEqual([]);
    expect(result.current.removeCount).toBe(0);
  });

  it("announces the removal only after the acknowledgement, and clears the choices", async () => {
    const { result, editing, setMessage } = await reviewed();
    act(() => result.current.setAcceptance({ ...result.current.acceptance, ids: ["p1", "p2"] }));
    expect(result.current.removeCount).toBe(2);
    act(() => result.current.onRemove());
    expect(setMessage).not.toHaveBeenCalledWith(expect.stringMatching(/^Removed/));

    act(() => lastOptions(editing).onAck?.());
    expect(setMessage).toHaveBeenLastCalledWith("Removed 2 words");
    expect(result.current.acceptance.ids).toEqual([]);
  });

  it("uses the singular for one word", async () => {
    const { result, editing, setMessage } = await reviewed();
    act(() => result.current.setAcceptance({ ...result.current.acceptance, ids: ["p2"] }));
    act(() => result.current.onRemove());
    act(() => lastOptions(editing).onAck?.());
    expect(setMessage).toHaveBeenLastCalledWith("Removed 1 word");
  });

  it("sends one bound cut whose targets equal resolveCut over the recorded keys", async () => {
    const { result, editing } = await reviewed();
    act(() => result.current.setAcceptance({ ...result.current.acceptance, ids: ["p2", "p1"] }));
    act(() => result.current.onRemove());

    expect(editing.applyPrepared).toHaveBeenCalledTimes(1);
    const [op, , options] = editing.applyPrepared.mock.calls[0]!;
    const input = inputFor(PLAIN);
    const expected = resolveCut(input.state, input.recorded, input.words, [
      input.recorded[1]!.key,
      input.recorded[3]!.key,
    ]);
    expect(Array.isArray(expected)).toBe(true);
    expect(op).toEqual({
      kind: "cut",
      targets: expected,
      cleanup: { transcriptVersion: 1, proposalIds: ["p1", "p2"] },
    });
    expect(options?.bound).toEqual({ sequenceId: "seq-1", revision: 0 });
  });

  it("never sends a checked id below the threshold", async () => {
    getCleanupMock.mockResolvedValueOnce(answer({}, [filler("p1", 1), filler("p2", 3, 0.3)]));
    const editing = fake();
    const { result } = mount({ root: "/a", editing });
    await waitFor(() => expect(result.current.rows).toHaveLength(2));

    // A forged acceptance names an ineligible id at the default 50%.
    act(() => result.current.setAcceptance({ ...result.current.acceptance, ids: ["p1", "p2"] }));
    expect(result.current.removeCount).toBe(1);
    act(() => result.current.onRemove());
    const [op] = editing.applyPrepared.mock.calls[0]!;
    expect((op as { cleanup: { proposalIds: string[] } }).cleanup.proposalIds).toEqual(["p1"]);
  });

  it("counts an occurrence once when two answered proposals overlap", async () => {
    const overlapping: CleanupProposal[] = [
      filler("p1", 1),
      { ...filler("p2", 1), toIndex: 2, category: "repetition" },
    ];
    getCleanupMock.mockResolvedValueOnce(answer({}, overlapping));
    const editing = fake();
    const { result } = mount({ root: "/a", editing });
    await waitFor(() => expect(result.current.rows).toHaveLength(2));

    act(() => result.current.setAcceptance({ ...result.current.acceptance, ids: ["p1", "p2"] }));
    expect(result.current.removeCount).toBe(2);
    act(() => result.current.onRemove());
    const [op] = editing.applyPrepared.mock.calls[0]!;
    const input = inputFor(PLAIN);
    expect((op as { targets: unknown }).targets).toEqual(
      resolveCut(input.state, input.recorded, input.words, [
        input.recorded[1]!.key,
        input.recorded[2]!.key,
      ]),
    );
  });

  it("does nothing when Remove runs without a bound answer", async () => {
    const held = heldGet();
    const editing = fake();
    const { result } = mount({ root: "/a", editing });
    act(() => result.current.setAcceptance({ ...result.current.acceptance, ids: ["p1"] }));
    act(() => result.current.onRemove());
    expect(editing.applyPrepared).not.toHaveBeenCalled();
    await act(async () => held.resolve(answer()));
  });

  it("marks the review busy during a pending edit", async () => {
    const { result, rerender, editing } = await reviewed();
    rerender({ root: "/a", editing: { ...editing, dirty: true } as SequenceController });
    expect(result.current.busy).toBe(true);
  });
});

describe("useCleanupReview: mapping rows past generated words (F2)", () => {
  const GENERATED = {
    kind: "generated",
    id: "g1",
    assetId: "a".repeat(64),
    assetDurationSeconds: 30,
    inSeconds: 0,
    outSeconds: 30,
    punchInId: "pi-1",
    words: [
      { id: "g1:w1", text: "um", start: 0.5, end: 0.9 },
      { id: "g1:w2", text: "today", start: 1, end: 1.4 },
      { id: "g1:w3", text: "um", start: 20, end: 20.4 },
    ],
    text: "um today um",
    cover: "auto",
    coverSourceSeconds: 0.5,
  } as unknown as SequenceItem;

  // so um | <generated: um today um> | today um end
  const MIXED = stateWith([
    { kind: "clip", id: "c0", inSeconds: 0, outSeconds: 0.95 },
    GENERATED,
    { kind: "clip", id: "c1", inSeconds: 0.95, outSeconds: 10 },
  ]);

  it("maps recorded indices past a long generated clip and selects the enclosing range", async () => {
    const input = inputFor(MIXED);
    expect(input.recorded.map((entry) => entry.wordId)).toEqual(["w0", "w1", "w2", "w3", "w4"]);
    expect(input.displayIndices).toEqual([0, 1, 5, 6, 7]);
    getCleanupMock.mockResolvedValueOnce(
      answer({}, [filler("p1", 3), { ...filler("p2", 1), toIndex: 2, category: "repetition" }]),
    );
    const { result } = mount({ root: "/a", editing: fake({ cleanupInput: input }) });
    await waitFor(() => expect(result.current.rows).toHaveLength(2));

    expect(result.current.rows.find((row) => row.id === "p1")).toEqual({
      id: "p1",
      before: "today",
      words: "um",
      after: "end",
      atSeconds: 1.5,
    });
    // The neighbours are recorded words, never the generated "today".
    expect(result.current.rows.find((row) => row.id === "p2")).toMatchObject({
      before: "so",
      words: "um today",
      after: "um",
      atSeconds: 0.5,
    });
    expect(result.current.rowRange("p1")).toEqual({ fromIndex: 6, toIndex: 6, startSeconds: 1.5 });
    // Generated words between the mapped occurrences stay inside the selection.
    expect(result.current.rowRange("p2")).toEqual({ fromIndex: 1, toIndex: 5, startSeconds: 0.5 });
  });

  it("cuts only recorded keys when the selection spans generated words", async () => {
    const input = inputFor(MIXED);
    getCleanupMock.mockResolvedValueOnce(
      answer({}, [{ ...filler("p1", 1), toIndex: 2, category: "repetition" }]),
    );
    const editing = fake({ cleanupInput: input });
    const { result } = mount({ root: "/a", editing });
    await waitFor(() => expect(result.current.rows).toHaveLength(1));
    act(() => result.current.setAcceptance({ ...result.current.acceptance, ids: ["p1"] }));
    act(() => result.current.onRemove());

    const [op] = editing.applyPrepared.mock.calls[0]!;
    const targets = (op as { targets: { itemId: string }[] }).targets;
    expect(targets.map((target) => target.itemId).sort()).toEqual(["c0", "c1"]);
    expect(targets.some((target) => target.itemId === "g1")).toBe(false);
  });

  it("drops a row whose member is removed, and refuses its range", async () => {
    const withRemoved = stateWith([
      { kind: "clip", id: "c0", inSeconds: 0, outSeconds: 0.45 },
      { kind: "removed", id: "r0", inSeconds: 0.45, outSeconds: 0.95 },
      { kind: "clip", id: "c1", inSeconds: 0.95, outSeconds: 10 },
    ]);
    const input = inputFor(withRemoved);
    expect(input.recorded[1]?.state).toBe("removed");
    getCleanupMock.mockResolvedValueOnce(
      answer({}, [filler("p1", 1), filler("p2", 3), filler("p3", 9)]),
    );
    const editing = fake({ cleanupInput: input });
    const { result } = mount({ root: "/a", editing });
    await waitFor(() => expect(result.current.rows).toHaveLength(1));

    expect(result.current.rows.map((row) => row.id)).toEqual(["p2"]);
    expect(result.current.rowRange("p1")).toBeNull();
    expect(result.current.rowRange("p3")).toBeNull();
    expect(result.current.rowRange("missing")).toBeNull();
    act(() =>
      result.current.setAcceptance({ ...result.current.acceptance, ids: ["p1", "p2", "p3"] }),
    );
    expect(result.current.removeCount).toBe(1);
  });
});
