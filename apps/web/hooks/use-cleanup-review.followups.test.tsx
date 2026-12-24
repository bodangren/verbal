// @vitest-environment jsdom
// Edit inspector follow-up T15: Retry waits for the running recovery. The hook
// runs against a fake SequenceController and a mocked GET /api/cleanup.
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
type ApplyFn = (op: unknown, subject: string, options?: IntentOptions) => void;

type Fake = SequenceController & {
  reloadForCleanup: ReturnType<typeof vi.fn<ReloadFn>>;
  applyPrepared: ReturnType<typeof vi.fn<ApplyFn>>;
};

function stateWith(items: SequenceItem[]): SequenceState {
  return { ...createSequence("seq-1", "src-1", 10), items };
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
    proposals: [filler("p1", 1)],
    audioFixes: [],
    ...overrides,
  };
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

beforeEach(() => {
  vi.resetAllMocks();
});

describe("useCleanupReview Retry (T15)", () => {
  it("keeps Retry hidden on a first mismatch while the recovery replaces an older view's reload", async () => {
    const editing = fake();
    const older = heldReload(editing);
    const own = heldReload(editing);
    const view = (revision: number) =>
      fake({ revision, reloadForCleanup: editing.reloadForCleanup });
    // The first read names another transcript version, so a recovery starts.
    getCleanupMock.mockResolvedValueOnce(answer({ transcriptVersion: 2 }));
    const { result, rerender } = renderHook(
      ({ editing: current }: { editing: SequenceController }) =>
        useCleanupReview("/a", current, vi.fn()),
      { initialProps: { editing } },
    );
    await waitFor(() => expect(editing.reloadForCleanup).toHaveBeenCalledTimes(1));

    // A newer view matches, so the recovery ends. Its reload is still running.
    getCleanupMock.mockResolvedValueOnce(answer({ revision: 1 }));
    rerender({ editing: view(1) });
    await waitFor(() => expect(result.current.rows).toHaveLength(1));

    // The next view mismatches for the first time. Its recovery adopts the old reload.
    getCleanupMock.mockResolvedValueOnce(answer({ revision: 2, transcriptVersion: 2 }));
    rerender({ editing: view(2) });
    await waitFor(() => expect(result.current.busy).toBe(true));
    await act(async () => undefined);

    // The old reload cannot answer for this view. The view gets its own reload.
    await act(async () => older.resolve("superseded"));
    expect(result.current.refreshFailed).toBe(false);
    expect(result.current.busy).toBe(true);
    expect(editing.reloadForCleanup).toHaveBeenCalledTimes(2);

    // Its own reload fails. Retry is offered now.
    await act(async () => own.resolve("failed"));
    await waitFor(() => expect(result.current.refreshFailed).toBe(true));
  });
});
