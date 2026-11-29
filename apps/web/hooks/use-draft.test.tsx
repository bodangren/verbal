// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import type { JobRecord } from "@verbal/core/browser";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readDraftResult, useDraft, type UseDraftDeps } from "./use-draft";

const api = vi.hoisted(() => ({
  getSequence: vi.fn(),
  retryTakeDraft: vi.fn(),
  openTakeDraft: vi.fn(),
}));

vi.mock("../lib/api-client", () => api);

const MARKERS_INVALID_MESSAGE = "The stored markers are not valid, so edit the take by hand.";

function done(result: unknown): JobRecord {
  return {
    id: "job-1",
    kind: "capture",
    status: "done",
    createdAt: "2026-11-29T00:00:00.000Z",
    updatedAt: "2026-11-29T00:00:00.000Z",
    progress: 1,
    message: null,
    result,
    error: null,
  };
}

function drafted() {
  return { status: "drafted", sourceId: "src_draft", firstRevision: 1, lastRevision: 2 };
}

function makeDeps(overrides: Partial<UseDraftDeps> = {}): UseDraftDeps & {
  pollJob: ReturnType<typeof vi.fn>;
  setJob: ReturnType<typeof vi.fn>;
  onOpenEdit: ReturnType<typeof vi.fn>;
} {
  return {
    root: "/p",
    pollJob: vi.fn(async () => done(drafted())),
    setJob: vi.fn(),
    onOpenEdit: vi.fn(),
    ...overrides,
  } as UseDraftDeps & {
    pollJob: ReturnType<typeof vi.fn>;
    setJob: ReturnType<typeof vi.fn>;
    onOpenEdit: ReturnType<typeof vi.fn>;
  };
}

beforeEach(() => {
  cleanup();
  api.getSequence.mockReset();
  api.retryTakeDraft.mockReset();
  api.openTakeDraft.mockReset();
  api.getSequence.mockResolvedValue({ sourceId: "src_old" });
  api.openTakeDraft.mockResolvedValue({ sourceId: "src_draft" });
  api.retryTakeDraft.mockResolvedValue({ id: "job-2" });
});

afterEach(cleanup);

