// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { JobProvider } from "./use-job";
import { getJob, startPlayback } from "../lib/api-client";
import { usePlayEdit } from "./use-play-edit";

vi.mock("../lib/api-client", () => ({
  startPlayback: vi.fn(),
  getJob: vi.fn(),
  playbackFileUrl: (root: string, id: string) => `/api/media/playback?root=${root}&id=${id}`,
}));

const apiStartPlayback = startPlayback as unknown as Mock;
const apiGetJob = getJob as unknown as Mock;

function wrapper({ children }: { children: React.ReactNode }) {
  return <JobProvider>{children}</JobProvider>;
}

afterEach(cleanup);

beforeEach(() => {
  apiStartPlayback.mockReset();
  apiGetJob.mockReset();
});

function input(overrides: Record<string, unknown> = {}) {
  return { root: "/p", sequenceId: "seq_1", revision: 3, ...overrides };
}

function runningJob(id = "job-1", progress = 0.42) {
  return { id, status: "running", progress, result: null, error: null };
}

function doneJob(id = "job-1") {
  return { id, status: "done", progress: 1, result: {}, error: null };
}

describe("usePlayEdit", () => {
  it("starts a render, polls the shared job, then plays the rendered file", async () => {
    apiStartPlayback.mockResolvedValue({ ok: true, started: true, jobId: "job-1", playbackId: "a".repeat(64) });
    apiGetJob.mockResolvedValueOnce(runningJob()).mockResolvedValue(doneJob());
    const { result } = renderHook((props: ReturnType<typeof input>) => usePlayEdit(props), {
      initialProps: input(),
      wrapper,
    });

    expect(result.current.status).toEqual({ stage: "idle" });
    expect(result.current.playingEdit).toBe(false);

    await act(async () => {
      await result.current.start();
    });

    expect(apiStartPlayback).toHaveBeenCalledWith({ root: "/p", sequenceId: "seq_1", revision: 3 });
    expect(apiGetJob).toHaveBeenCalled();
    await waitFor(() =>
      expect(result.current.status).toEqual({
        stage: "ready",
        playbackId: "a".repeat(64),
        url: `/api/media/playback?root=/p&id=${"a".repeat(64)}`,
        revision: 3,
        scope: "/p\nseq_1\n",
        generation: 0,
      }),
    );
    expect(result.current.playingEdit).toBe(true);
  });

  it("plays a cached file without polling", async () => {
    apiStartPlayback.mockResolvedValue({ ok: true, started: false, playbackId: "b".repeat(64) });
    const { result } = renderHook((props: ReturnType<typeof input>) => usePlayEdit(props), {
      initialProps: input(),
      wrapper,
    });

    await act(async () => {
      await result.current.start();
    });

    expect(apiGetJob).not.toHaveBeenCalled();
    expect(result.current.status).toEqual({
      stage: "ready",
      playbackId: "b".repeat(64),
      url: `/api/media/playback?root=/p&id=${"b".repeat(64)}`,
      revision: 3,
      scope: "/p\nseq_1\n",
        generation: 0,
    });
  });

  it("shows the one sentence when a matched asset is missing", async () => {
    apiStartPlayback.mockResolvedValue({
      ok: false,
      status: 409,
      code: "asset-missing",
      message: "The generated clip in op-1:2 is missing. Undo the punch-in.",
      itemId: "op-1:2",
    });
    const { result } = renderHook((props: ReturnType<typeof input>) => usePlayEdit(props), {
      initialProps: input(),
      wrapper,
    });

    await act(async () => {
      await result.current.start();
    });

    expect(result.current.status).toEqual({
      stage: "error",
      message: "The generated clip in op-1:2 is missing. Undo the punch-in.",
      detail: null,
      itemId: "op-1:2",
      scope: "/p\nseq_1\n",
      revision: 3,
      generation: 0,
    });
    expect(apiGetJob).not.toHaveBeenCalled();
    expect(result.current.playingEdit).toBe(false);
  });

  it("shows the render sentence with the raw error as the detail", async () => {
    apiStartPlayback.mockResolvedValue({ ok: true, started: true, jobId: "job-1", playbackId: "a".repeat(64) });
    apiGetJob.mockResolvedValue({ id: "job-1", status: "failed", progress: 0.5, result: null, error: "boom" });
    const { result } = renderHook((props: ReturnType<typeof input>) => usePlayEdit(props), {
      initialProps: input(),
      wrapper,
    });

    await act(async () => {
      await result.current.start();
    });

    await waitFor(() =>
      expect(result.current.status).toEqual({
        stage: "error",
        message: "The edit could not be rendered. Try again.",
        detail: "boom",
        itemId: null,
        scope: "/p\nseq_1\n",
        revision: 3,
        generation: 0,
      }),
    );
  });

  it("marks the file stale on a revision change and returns to the source", async () => {
    apiStartPlayback.mockResolvedValue({ ok: true, started: false, playbackId: "b".repeat(64) });
    const { result, rerender } = renderHook((props: ReturnType<typeof input>) => usePlayEdit(props), {
      initialProps: input(),
      wrapper,
    });

    await act(async () => {
      await result.current.start();
    });
    expect(result.current.playingEdit).toBe(true);

    rerender(input({ revision: 4 }));

    expect(result.current.status).toEqual({
      stage: "stale",
      playbackId: "b".repeat(64),
      url: `/api/media/playback?root=/p&id=${"b".repeat(64)}`,
      revision: 3,
      scope: "/p\nseq_1\n",
      generation: 0,
    });
    expect(result.current.playingEdit).toBe(false);
  });

  it("returns to the source on demand", async () => {
    apiStartPlayback.mockResolvedValue({ ok: true, started: false, playbackId: "b".repeat(64) });
    const { result } = renderHook((props: ReturnType<typeof input>) => usePlayEdit(props), {
      initialProps: input(),
      wrapper,
    });

    await act(async () => {
      await result.current.start();
    });
    expect(result.current.playingEdit).toBe(true);

    act(() => {
      result.current.backToSource();
    });

    expect(result.current.status).toEqual({ stage: "idle" });
    expect(result.current.playingEdit).toBe(false);
  });

  it("drops a superseded run instead of playing it", async () => {
    apiStartPlayback.mockResolvedValue({ ok: true, started: true, jobId: "job-1", playbackId: "a".repeat(64) });
    let resolveGet: ((record: unknown) => void) | null = null;
    apiGetJob.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveGet = resolve as (record: unknown) => void;
        }),
    );
    const { result } = renderHook((props: ReturnType<typeof input>) => usePlayEdit(props), {
      initialProps: input(),
      wrapper,
    });

    let started: Promise<void> | null = null;
    act(() => {
      started = result.current.start();
    });
    await act(async () => {
      result.current.backToSource();
      resolveGet?.(doneJob());
      await started;
    });

    expect(result.current.status).toEqual({ stage: "idle" });
    expect(result.current.playingEdit).toBe(false);
  });

  it("drops a delayed failure across a project switch", async () => {
    apiStartPlayback.mockResolvedValue({ ok: true, started: true, jobId: "job-1", playbackId: "a".repeat(64) });
    let rejectGet: ((cause: unknown) => void) | null = null;
    apiGetJob.mockImplementation(
      () =>
        new Promise((_, reject) => {
          rejectGet = reject;
        }),
    );
    const { result, rerender } = renderHook((props: ReturnType<typeof input>) => usePlayEdit(props), {
      initialProps: input(),
      wrapper,
    });

    let started: Promise<void> | null = null;
    act(() => {
      started = result.current.start();
    });
    rerender(input({ root: "/other" }));
    await act(async () => {
      rejectGet?.(new Error("the old poll failed"));
      await started;
    });

    expect(result.current.status).toEqual({ stage: "idle" });
    expect(result.current.playingEdit).toBe(false);
  });

  it("drops a stored error across a project switch", async () => {
    apiStartPlayback.mockRejectedValue(new Error("the network failed"));
    const { result, rerender } = renderHook((props: ReturnType<typeof input>) => usePlayEdit(props), {
      initialProps: input(),
      wrapper,
    });

    await act(async () => {
      await result.current.start();
    });
    expect(result.current.status).toMatchObject({
      stage: "error",
      message: "The edit could not be rendered. Try again.",
      detail: "the network failed",
    });

    rerender(input({ root: "/other" }));
    expect(result.current.status).toEqual({ stage: "idle" });
    expect(result.current.playingEdit).toBe(false);
  });

  it("drops a stored error across a revision change", async () => {
    apiStartPlayback.mockRejectedValue(new Error("the network failed"));
    const { result, rerender } = renderHook((props: ReturnType<typeof input>) => usePlayEdit(props), {
      initialProps: input(),
      wrapper,
    });

    await act(async () => {
      await result.current.start();
    });
    expect(result.current.status).toMatchObject({
      stage: "error",
      message: "The edit could not be rendered. Try again.",
      detail: "the network failed",
    });

    rerender(input({ revision: 4 }));
    expect(result.current.status).toEqual({ stage: "idle" });
    expect(result.current.playingEdit).toBe(false);
  });

  it("shows no old ready result on a return without a new Play edit", async () => {
    apiStartPlayback.mockResolvedValue({ ok: true, started: false, playbackId: "b".repeat(64) });
    const { result, rerender } = renderHook((props: ReturnType<typeof input>) => usePlayEdit(props), {
      initialProps: input(),
      wrapper,
    });

    await act(async () => {
      await result.current.start();
    });
    expect(result.current.playingEdit).toBe(true);

    rerender(input({ root: "/other" }));
    expect(result.current.status).toEqual({ stage: "idle" });
    expect(result.current.playingEdit).toBe(false);

    rerender(input());
    expect(result.current.status).toEqual({ stage: "idle" });
    expect(result.current.playingEdit).toBe(false);
    expect(apiStartPlayback).toHaveBeenCalledTimes(1);
  });

  it("drops a delayed result across a revision change", async () => {
    apiStartPlayback.mockResolvedValue({ ok: true, started: true, jobId: "job-1", playbackId: "a".repeat(64) });
    let resolveGet: ((record: unknown) => void) | null = null;
    apiGetJob.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveGet = resolve as (record: unknown) => void;
        }),
    );
    const { result, rerender } = renderHook((props: ReturnType<typeof input>) => usePlayEdit(props), {
      initialProps: input(),
      wrapper,
    });

    let started: Promise<void> | null = null;
    act(() => {
      started = result.current.start();
    });
    rerender(input({ revision: 4 }));
    await act(async () => {
      resolveGet?.(doneJob());
      await started;
    });

    expect(result.current.status).toEqual({ stage: "idle" });
    expect(result.current.playingEdit).toBe(false);
  });
});
