// @vitest-environment jsdom
// Duel a adversarial probes of the 76ce660 Cleanup recovery (spec F3).
//
// Spec F3: "If the latest GET returns a different tuple, keep the review empty
// and disable removal. Wait for queued edits to finish before calling
// editing.reloadForCleanup(root). Cancel recovery if the root or local view
// changes first. ... A second mismatch or failed reload shows 'The transcript
// changed. Refresh Cleanup.' with a retry button."
// Spec F3 (reloadForCleanup): "Return 'superseded' on a changed view, another
// load or pending work. Adopt nothing and let the next settled view own the
// refresh."
//
// The real controller returns "superseded" when the epoch or the view version
// changed during its read (apps/web/hooks/use-sequence.ts:1241-1251). These
// probes check that the next settled view then owns its refresh: it reloads, or
// it shows Retry. It must not stay empty with no recovery and no Retry.
import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { CleanupProposal } from "@verbal/cleanup";
import {
  createSequence,
  project as projectSequence,
  recordedCutInput,
  type SequenceItem,
  type SequenceState,
  type SourceWord,
} from "@verbal/sequence";
import { getCleanup, type CleanupAnswer } from "../lib/api-client";
import { useCleanupReview } from "./use-cleanup-review";
import type { CleanupInput, SequenceController } from "./use-sequence";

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
type Fake = SequenceController & { reloadForCleanup: ReturnType<typeof vi.fn<ReloadFn>> };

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
    applyPrepared: vi.fn(),
    ...overrides,
  } as unknown as Fake;
}

const EMPTY_VIEW: Partial<SequenceController> = {
  sequenceId: null,
  revision: null,
  transcriptVersion: null,
  cleanupInput: null,
};

function filler(id: string, index: number): CleanupProposal {
  return {
    id, category: "filler", fromIndex: index, toIndex: index,
    confidence: 0.95, reason: "filler", cover: "punch-in",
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

function heldReload(controller: Fake) {
  let resolve: (value: Outcome) => void = () => undefined;
  controller.reloadForCleanup.mockImplementationOnce(
    () => new Promise<Outcome>((res) => { resolve = res; }),
  );
  return { resolve: (value: Outcome) => resolve(value) };
}

type Props = { root: string | null; editing: SequenceController };

function mount(initial: Props) {
  return renderHook(
    ({ root, editing }: Props) => useCleanupReview(root, editing, vi.fn()),
    { initialProps: initial },
  );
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

describe("useCleanupReview duel a: a superseded recovery hands the refresh to the next view (F3)", () => {
  it("recovers project A's new mismatch after A -> B -> A while A's first reload was pending", async () => {
    // Project A opens. Its server is one transcript ahead, so recovery starts.
    const firstA = fake();
    const staleReload = heldReload(firstA);
    getCleanupMock.mockResolvedValueOnce(answer({ transcriptVersion: 2 }));
    const { result, rerender } = mount({ root: "/a", editing: firstA });
    await waitFor(() => expect(firstA.reloadForCleanup).toHaveBeenCalledWith("/a"));

    // The user opens B, and B's review loads normally.
    rerender({ root: "/b", editing: fake(EMPTY_VIEW) });
    const stateB = stateWith([{ kind: "clip", id: "c0", inSeconds: 0, outSeconds: 10 }], "seq-b");
    getCleanupMock.mockResolvedValueOnce(answer({ sequenceId: "seq-b" }));
    rerender({ root: "/b", editing: fake({ sequenceId: "seq-b", cleanupInput: inputFor(stateB) }) });
    await waitFor(() => expect(result.current.rows).toHaveLength(2));

    // The user opens A again. A's server is still one transcript ahead.
    rerender({ root: "/a", editing: fake(EMPTY_VIEW) });
    const secondA = fake();
    getCleanupMock.mockResolvedValueOnce(answer({ transcriptVersion: 2 }));
    getCleanupMock.mockResolvedValueOnce(answer({ transcriptVersion: 1 }));
    rerender({ root: "/a", editing: secondA });
    await waitFor(() => expect(getCleanupMock).toHaveBeenCalledTimes(3));
    await flush();

    // The first read for A ends late. The real controller answers "superseded"
    // because opening a project bumped its epoch (use-sequence.ts:1243).
    await act(async () => staleReload.resolve("superseded"));
    await flush();

    // The reopened project A must recover its own mismatch or offer Retry.
    await waitFor(
      () =>
        expect(
          secondA.reloadForCleanup.mock.calls.length > 0 || result.current.refreshFailed,
        ).toBe(true),
      { timeout: 500 },
    );
  });

  it("recovers the mismatch of a newer local view that settled while the first reload was pending", async () => {
    // Revision 0: the server names transcript 2, so recovery starts.
    const editing = fake();
    const staleReload = heldReload(editing);
    getCleanupMock.mockResolvedValueOnce(answer({ transcriptVersion: 2 }));
    const { result, rerender } = mount({ root: "/a", editing });
    await waitFor(() => expect(editing.reloadForCleanup).toHaveBeenCalledTimes(1));

    // An acknowledged edit settles revision 1 before the read ends. Its GET
    // still names transcript 2, so the latest GET is a mismatch too.
    const settled = fake({ revision: 1 });
    getCleanupMock.mockResolvedValueOnce(answer({ revision: 1, transcriptVersion: 2 }));
    getCleanupMock.mockResolvedValueOnce(answer({ revision: 1, transcriptVersion: 1 }));
    rerender({ root: "/a", editing: settled });
    await waitFor(() => expect(getCleanupMock).toHaveBeenCalledTimes(2));
    await flush();

    // The first read ends. The real controller answers "superseded" because the
    // view version changed during the read (use-sequence.ts:1244).
    await act(async () => staleReload.resolve("superseded"));
    await flush();

    // The settled view owns the refresh: it reloads once more, or it shows Retry.
    await waitFor(
      () =>
        expect(
          settled.reloadForCleanup.mock.calls.length > 0 || result.current.refreshFailed,
        ).toBe(true),
      { timeout: 500 },
    );
    expect(result.current.busy).toBe(false);
  });

  it("keeps the reopened project's review empty and removal off while the stale reload is pending", async () => {
    const firstA = fake();
    const staleReload = heldReload(firstA);
    getCleanupMock.mockResolvedValueOnce(answer({ transcriptVersion: 2 }));
    const { result, rerender } = mount({ root: "/a", editing: firstA });
    await waitFor(() => expect(firstA.reloadForCleanup).toHaveBeenCalledTimes(1));

    rerender({ root: "/b", editing: fake(EMPTY_VIEW) });
    rerender({ root: "/a", editing: fake(EMPTY_VIEW) });
    getCleanupMock.mockResolvedValueOnce(answer({ transcriptVersion: 2 }));
    rerender({ root: "/a", editing: fake() });
    await waitFor(() => expect(getCleanupMock).toHaveBeenCalledTimes(2));
    await flush();

    expect(result.current.rows).toEqual([]);
    expect(result.current.removeCount).toBe(0);
    act(() => result.current.setAcceptance({ ...result.current.acceptance, ids: ["p1"] }));
    expect(result.current.removeCount).toBe(0);
    await act(async () => staleReload.resolve("superseded"));
    await flush();
    expect(result.current.rows).toEqual([]);
    expect(result.current.removeCount).toBe(0);
  });
});