describe("useDraft", () => {
  it("opens Edit when the originating source is unchanged", async () => {
    const deps = makeDeps();
    const { result } = renderHook(() => useDraft(deps));

    await act(async () => {
      await result.current.rememberOrigin();
      await result.current.handleResult("take-1", done(drafted()));
    });

    expect(api.openTakeDraft).toHaveBeenCalledWith("/p", "take-1");
    expect(deps.onOpenEdit).toHaveBeenCalledWith("take-1");
    expect(result.current.statuses["take-1"]).toMatchObject({
      state: "drafted",
      ready: false,
      lastRevision: 2,
    });
    expect(result.current.announcement).toMatch(/Draft ready/);
  });

  it("does not open Edit after a source change and marks the draft ready", async () => {
    api.getSequence
      .mockResolvedValueOnce({ sourceId: "src_old" })
      .mockResolvedValueOnce({ sourceId: "src_new" });
    const deps = makeDeps();
    const { result } = renderHook(() => useDraft(deps));

    await act(async () => {
      await result.current.rememberOrigin();
      await result.current.handleResult("take-1", done(drafted()));
    });

    expect(api.openTakeDraft).not.toHaveBeenCalled();
    expect(deps.onOpenEdit).not.toHaveBeenCalled();
    expect(result.current.statuses["take-1"]).toMatchObject({
      state: "drafted",
      ready: true,
    });
  });

  it("does not open Edit after a project change", async () => {
    const deps = makeDeps();
    const { result, rerender } = renderHook((props: UseDraftDeps) => useDraft(props), {
      initialProps: deps,
    });

    await act(async () => {
      await result.current.rememberOrigin();
    });
    rerender({ ...deps, root: "/other" });
    await act(async () => {
      await result.current.handleResult("take-1", done(drafted()));
    });

    expect(api.openTakeDraft).not.toHaveBeenCalled();
    expect(deps.onOpenEdit).not.toHaveBeenCalled();
    expect(result.current.statuses["take-1"]).toMatchObject({ ready: true });
  });

  it("shows the reused source message and does not navigate", async () => {
    const deps = makeDeps();
    const { result } = renderHook(() => useDraft(deps));

    await act(async () => {
      await result.current.handleResult("take-1", done({
        status: "skipped",
        sourceId: "src_old",
        message: "The source is already used by another take, so no draft was made.",
      }));
    });

    expect(result.current.statuses["take-1"]).toMatchObject({
      state: "skipped",
      message: "The source is already used by another take, so no draft was made.",
    });
    expect(deps.onOpenEdit).not.toHaveBeenCalled();
    expect(result.current.announcement).toMatch(/already used by another take/);
  });

  it("reports a retryable failure and retries the existing take without an upload", async () => {
    const deps = makeDeps();
    deps.pollJob.mockResolvedValueOnce(done(drafted()));
    const { result } = renderHook(() => useDraft(deps));

    await act(async () => {
      await result.current.rememberOrigin();
      await result.current.handleResult("take-1", done({
        status: "failed",
        step: "registered",
        message: "Source registration failed, so retry the take.",
        reason: "register",
        retryable: true,
      }));
    });
    expect(result.current.statuses["take-1"]).toMatchObject({
      state: "failed",
      step: "registered",
      retryable: true,
    });
    expect(result.current.announcement).toMatch(/Draft failed/);

    await act(async () => {
      await result.current.retry("take-1");
    });

    expect(api.retryTakeDraft).toHaveBeenCalledWith("/p", "take-1");
    expect(deps.setJob).toHaveBeenCalledWith({ id: "job-2" });
    expect(deps.onOpenEdit).toHaveBeenCalledWith("take-1");
    expect(result.current.statuses["take-1"]).toMatchObject({ state: "drafted" });
  });

  it("does not offer a retry a failure cannot fix", async () => {
    const deps = makeDeps();
    const { result } = renderHook(() => useDraft(deps));

    await act(async () => {
      await result.current.handleResult("take-1", done({
        status: "failed",
        step: "uploaded",
        message: "The stored markers are not valid, so edit the take by hand.",
        reason: "markers",
        retryable: false,
      }));
    });

    expect(result.current.statuses["take-1"]).toMatchObject({
      state: "failed",
      retryable: false,
    });
  });

  it("marks a detection failure so the take list offers the language control", async () => {
    const deps = makeDeps();
    const { result } = renderHook(() => useDraft(deps));

    await act(async () => {
      await result.current.handleResult("take-1", done({
        status: "failed",
        step: "transcribed",
        message: "Any sentence at all.",
        reason: "detection",
        retryable: false,
      }));
    });

    expect(result.current.statuses["take-1"]).toMatchObject({
      state: "failed",
      detection: true,
      retryable: false,
    });
    expect(result.current.statuses["take-1"]?.message).toBe("Any sentence at all.");
  });

  it("needs a machine reason on a failed result", () => {
    expect(
      readDraftResult({
        status: "failed",
        step: "uploaded",
        message: "x",
        retryable: false,
      }),
    ).toBeNull();
    expect(
      readDraftResult({
        status: "failed",
        step: "uploaded",
        message: MARKERS_INVALID_MESSAGE,
        reason: "markers",
        retryable: false,
      }),
    ).toMatchObject({ status: "failed", reason: "markers" });
  });

  it("derives the status from a stored draft state after a reload", async () => {
    const deps = makeDeps();
    const { result } = renderHook(() => useDraft(deps));

    act(() => {
      result.current.syncStored([
        {
          id: "take-marks",
          draft: {
            step: "transcribed",
            error: MARKERS_INVALID_MESSAGE,
            code: "markers",
            sourceId: "src_1",
          },
        },
        {
          id: "take-done",
          draft: { step: "drafted", error: null, code: null, sourceId: "src_2" },
        },
        {
          id: "take-apply",
          draft: {
            step: "transcribed",
            error: "The source has edits, so the draft was not applied.",
            code: "apply",
            sourceId: "src_3",
          },
        },
        { id: "take-legacy" },
      ]);
    });

    expect(result.current.statuses["take-marks"]).toMatchObject({
      state: "failed",
      message: MARKERS_INVALID_MESSAGE,
      detection: false,
      retryable: false,
      sourceId: "src_1",
    });
    expect(result.current.statuses["take-done"]).toMatchObject({
      state: "drafted",
      ready: true,
      sourceId: "src_2",
    });
    expect(result.current.statuses["take-apply"]).toMatchObject({
      state: "failed",
      retryable: true,
    });
    expect(result.current.statuses["take-legacy"]).toBeUndefined();
  });

  it("does not overwrite a live status with a stored one", async () => {
    api.getSequence.mockResolvedValue({ sourceId: "src_old" });
    const deps = makeDeps();
    const { result } = renderHook(() => useDraft(deps));

    await act(async () => {
      await result.current.rememberOrigin();
      await result.current.handleResult("take-1", done(drafted()));
    });
    act(() => {
      result.current.syncStored([
        {
          id: "take-1",
          draft: { step: "transcribed", error: "Failed.", code: "apply", sourceId: "src_x" },
        },
      ]);
    });

    expect(result.current.statuses["take-1"]).toMatchObject({ state: "drafted" });
  });

  it("shows nothing for a superseded job", async () => {
    const deps = makeDeps();
    const { result } = renderHook(() => useDraft(deps));

    await act(async () => {
      await result.current.handleResult("take-1", done({ status: "superseded" }));
    });

    expect(result.current.statuses["take-1"]).toBeUndefined();
    expect(result.current.announcement).toBe("");
  });

  it("opens Edit from the ready action after a source change", async () => {
    api.getSequence
      .mockResolvedValueOnce({ sourceId: "src_old" })
      .mockResolvedValueOnce({ sourceId: "src_new" });
    const deps = makeDeps();
    const { result } = renderHook(() => useDraft(deps));

    await act(async () => {
      await result.current.rememberOrigin();
      await result.current.handleResult("take-1", done(drafted()));
    });
    await act(async () => {
      await result.current.openDraft("take-1");
    });

    expect(api.openTakeDraft).toHaveBeenCalledWith("/p", "take-1");
    expect(deps.onOpenEdit).toHaveBeenCalledWith("take-1");
    await waitFor(() =>
      expect(result.current.statuses["take-1"]).toMatchObject({ state: "drafted" }),
    );
  });
});
