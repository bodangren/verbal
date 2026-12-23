// @vitest-environment jsdom
import { act, renderHook, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { getCleanup, type CleanupAnswer } from "../lib/api-client";
import { useCleanupReview } from "./use-cleanup-review";
import type { SequenceController } from "./use-sequence";

vi.mock("../lib/api-client", () => ({ getCleanup: vi.fn() }));

const answer: CleanupAnswer = {
  sequenceId: "shared",
  transcriptVersion: 1,
  revision: 1,
  audioFixes: [],
  proposals: [{
    id: "p", category: "filler", fromIndex: 0, toIndex: 0,
    confidence: 1, reason: "filler", cover: "punch-in",
  }],
};

function mount(reloadForCleanup = vi.fn<SequenceController["reloadForCleanup"]>()) {
  return renderHook(({ root, revision }: { root: string; revision: number | null }) =>
    useCleanupReview(root, {
      sequenceId: answer.sequenceId, transcriptVersion: 1, revision, dirty: false,
      reloadForCleanup,
      cleanupInput: { recorded: [{ key: "w", state: "kept", text: "um", start: 0 }] },
    } as unknown as SequenceController, vi.fn()),
  { initialProps: { root: "A", revision: 1 as number | null } });
}

it("drops checked rows while another project loads the same tuple", async () => {
  let finish!: (value: CleanupAnswer) => void;
  vi.mocked(getCleanup).mockResolvedValueOnce(answer)
    .mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
  const { result, rerender } = mount();
  await waitFor(() => expect(result.current.rows).toHaveLength(1));
  act(() => result.current.setAcceptance({ ...result.current.acceptance, ids: ["p"] }));
  expect(result.current.removeCount).toBe(1);
  rerender({ root: "B", revision: null });
  rerender({ root: "B", revision: 1 });
  expect(getCleanup).toHaveBeenLastCalledWith("B");
  expect(result.current.rows).toEqual([]);
  expect(result.current.acceptance.ids).toEqual([]);
  expect(result.current.removeCount).toBe(0);
  await act(async () => finish(answer));
  expect(result.current.rows).toHaveLength(1);
  expect(result.current.removeCount).toBe(0);
});

it("keeps the newer review when the earlier reload returns superseded", async () => {
  let finish!: (value: "superseded") => void;
  const reload = vi.fn<SequenceController["reloadForCleanup"]>()
    .mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
  vi.mocked(getCleanup).mockResolvedValue({ ...answer, revision: 2 });
  const { result, rerender } = mount(reload);
  await waitFor(() => expect(reload).toHaveBeenCalledOnce());
  rerender({ root: "A", revision: 2 });
  await waitFor(() => expect(result.current.rows).toHaveLength(1));
  act(() => result.current.setAcceptance({ ...result.current.acceptance, ids: ["p"] }));
  await act(async () => finish("superseded"));
  expect(result.current.rows).toHaveLength(1);
  expect(result.current.removeCount).toBe(1);
  expect(result.current.busy).toBe(false);
});
