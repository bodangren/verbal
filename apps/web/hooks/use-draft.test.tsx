// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import type { JobRecord } from "@verbal/core/browser";
import { useLayoutEffect } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readDraftResult, useDraft, type UseDraftDeps } from "./use-draft";
import type { DraftAnnouncement } from "./use-draft";

function announcementOf(value: DraftAnnouncement): string {
  return value.text;
}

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
    rootRef: { current: "/p" },
    pollJob: vi.fn(async () => done(drafted())),
    setJob: vi.fn(),
    onOpenEdit: vi.fn(),
    ...overrides,
  } as unknown as UseDraftDeps & {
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

    expect(api.openTakeDraft).toHaveBeenCalledWith("/p", "take-1", "src_old");
    expect(deps.onOpenEdit).toHaveBeenCalledWith("take-1", "/p");
    expect(result.current.statuses["take-1"]).toMatchObject({
      state: "drafted",
      ready: false,
      lastRevision: 2,
    });
    expect(announcementOf(result.current.announcement)).toMatch(/Draft ready/);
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
    const { result } = renderHook(() => useDraft(deps));

    await act(async () => {
      await result.current.rememberOrigin();
    });
    deps.rootRef.current = "/other";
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
    expect(announcementOf(result.current.announcement)).toMatch(/already used by another take/);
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
    expect(announcementOf(result.current.announcement)).toMatch(/Draft failed/);

    await act(async () => {
      await result.current.retry("take-1");
    });

    expect(api.retryTakeDraft).toHaveBeenCalledWith("/p", "take-1");
    expect(deps.setJob).toHaveBeenCalledWith({ id: "job-2" });
    expect(deps.onOpenEdit).toHaveBeenCalledWith("take-1", "/p");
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
    expect(
      readDraftResult({
        status: "failed",
        step: "uploaded",
        message: "The take's script is not valid, so edit the take by hand.",
        reason: "script",
        retryable: false,
      }),
    ).toMatchObject({ status: "failed", reason: "script", retryable: false });
  });

  it("does not offer a retry for an invalid script snapshot", async () => {
    const deps = makeDeps();
    const { result } = renderHook(() => useDraft(deps));

    await act(async () => {
      await result.current.handleResult("take-1", done({
        status: "failed",
        step: "uploaded",
        message: "The take's script is not valid, so edit the take by hand.",
        reason: "script",
        retryable: false,
      }));
    });

    expect(result.current.statuses["take-1"]).toMatchObject({
      state: "failed",
      retryable: false,
      manual: true,
    });
    await act(async () => {
      await result.current.retry("take-1");
    });
    expect(api.retryTakeDraft).not.toHaveBeenCalled();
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
    expect(announcementOf(result.current.announcement)).toBe("");
  });

  it("announces a repeated message again and clears it when a take starts", async () => {
    const deps = makeDeps();
    const { result } = renderHook(() => useDraft(deps));

    await act(async () => {
      await result.current.handleResult("take-1", done(drafted()));
    });
    const first = result.current.announcement;
    await act(async () => {
      await result.current.handleResult("take-2", done(drafted()));
    });
    expect(result.current.announcement.seq).toBeGreaterThan(first.seq);

    act(() => result.current.clearAnnouncement());
    expect(announcementOf(result.current.announcement)).toBe("");
  });

  it("refuses a second retry while the first runs", async () => {
    let finish!: (record: JobRecord) => void;
    const deps = makeDeps();
    deps.pollJob.mockReturnValue(new Promise<JobRecord>((resolve) => { finish = resolve; }));
    const { result } = renderHook(() => useDraft(deps));

    await act(async () => {
      void result.current.retry("take-1");
    });
    expect(result.current.statuses["take-1"]).toMatchObject({ pending: true });

    await act(async () => {
      await result.current.retry("take-1");
    });
    expect(api.retryTakeDraft).toHaveBeenCalledTimes(1);

    await act(async () => {
      finish({ ...done("job-2"), status: "failed", error: "retry refused" });
      await Promise.resolve();
    });
    expect(result.current.statuses["take-1"]).toMatchObject({ state: "failed", pending: false });
  });

  it("uses the server sentence without a raw step word in the announcement", async () => {
    const deps = makeDeps();
    const { result } = renderHook(() => useDraft(deps));

    await act(async () => {
      await result.current.handleResult("take-1", done({
        status: "failed",
        step: "registered",
        message: "Source registration failed, so retry the take.",
        reason: "register",
        retryable: true,
      }));
    });

    expect(announcementOf(result.current.announcement)).toBe(
      "Draft failed. Source registration failed, so retry the take.",
    );
  });

  it("offers a manual edit for a failure with a source", async () => {
    const deps = makeDeps();
    const { result } = renderHook(() => useDraft(deps));

    await act(async () => {
      await result.current.handleResult("take-1", done({
        status: "failed",
        step: "registered",
        message: "Source registration failed, so retry the take.",
        reason: "register",
        retryable: true,
      }));
    });

    expect(result.current.statuses["take-1"]).toMatchObject({ manual: true, retryable: true });
  });

  it("uses running to tell a live draft from a stopped one", () => {
    const deps = makeDeps();
    const { result } = renderHook(() => useDraft(deps));

    act(() => {
      result.current.syncStored([
        { id: "take-running", draft: {
          step: "registered", error: null, code: null, sourceId: "src_1", running: true,
        } },
        { id: "take-stopped", draft: {
          step: "registered", error: null, code: null, sourceId: "src_1", running: false,
        } },
        { id: "take-no-source", draft: {
          step: "uploaded", error: null, code: null, sourceId: null, running: false,
        } },
      ]);
    });

    expect(result.current.statuses["take-running"]).toMatchObject({
      state: "drafting", pending: true,
    });
    expect(result.current.statuses["take-stopped"]).toMatchObject({
      state: "failed",
      message: "The draft stopped. Retry the take.",
      retryable: true,
      manual: true,
      pending: false,
    });
    expect(result.current.statuses["take-no-source"]).toMatchObject({
      state: "failed", manual: false, pending: false,
    });
  });

  it("keeps a drafted result's message and announces it", async () => {
    const deps = makeDeps();
    const { result } = renderHook(() => useDraft(deps));

    await act(async () => {
      await result.current.handleResult("take-1", done({
        status: "drafted",
        sourceId: "src_draft",
        firstRevision: 1,
        lastRevision: 1,
        message: "The take needs no cuts.",
      }));
    });

    expect(result.current.statuses["take-1"]).toMatchObject({
      state: "drafted", message: "The take needs no cuts.",
    });
    expect(announcementOf(result.current.announcement)).toBe(
      "Draft ready. The take needs no cuts.",
    );
  });

  it("keeps the earlier manual state when a retry does not finish", async () => {
    const deps = makeDeps();
    deps.pollJob.mockResolvedValueOnce({
      ...done("job-2"), status: "failed", error: "retry refused",
    });
    const { result } = renderHook(() => useDraft(deps));

    await act(async () => {
      await result.current.handleResult("take-1", done({
        status: "failed",
        step: "registered",
        message: "Source registration failed, so retry the take.",
        reason: "register",
        retryable: true,
      }));
    });
    await act(async () => {
      await result.current.retry("take-1");
    });

    expect(result.current.statuses["take-1"]).toMatchObject({
      state: "failed",
      manual: true,
      sourceId: null,
      message: "retry refused",
      pending: false,
    });
  });

  it("does not open Edit when the project changes during the source read", async () => {
    const deps = makeDeps();
    api.getSequence
      .mockResolvedValueOnce({ sourceId: "src_old" })
      .mockImplementationOnce(async () => {
        deps.rootRef.current = "/other";
        return { sourceId: "src_old" };
      });
    const { result } = renderHook(() => useDraft(deps));

    await act(async () => {
      await result.current.rememberOrigin();
      await result.current.handleResult("take-1", done(drafted()));
    });

    expect(api.openTakeDraft).not.toHaveBeenCalled();
    expect(deps.onOpenEdit).not.toHaveBeenCalled();
    expect(result.current.statuses["take-1"]).toMatchObject({ ready: true });
  });

  it("shows a stored non-final step as drafting and keeps stored origins separate", async () => {
    const deps = makeDeps();
    const { result } = renderHook(() => useDraft(deps));

    act(() => {
      result.current.syncStored([{
        id: "take-running",
        draft: { step: "registered", error: null, code: null, sourceId: "src_1", running: true },
      }]);
    });
    expect(result.current.statuses["take-running"]).toMatchObject({
      state: "drafting",
      origin: "stored",
      pending: true,
    });

    await act(async () => {
      await result.current.rememberOrigin();
      await result.current.handleResult("take-1", done(drafted()));
    });
    expect(result.current.statuses["take-1"]).toMatchObject({ origin: "live" });
    act(() => {
      result.current.syncStored([
        { id: "take-1", draft: { step: "uploaded", error: null, code: null, sourceId: null } },
        { id: "take-running", draft: { step: "drafted", error: null, code: null, sourceId: "src_1" } },
      ]);
    });
    expect(result.current.statuses["take-1"]).toMatchObject({ state: "drafted", origin: "live" });
    expect(result.current.statuses["take-running"]).toMatchObject({
      state: "drafted",
      origin: "stored",
    });
  });

  it("keeps a usable Retry when the retry request fails", async () => {
    const deps = makeDeps();
    api.retryTakeDraft.mockRejectedValueOnce(new Error("the retry was refused"));
    const { result } = renderHook(() => useDraft(deps));

    await act(async () => {
      await result.current.handleResult("take-1", done({
        status: "failed",
        step: "registered",
        message: "Source registration failed, so retry the take.",
        reason: "register",
        retryable: true,
      }));
    });
    await act(async () => {
      await result.current.retry("take-1");
    });

    expect(result.current.statuses["take-1"]).toMatchObject({
      state: "failed",
      pending: false,
      retryable: true,
      message: "the retry was refused",
    });
    expect(announcementOf(result.current.announcement)).toMatch(/the retry was refused/);

    api.retryTakeDraft.mockResolvedValueOnce({ id: "job-3" });
    await act(async () => {
      await result.current.retry("take-1");
    });
    expect(api.retryTakeDraft).toHaveBeenCalledTimes(2);
  });

  it("keeps a usable Retry when polling the retry fails", async () => {
    const deps = makeDeps();
    deps.pollJob.mockRejectedValueOnce(new Error("the connection was lost"));
    const { result } = renderHook(() => useDraft(deps));

    await act(async () => {
      await result.current.handleResult("take-1", done({
        status: "failed",
        step: "registered",
        message: "Source registration failed, so retry the take.",
        reason: "register",
        retryable: true,
      }));
    });
    await act(async () => {
      await result.current.retry("take-1");
    });

    expect(result.current.statuses["take-1"]).toMatchObject({
      state: "failed",
      pending: false,
      retryable: true,
      message: "the connection was lost",
    });

    api.retryTakeDraft.mockResolvedValueOnce({ id: "job-3" });
    await act(async () => {
      await result.current.retry("take-1");
    });
    expect(api.retryTakeDraft).toHaveBeenCalledTimes(2);
  });

  it("keeps a separate origin for each overlapping retry", async () => {
    const resolvers = new Map<string, (record: JobRecord) => void>();
    const deps = makeDeps();
    deps.pollJob.mockImplementation(
      (id: string) => new Promise<JobRecord>((resolve) => { resolvers.set(id, resolve); }),
    );
    api.retryTakeDraft.mockImplementation(async (_root: string, takeId: string) => ({
      id: `job-${takeId}`,
    }));
    api.getSequence
      .mockResolvedValueOnce({ sourceId: "src_one" })
      .mockResolvedValueOnce({ sourceId: "src_two" })
      .mockResolvedValueOnce({ sourceId: "src_one" })
      .mockResolvedValueOnce({ sourceId: "src_two" });
    const { result } = renderHook(() => useDraft(deps));

    const failed = {
      status: "failed",
      step: "registered",
      message: "Source registration failed, so retry the take.",
      reason: "register",
      retryable: true,
    };
    await act(async () => {
      await result.current.handleResult("take-1", done(failed));
      await result.current.handleResult("take-2", done(failed));
    });
    await act(async () => {
      void result.current.retry("take-1");
    });
    await act(async () => {
      void result.current.retry("take-2");
    });
    expect(api.getSequence).toHaveBeenCalledTimes(2);

    await act(async () => {
      resolvers.get("job-take-1")?.(done(drafted()));
      resolvers.get("job-take-2")?.(done(drafted()));
      for (let index = 0; index < 8; index += 1) await Promise.resolve();
    });

    expect(api.openTakeDraft).toHaveBeenCalledWith("/p", "take-1", "src_one");
    expect(api.openTakeDraft).toHaveBeenCalledWith("/p", "take-2", "src_two");
    expect(deps.onOpenEdit).toHaveBeenCalledWith("take-1", "/p");
    expect(deps.onOpenEdit).toHaveBeenCalledWith("take-2", "/p");
  });

  it("sends a retry to its own project when the project changes during the origin lookup", async () => {
    const deps = makeDeps();
    api.getSequence.mockImplementationOnce(async () => {
      deps.rootRef.current = "/other";
      return { sourceId: "src_old" };
    });
    const { result } = renderHook(() => useDraft(deps));

    await act(async () => {
      await result.current.handleResult("take-1", done({
        status: "failed",
        step: "registered",
        message: "Source registration failed, so retry the take.",
        reason: "register",
        retryable: true,
      }));
    });
    await act(async () => {
      await result.current.retry("take-1");
    });

    expect(api.retryTakeDraft).toHaveBeenCalledWith("/p", "take-1");
    expect(api.retryTakeDraft).not.toHaveBeenCalledWith("/other", "take-1");
    expect(deps.onOpenEdit).not.toHaveBeenCalled();
  });

  it("does not open Edit and offers it when the server refuses the activation", async () => {
    const deps = makeDeps();
    api.openTakeDraft.mockRejectedValueOnce(new Error("the active source changed"));
    const { result } = renderHook(() => useDraft(deps));

    await act(async () => {
      await result.current.rememberOrigin();
      await result.current.handleResult("take-1", done(drafted()));
    });

    expect(api.openTakeDraft).toHaveBeenCalledWith("/p", "take-1", "src_old");
    expect(deps.onOpenEdit).not.toHaveBeenCalled();
    expect(result.current.statuses["take-1"]).toMatchObject({
      state: "drafted",
      ready: true,
    });
  });

  it("does not open Edit when the source lookup at the start failed", async () => {
    const deps = makeDeps();
    api.getSequence.mockRejectedValueOnce(new Error("the sequence is unavailable"));
    const { result } = renderHook(() => useDraft(deps));

    await act(async () => {
      await result.current.rememberOrigin();
      await result.current.handleResult("take-1", done(drafted()));
    });

    expect(api.openTakeDraft).not.toHaveBeenCalled();
    expect(deps.onOpenEdit).not.toHaveBeenCalled();
    expect(result.current.statuses["take-1"]).toMatchObject({ ready: true });
  });

  it("treats a failed source read before activation as a change", async () => {
    const deps = makeDeps();
    api.getSequence
      .mockResolvedValueOnce({ sourceId: null })
      .mockRejectedValueOnce(new Error("the sequence is unavailable"));
    const { result } = renderHook(() => useDraft(deps));

    await act(async () => {
      await result.current.rememberOrigin();
      await result.current.handleResult("take-1", done(drafted()));
    });

    expect(api.openTakeDraft).not.toHaveBeenCalled();
    expect(deps.onOpenEdit).not.toHaveBeenCalled();
    expect(result.current.statuses["take-1"]).toMatchObject({ ready: true });
  });

  it("keeps the no-cuts message for a stored zero-operation draft", () => {
    const deps = makeDeps();
    const { result } = renderHook(() => useDraft(deps));

    act(() => {
      result.current.syncStored([
        {
          id: "take-no-cuts",
          draft: {
            step: "drafted",
            error: null,
            code: null,
            sourceId: "src_1",
            firstRevision: 0,
            lastRevision: 0,
          },
        },
        {
          id: "take-cut",
          draft: {
            step: "drafted",
            error: null,
            code: null,
            sourceId: "src_2",
            firstRevision: 1,
            lastRevision: 2,
          },
        },
        {
          id: "take-one-cut",
          draft: {
            step: "drafted",
            error: null,
            code: null,
            sourceId: "src_3",
            firstRevision: 1,
            lastRevision: 1,
          },
        },
      ]);
    });

    expect(result.current.statuses["take-no-cuts"]).toMatchObject({
      state: "drafted",
      message: "The take needs no cuts.",
      ready: true,
    });
    expect(result.current.statuses["take-cut"]).toMatchObject({
      state: "drafted",
      message: null,
    });
    // One applied cut also has equal revisions (1, 1); only (0, 0) means no cuts.
    expect(result.current.statuses["take-one-cut"]).toMatchObject({
      state: "drafted",
      message: null,
    });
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
    expect(deps.onOpenEdit).toHaveBeenCalledWith("take-1", "/p");
    await waitFor(() =>
      expect(result.current.statuses["take-1"]).toMatchObject({ state: "drafted" }),
    );
  });
});

describe("useDraft retry", () => {
  // The take list shows "Retry draft" in the commit that holds the failure.
  it("retries on a click in the commit that first shows the failed draft", async () => {
    api.getSequence.mockResolvedValue({ sourceId: null });
    api.retryTakeDraft.mockResolvedValue(done(drafted()));
    const deps = makeDeps();
    let clicked = false;
    const { result } = renderHook(() => {
      const draft = useDraft(deps);
      // Runs in that commit, before React runs the passive effects.
      useLayoutEffect(() => {
        if (!clicked && draft.statuses["take-1"]?.state === "failed") {
          clicked = true;
          void draft.retry("take-1");
        }
      });
      return draft;
    });
    act(() => {
      result.current.syncStored([
        {
          id: "take-1",
          draft: { step: "uploaded", error: null, code: null, sourceId: null, running: true },
        },
      ]);
    });

    await act(async () => {
      await result.current.handleResult(
        "take-1",
        done({
          status: "failed",
          step: "uploaded",
          message: "Normalization failed, so retry the take.",
          reason: "normalize",
          retryable: true,
        }),
      );
    });

    expect(clicked).toBe(true);
    await waitFor(() => expect(api.retryTakeDraft).toHaveBeenCalledWith("/p", "take-1"));
  });
});
