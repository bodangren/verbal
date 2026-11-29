// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { splitBeats } from "@verbal/takes";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { JobRecord } from "@verbal/core/browser";
import { jobMessageFor, useStudio, type StudioController, type StudioDeps } from "./use-studio";

const api = vi.hoisted(() => ({
  listTakes: vi.fn(),
  uploadTake: vi.fn(),
  getProject: vi.fn(),
  startTakeTranscript: vi.fn(),
  getTakeTranscript: vi.fn(),
  previewTakeReview: vi.fn(),
  runTakeReview: vi.fn(),
  buildCut: vi.fn(),
  renderCut: vi.fn(),
  getSequence: vi.fn(),
  retryTakeDraft: vi.fn(),
  openTakeDraft: vi.fn(),
}));

vi.mock("../lib/api-client", () => api);

function doneJob(id: string): JobRecord {
  return {
    id,
    kind: "capture",
    status: "done",
    createdAt: "2026-11-27T00:00:00.000Z",
    updatedAt: "2026-11-27T00:00:00.000Z",
    progress: 1,
    message: null,
    result: null,
    error: null,
  };
}

const takeFixture = {
  id: "take-1",
  fileName: "take-1.mp4",
  createdAt: "2026-11-27T00:00:00.000Z",
  durationSeconds: 3,
};

const projectFixture = {
  schemaVersion: 1,
  id: "p1",
  name: "Demo",
  createdAt: "2026-11-27T00:00:00.000Z",
};

function makeDeps(overrides: Partial<StudioDeps> = {}): StudioDeps {
  return {
    open: false,
    root: "/p",
    rootRef: { current: "/p" },
    script: "Hello world.",
    projectName: "Demo",
    hasMedia: false,
    language: "auto",
    onLanguageSave: vi.fn(async () => undefined),
    words: 2,
    readTime: "0:01",
    reducedMotion: false,
    cameraAvailable: false,
    mode: "ingest",
    paneError: null,
    resetPrompterRef: { current: () => undefined },
    onClose: vi.fn(),
    onOpenEdit: vi.fn(),
    onScriptChange: vi.fn(),
    onUseTranscript: vi.fn(),
    onDismissError: vi.fn(),
    setMessage: vi.fn(),
    setJob: vi.fn(),
    setProject: vi.fn(),
    pollJob: vi.fn(async () => doneJob("job-1")),
    guard: vi.fn(async (run: () => Promise<void>) => {
      await run();
    }),
    ...overrides,
  };
}

beforeEach(() => {
  cleanup();
  for (const fn of Object.values(api)) {
    fn.mockReset();
  }
  api.listTakes.mockResolvedValue({ takes: [] });
  api.getSequence.mockResolvedValue({ sourceId: "src_old" });
  api.openTakeDraft.mockResolvedValue({ sourceId: "src_draft" });
  api.retryTakeDraft.mockResolvedValue({ id: "job-2" });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function installRecorderEnvironment(deferredStop?: { finish: () => void }) {
  vi.stubGlobal("navigator", {
    mediaDevices: {
      getUserMedia: vi.fn(async () => ({ getTracks: () => [] } as unknown as MediaStream)),
      enumerateDevices: vi.fn(async () => []),
    },
  });
  class FakeMediaRecorder {
    static isTypeSupported(): boolean { return true; }
    state = "inactive";
    ondataavailable: ((event: { data: Blob }) => void) | null = null;
    onstop: (() => void) | null = null;
    start(): void { this.state = "recording"; }
    stop(): void {
      this.state = "inactive";
      const finish = () => {
        this.ondataavailable?.({ data: new Blob(["take"]) });
        this.onstop?.();
      };
      if (deferredStop === undefined) finish();
      else deferredStop.finish = finish;
    }
  }
  vi.stubGlobal("MediaRecorder", FakeMediaRecorder);
}

async function beginRecording(
  result: { current: StudioController },
  setupEnvironment = true,
) {
  if (!vi.isFakeTimers()) vi.useFakeTimers();
  if (setupEnvironment) installRecorderEnvironment();
  act(() => result.current.capture.onStart());
  await act(async () => {
    for (let index = 0; index < 6; index += 1) await Promise.resolve();
    await vi.advanceTimersByTimeAsync(3000);
  });
  expect(result.current.capture.state).toBe("recording");
}

describe("useStudio", () => {
  it("loads the take list when the project root changes", async () => {
    api.listTakes.mockResolvedValue({ takes: [takeFixture] });

    const { result } = renderHook(() => useStudio(makeDeps()));

    await waitFor(() => expect(api.listTakes).toHaveBeenCalledWith("/p"));
    await waitFor(() => expect(result.current.capture.takes).toEqual([takeFixture]));
  });

  it("restores stored draft states after a reload", async () => {
    const base = {
      fileName: "take.mp4",
      createdAt: "2026-11-27T00:00:00.000Z",
      durationSeconds: 3,
    };
    api.listTakes.mockResolvedValue({
      takes: [
        {
          ...base,
          id: "take-marks",
          fileName: "take-marks.mp4",
          draft: {
            step: "transcribed",
            error: "The stored markers are not valid, so edit the take by hand.",
            code: "markers",
            sourceId: "src_1",
          },
        },
        {
          ...base,
          id: "take-apply",
          fileName: "take-apply.mp4",
          draft: {
            step: "transcribed",
            error: "The source has edits, so the draft was not applied.",
            code: "apply",
            sourceId: "src_2",
          },
        },
        {
          ...base,
          id: "take-done",
          fileName: "take-done.mp4",
          draft: { step: "drafted", error: null, code: null, sourceId: "src_3" },
        },
      ],
    });

    const { result } = renderHook(() => useStudio(makeDeps()));

    await waitFor(() => expect(result.current.capture.takes).toHaveLength(3));
    const statuses = Object.fromEntries(
      result.current.capture.takes.map((take) => [take.id, take.draft]),
    );
    expect(statuses["take-marks"]).toMatchObject({
      state: "failed",
      retryable: false,
      detection: false,
      message: "The stored markers are not valid, so edit the take by hand.",
      step: "transcribed",
    });
    expect(statuses["take-apply"]).toMatchObject({ state: "failed", retryable: true });
    expect(statuses["take-done"]).toMatchObject({ state: "drafted", ready: true });
  });

  it("does not list takes while no project is open", async () => {
    api.listTakes.mockClear();
    api.listTakes.mockResolvedValue({ takes: [] });

    renderHook(() => useStudio(makeDeps({ root: "" })));
    await act(async () => {
      await Promise.resolve();
    });

    expect(api.listTakes).not.toHaveBeenCalled();
  });

  it("falls back to an empty take list when the fetch fails", async () => {
    api.listTakes.mockRejectedValue(new Error("boom"));

    const { result } = renderHook(() => useStudio(makeDeps()));

    await waitFor(() => expect(result.current.capture.takes).toEqual([]));
  });

  it("closes: calls onClose and stops the prompter", () => {
    const deps = makeDeps();
    const { result } = renderHook(() => useStudio(deps));

    act(() => result.current.onTogglePlay());
    expect(result.current.prompter.playing).toBe(true);

    act(() => result.current.close());
    expect(deps.onClose).toHaveBeenCalledTimes(1);
    expect(result.current.prompter.playing).toBe(false);
  });

  it("drives the prompter controls", () => {
    const { result } = renderHook(() => useStudio(makeDeps()));

    act(() => result.current.onWpmChange(200));
    expect(result.current.prompter.wpm).toBe(200);

    act(() => result.current.onToggleMirror());
    expect(result.current.prompter.mirror).toBe(true);

    act(() => result.current.onFontSizeChange(60));
    expect(result.current.prompter.fontSize).toBe(60);

    act(() => result.current.onReset());
    expect(result.current.prompter.offsetWords).toBe(0);
  });

  it("jumps to the first Thai word of the selected beat", () => {
    const { result } = renderHook(() =>
      useStudio(makeDeps({ script: "สวัสดีครับวันนี้ดี\nขอบคุณมากลาก่อน" })),
    );

    act(() => result.current.onReread("b1"));

    expect(result.current.prompter.offsetWords).toBe(5);
  });

  it("exposes the reset handle Home calls on a script change", () => {
    const reset = { current: () => undefined };
    const deps = makeDeps({ resetPrompterRef: reset });
    const { result } = renderHook(() => useStudio(deps));

    act(() => result.current.onTogglePlay());
    expect(result.current.prompter.playing).toBe(true);

    act(() => reset.current());
    expect(result.current.prompter.playing).toBe(false);
    expect(result.current.prompter.offsetWords).toBe(0);
  });

  it("records and uploads a take", async () => {
    vi.stubGlobal("navigator", {
      mediaDevices: {
        getUserMedia: vi.fn(async () => ({ getTracks: () => [] } as unknown as MediaStream)),
        enumerateDevices: vi.fn(async () => []),
      },
    });

    class FakeMediaRecorder {
      static isTypeSupported(): boolean {
        return true;
      }
      state = "inactive";
      ondataavailable: ((event: { data: Blob }) => void) | null = null;
      onstop: (() => void) | null = null;
      start(): void {
        this.state = "recording";
      }
      stop(): void {
        this.state = "inactive";
        this.ondataavailable?.({ data: new Blob(["take"]) });
        this.onstop?.();
      }
    }
    vi.stubGlobal("MediaRecorder", FakeMediaRecorder);

    api.uploadTake.mockResolvedValue(doneJob("job-1"));
    api.listTakes.mockResolvedValue({ takes: [takeFixture] });
    api.getProject.mockResolvedValue(projectFixture);

    const deps = makeDeps();
    const { result } = renderHook(() => useStudio(deps));

    act(() => result.current.capture.onStart());
    await waitFor(() => expect(result.current.capture.state).toBe("recording"), {
      timeout: 5000,
    });

    act(() => result.current.capture.onStop());
    await waitFor(() => expect(api.uploadTake).toHaveBeenCalled(), { timeout: 5000 });
    await waitFor(() => expect(result.current.capture.takes).toEqual([takeFixture]));

    expect(api.uploadTake).toHaveBeenCalledWith(
      expect.objectContaining({
        root: "/p",
        script: "Hello world.",
        language: "auto",
        markers: [{ kind: "start", beatId: "b0", attempt: 1, recordedSeconds: 0 }],
        recordedSeconds: expect.any(Number),
      }),
    );
    expect(api.listTakes).toHaveBeenCalledWith("/p");
    expect(api.getProject).toHaveBeenCalledWith("/p");
    expect(deps.setProject).toHaveBeenCalledWith(projectFixture);
    expect(deps.setMessage).toHaveBeenCalledWith("Take saved");
    expect(deps.setJob).toHaveBeenCalled();
    expect(result.current.capture.state).toBe("idle");
  });

  it("records start, next, and retry markers while recording", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("navigator", {
      mediaDevices: {
        getUserMedia: vi.fn(async () => ({ getTracks: () => [] } as unknown as MediaStream)),
        enumerateDevices: vi.fn(async () => []),
      },
    });
    class FakeMediaRecorder {
      static isTypeSupported(): boolean { return true; }
      state = "inactive";
      ondataavailable: ((event: { data: Blob }) => void) | null = null;
      onstop: (() => void) | null = null;
      start(): void { this.state = "recording"; }
      stop(): void { this.state = "inactive"; this.onstop?.(); }
    }
    vi.stubGlobal("MediaRecorder", FakeMediaRecorder);
    const { result } = renderHook(() =>
      useStudio(makeDeps({ script: "First.\nSecond." })),
    );
    act(() => result.current.capture.onStart());
    await act(async () => {
      await Promise.resolve();
      await vi.advanceTimersByTimeAsync(3000);
      await Promise.resolve();
    });
    expect(result.current.markers).toEqual([
      { kind: "start", beatId: "b0", attempt: 1, recordedSeconds: 0 },
    ]);
    await act(async () => { await vi.advanceTimersByTimeAsync(250); });
    act(() => {
      result.current.capture.onNextBeat();
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(250); });
    act(() => result.current.capture.onRetryBeat());
    expect(result.current.markers).toEqual([
      { kind: "start", beatId: "b0", attempt: 1, recordedSeconds: 0 },
      { kind: "next", beatId: "b1", attempt: 1, recordedSeconds: expect.any(Number) },
      { kind: "retry", beatId: "b1", attempt: 2, recordedSeconds: expect.any(Number) },
    ]);
    expect(result.current.markers[2]!.recordedSeconds).toBeGreaterThanOrEqual(0.25);
    expect(result.current.prompter.offsetWords).toBe(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(100); });
    expect(result.current.prompter.offsetWords).toBeGreaterThanOrEqual(1);
    const count = result.current.markers.length;
    act(() => result.current.capture.onRetryBeat());
    expect(result.current.markers).toHaveLength(count);
    act(() => result.current.capture.onNextBeat());
    expect(result.current.markers).toHaveLength(count);
  });

  it("keeps a null project language for the upload task to resolve", async () => {
    const { result } = renderHook(() =>
      useStudio(makeDeps({ language: null, script: "Fixed take text." })),
    );
    await beginRecording(result);
    expect(result.current.takeScript).toBe("Fixed take text.");
    expect(result.current.takeLanguage).toBeNull();
  });

  it("keeps a Retry jump when the running prompter clock ticks", async () => {
    vi.useFakeTimers();
    let now = 0;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    const { result } = renderHook(() =>
      useStudio(makeDeps({ script: "One two three four.\nFive six." })),
    );
    await beginRecording(result);
    now = 3000;
    await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
    expect(result.current.prompter.offsetWords).toBeGreaterThan(4);
    act(() => result.current.capture.onRetryBeat());
    expect(result.current.prompter.offsetWords).toBe(0);
    now += 100;
    await act(async () => { await vi.advanceTimersByTimeAsync(100); });
    expect(result.current.prompter.offsetWords).toBeCloseTo(0.25);
  });

  it("accepts rapid Retry presses only after 0.25 seconds", async () => {
    vi.useFakeTimers();
    let now = 0;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    const { result } = renderHook(() => useStudio(makeDeps()));
    await beginRecording(result);
    now = 100;
    act(() => result.current.capture.onRetryBeat());
    now = 200;
    act(() => result.current.capture.onRetryBeat());
    now = 300;
    act(() => result.current.capture.onRetryBeat());
    expect(result.current.markers).toHaveLength(2);
    now = 550;
    act(() => result.current.capture.onRetryBeat());
    expect(result.current.markers).toHaveLength(3);
  });

  it("does not add markers during countdown, upload, or after Stop", async () => {
    vi.useFakeTimers();
    installRecorderEnvironment();
    vi.stubGlobal("FileReader", class {
      result = "data:video/webm;base64,dGFrZQ==";
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      readAsDataURL(): void { this.onload?.(); }
    });
    api.uploadTake.mockResolvedValue(doneJob("job-1"));
    api.listTakes.mockResolvedValue({ takes: [takeFixture] });
    api.getProject.mockResolvedValue(projectFixture);
    let now = 0;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    const { result } = renderHook(() => useStudio(makeDeps()));
    act(() => result.current.capture.onStart());
    await act(async () => {
      for (let index = 0; index < 6; index += 1) await Promise.resolve();
    });
    expect(result.current.capture.state).toBe("countdown");
    const noMarkers = result.current.markers;
    act(() => result.current.capture.onNextBeat());
    expect(result.current.markers).toBe(noMarkers);
    await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
    expect(result.current.capture.state).toBe("recording");
    now = 300;
    act(() => result.current.capture.onRetryBeat());
    const recordedMarkers = result.current.markers;
    act(() => result.current.capture.onStop());
    expect(result.current.capture.state).toBe("uploading");
    act(() => result.current.capture.onRetryBeat());
    expect(result.current.markers).toBe(recordedMarkers);
    await act(async () => {
      for (let index = 0; index < 12; index += 1) await Promise.resolve();
    });
    expect(result.current.capture.state).toBe("idle");
    act(() => result.current.capture.onNextBeat());
    expect(result.current.markers).toBe(recordedMarkers);
  });

  it("ignores Next on the final beat and announces Last beat.", async () => {
    let now = 0;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    const deps = makeDeps({ script: "One beat." });
    const { result } = renderHook(() => useStudio(deps));
    await beginRecording(result);
    now = 250;
    act(() => result.current.capture.onNextBeat());
    expect(result.current.markers).toHaveLength(1);
    expect(result.current.capture.markerAnnouncement).toBe("Last beat.");
    expect(deps.setMessage).not.toHaveBeenCalledWith("Last beat.");
    // A second press changes the live text, so a screen reader speaks it again.
    const first = result.current.capture.markerAnnouncement;
    act(() => result.current.capture.onNextBeat());
    expect(result.current.capture.markerAnnouncement).not.toBe(first);
    expect(result.current.capture.markerAnnouncement.trim()).toBe("Last beat.");
  });

  it("does not let Home reset the prompter during recording", async () => {
    vi.useFakeTimers();
    const resetPrompterRef = { current: () => undefined };
    const { result } = renderHook(() => useStudio(makeDeps({ resetPrompterRef })));
    await beginRecording(result);
    const before = result.current.prompter.offsetWords;
    act(() => resetPrompterRef.current());
    expect(result.current.prompter.playing).toBe(true);
    expect(result.current.prompter.offsetWords).toBe(before);
  });

  it("keeps a Next jump when the running prompter clock ticks", async () => {
    vi.useFakeTimers();
    let now = 0;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    const { result } = renderHook(() =>
      useStudio(makeDeps({ script: "One two three four.\nFive six." })),
    );
    await beginRecording(result);
    now = 3000;
    await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
    expect(result.current.prompter.offsetWords).toBeGreaterThan(4);
    act(() => result.current.capture.onNextBeat());
    expect(result.current.prompter.offsetWords).toBe(4);
    now += 100;
    await act(async () => { await vi.advanceTimersByTimeAsync(100); });
    expect(result.current.prompter.offsetWords).toBeCloseTo(4.25);
  });

  it("uses Thai beat word counts for Next and Retry jumps", async () => {
    vi.useFakeTimers();
    let now = 0;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    const { result } = renderHook(() =>
      useStudio(makeDeps({ script: "สวัสดีครับวันนี้ดี\nขอบคุณมากลาก่อน" })),
    );
    await beginRecording(result);
    // The expected offset comes from the segmenter, so a newer ICU cannot break the test.
    const firstBeatWords = splitBeats("สวัสดีครับวันนี้ดี\nขอบคุณมากลาก่อน")[0]!.wordCount;
    now = 300;
    act(() => result.current.capture.onNextBeat());
    expect(result.current.prompter.offsetWords).toBe(firstBeatWords);
    now = 600;
    act(() => result.current.capture.onRetryBeat());
    expect(result.current.prompter.offsetWords).toBe(firstBeatWords);
  });

  it("resumes the prompter after Next and Retry", async () => {
    vi.useFakeTimers();
    let now = 0;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    const { result } = renderHook(() =>
      useStudio(makeDeps({ script: "First.\nSecond." })),
    );
    await beginRecording(result);
    act(() => result.current.onTogglePlay());
    expect(result.current.prompter.playing).toBe(false);
    now = 300;
    act(() => result.current.capture.onRetryBeat());
    expect(result.current.prompter.playing).toBe(true);
    act(() => result.current.onTogglePlay());
    expect(result.current.prompter.playing).toBe(false);
    now = 600;
    act(() => result.current.capture.onNextBeat());
    expect(result.current.prompter.playing).toBe(true);
  });

  it("ends the recording clock when Stop begins, before recorder completion", async () => {
    vi.useFakeTimers();
    let now = 0;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    const deferredStop = { finish: () => undefined };
    installRecorderEnvironment(deferredStop);
    vi.stubGlobal("FileReader", class {
      result = "data:video/webm;base64,dGFrZQ==";
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      readAsDataURL(): void { this.onload?.(); }
    });
    api.uploadTake.mockResolvedValue(doneJob("job-1"));
    api.listTakes.mockResolvedValue({ takes: [takeFixture] });
    api.getProject.mockResolvedValue(projectFixture);
    const { result } = renderHook(() =>
      useStudio(makeDeps({ script: "First.\nSecond." })),
    );
    await beginRecording(result, false);
    now = 1250;
    act(() => result.current.capture.onRetryBeat());
    now = 1500;
    act(() => result.current.capture.onStop());
    now = 4000;
    await act(async () => {
      deferredStop.finish();
      for (let index = 0; index < 12; index += 1) await Promise.resolve();
    });
    const upload = api.uploadTake.mock.calls[0]?.[0] as {
      recordedSeconds: number;
      markers: { recordedSeconds: number }[];
      durationSeconds: number;
    };
    expect(upload.recordedSeconds).toBe(1.5);
    expect(upload.durationSeconds).toBe(1.5);
    expect(upload.markers.at(-1)!.recordedSeconds).toBe(1.25);
    expect(upload.markers.at(-1)!.recordedSeconds).toBeLessThan(upload.recordedSeconds);
  });

  it("keeps a playing prompter at the Reread beat after the next tick", async () => {
    vi.useFakeTimers();
    let now = 0;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    const { result } = renderHook(() =>
      useStudio(makeDeps({ script: "One two three four.\nFive six." })),
    );
    act(() => result.current.onTogglePlay());
    now = 4000;
    await act(async () => { await vi.advanceTimersByTimeAsync(4000); });
    expect(result.current.prompter.offsetWords).toBeGreaterThan(4);
    act(() => result.current.onReread("b1"));
    expect(result.current.prompter.offsetWords).toBe(4);
    now = 4100;
    await act(async () => { await vi.advanceTimersByTimeAsync(100); });
    expect(result.current.prompter.offsetWords).toBeCloseTo(4.25);
  });

  async function openReview(result: { current: StudioController }) {
    api.startTakeTranscript.mockResolvedValue(doneJob("job-1"));
    api.getTakeTranscript.mockResolvedValue({ words: [] });

    await act(async () => {
      result.current.onReview("take-1");
    });
    await waitFor(() => expect(result.current.review?.takeId).toBe("take-1"));
  }

  it("renderCut sets rendering true, then false once, on success", async () => {
    let resolveRender!: (job: JobRecord) => void;
    api.renderCut.mockReturnValue(
      new Promise<JobRecord>((resolve) => {
        resolveRender = resolve;
      }),
    );
    api.getProject.mockResolvedValue(projectFixture);

    const deps = makeDeps();
    const { result } = renderHook(() => useStudio(deps));
    await openReview(result);

    act(() => {
      result.current.onRenderCut();
    });
    expect(result.current.rendering).toBe(true);

    await act(async () => {
      resolveRender(doneJob("job-1"));
    });
    await waitFor(() => expect(result.current.rendering).toBe(false));
    expect(deps.setMessage).toHaveBeenCalledWith("Cut rendered");
  });

  it("renderCut resets rendering once when the render fails", async () => {
    api.renderCut.mockRejectedValue(new Error("render failed"));
    api.getProject.mockResolvedValue(projectFixture);

    const deps = makeDeps({
      guard: async (run: () => Promise<void>) => {
        try {
          await run();
        } catch {
          // The page turns this into a pane error; the hook must still reset.
        }
      },
    });
    const { result } = renderHook(() => useStudio(deps));
    await openReview(result);

    await act(async () => {
      result.current.onRenderCut();
    });
    await waitFor(() => expect(result.current.rendering).toBe(false));
  });

  async function stopWithDraft(
    result: { current: StudioController },
    draftResult: unknown,
  ): Promise<string> {
    vi.stubGlobal("FileReader", class {
      result = "data:video/webm;base64,dGFrZQ==";
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      readAsDataURL(): void { this.onload?.(); }
    });
    api.uploadTake.mockImplementation(async () => ({
      ...doneJob("job-1"),
      result: draftResult,
    }));
    api.listTakes.mockImplementation(async () => ({
      takes: [{ ...takeFixture, id: (api.uploadTake.mock.calls[0]?.[0] as { takeId: string }).takeId }],
    }));
    api.getProject.mockResolvedValue(projectFixture);

    await beginRecording(result);
    vi.useRealTimers();
    await act(async () => {
      result.current.capture.onStop();
    });
    return (api.uploadTake.mock.calls[0]?.[0] as { takeId: string }).takeId;
  }

  it("opens Edit after Stop when the draft is ready and the source is unchanged", async () => {
    const draft = {
      status: "drafted",
      sourceId: "src_draft",
      firstRevision: 1,
      lastRevision: 2,
    };
    const deps = makeDeps({
      pollJob: vi.fn(async () => ({ ...doneJob("job-1"), result: draft })),
    });
    const { result } = renderHook(() => useStudio(deps));

    const takeId = await stopWithDraft(result, draft);

    await waitFor(() => expect(deps.onOpenEdit).toHaveBeenCalledWith(takeId, "/p"));
    expect(result.current.capture.state).toBe("idle");
    expect(api.openTakeDraft).toHaveBeenCalledWith("/p", takeId, "src_old");
  });

  it("keeps the Studio open and offers Open in Edit when activation conflicts", async () => {
    const draft = {
      status: "drafted",
      sourceId: "src_draft",
      firstRevision: 1,
      lastRevision: 2,
    };
    api.openTakeDraft.mockRejectedValueOnce(new Error("the active source changed"));
    const deps = makeDeps({
      pollJob: vi.fn(async () => ({ ...doneJob("job-1"), result: draft })),
    });
    const { result } = renderHook(() => useStudio(deps));

    const takeId = await stopWithDraft(result, draft);

    await waitFor(() =>
      expect(result.current.capture.takes[0]?.draft).toMatchObject({
        state: "drafted",
        ready: true,
      }),
    );
    expect(deps.onOpenEdit).not.toHaveBeenCalled();
    expect(takeId).not.toBe("");
  });

  it("returns to idle and offers Retry after a failed draft", async () => {
    const failed = {
      status: "failed",
      step: "registered",
      message: "Source registration failed, so retry the take.",
      reason: "register",
      retryable: true,
    };
    const drafted = {
      status: "drafted",
      sourceId: "src_draft",
      firstRevision: 1,
      lastRevision: 2,
    };
    const deps = makeDeps({
      pollJob: vi.fn()
        .mockResolvedValueOnce({ ...doneJob("job-1"), result: failed })
        .mockResolvedValueOnce({ ...doneJob("job-2"), result: drafted }),
    });
    const { result } = renderHook(() => useStudio(deps));

    const takeId = await stopWithDraft(result, failed);

    await waitFor(() => expect(result.current.capture.state).toBe("idle"));
    await waitFor(() =>
      expect(result.current.capture.takes[0]?.draft).toMatchObject({
        state: "failed",
        step: "registered",
        retryable: true,
      }),
    );

    api.retryTakeDraft.mockResolvedValue({ id: "job-2" });
    await act(async () => {
      result.current.capture.onRetryDraft?.(takeId);
    });

    expect(api.retryTakeDraft).toHaveBeenCalledWith("/p", takeId);
    await waitFor(() => expect(deps.onOpenEdit).toHaveBeenCalledWith(takeId, "/p"));
  });

  it("shows only the take's own job message, capitalised", () => {
    const job = { ...doneJob("job-1"), message: "transcribing" };
    expect(jobMessageFor(job, "job-1")).toBe("Transcribing");
    expect(jobMessageFor(job, "job-2")).toBeUndefined();
    expect(jobMessageFor({ ...job, message: null }, "job-1")).toBeUndefined();
  });

  it("stops refreshing when a stored draft is no longer running", async () => {
    vi.useFakeTimers();
    api.listTakes.mockResolvedValue({
      takes: [{
        ...takeFixture,
        draft: { step: "registered", error: null, code: null, sourceId: "src_1", running: false },
      }],
    });
    renderHook(() => useStudio(makeDeps()));
    await act(async () => {
      await Promise.resolve();
    });
    const calls = api.listTakes.mock.calls.length;

    await act(async () => {
      await vi.advanceTimersByTimeAsync(2500);
    });

    expect(api.listTakes).toHaveBeenCalledTimes(calls);
  });

  it("does not open another project's Edit or overwrite its takes after Stop", async () => {
    const draft = {
      status: "drafted",
      sourceId: "src_draft",
      firstRevision: 1,
      lastRevision: 2,
    };
    let finish!: (record: JobRecord) => void;
    const deps = makeDeps({
      pollJob: vi.fn(() => new Promise<JobRecord>((resolve) => { finish = resolve; })),
    });
    const { result } = renderHook(() => useStudio(deps));
    api.uploadTake.mockResolvedValue(doneJob("job-1"));

    await beginRecording(result);
    vi.useRealTimers();
    await act(async () => {
      result.current.capture.onStop();
      await Promise.resolve();
    });
    await waitFor(() => expect(deps.pollJob).toHaveBeenCalled());
    api.listTakes.mockClear();
    api.getProject.mockClear();
    deps.rootRef!.current = "/other";
    await act(async () => {
      finish({ ...doneJob("job-1"), result: draft });
    });

    expect(deps.onOpenEdit).not.toHaveBeenCalled();
    expect(api.openTakeDraft).not.toHaveBeenCalled();
    expect(api.listTakes).not.toHaveBeenCalled();
    expect(api.getProject).not.toHaveBeenCalled();
  });

  it("clears the draft announcement when a new take starts", async () => {
    const draft = {
      status: "drafted",
      sourceId: "src_draft",
      firstRevision: 1,
      lastRevision: 2,
    };
    const deps = makeDeps({
      pollJob: vi.fn(async () => ({ ...doneJob("job-1"), result: draft })),
    });
    const { result } = renderHook(() => useStudio(deps));
    await stopWithDraft(result, draft);
    await waitFor(() => expect(result.current.capture.draftAnnouncement?.text).toBe("Draft ready."));

    await beginRecording(result);

    expect(result.current.capture.draftAnnouncement?.text).toBe("");
    expect(result.current.capture.state).toBe("recording");
  });

  it("names a failed draft in the page message and opens the panels", async () => {
    const failed = {
      status: "failed",
      step: "registered",
      message: "Source registration failed, so retry the take.",
      reason: "register",
      retryable: true,
    };
    const deps = makeDeps({
      pollJob: vi.fn(async () => ({ ...doneJob("job-1"), result: failed })),
    });
    const { result } = renderHook(() => useStudio(deps));

    await stopWithDraft(result, failed);

    expect(deps.setMessage).toHaveBeenCalledWith("Draft failed. Open Takes to retry.");
    expect(result.current.capture.panelRequest).toBeGreaterThan(0);
  });

  it("moves focus to the Edit view after a successful draft", async () => {
    const draft = {
      status: "drafted",
      sourceId: "src_draft",
      firstRevision: 1,
      lastRevision: 2,
    };
    const deps = makeDeps({
      pollJob: vi.fn(async () => ({ ...doneJob("job-1"), result: draft })),
      onOpenEdit: vi.fn(async () => {
        document.body.innerHTML = '<button id="edit-active" aria-current="page">Edit</button>';
      }),
    });
    const { result } = renderHook(() => useStudio(deps));

    await stopWithDraft(result, draft);

    await waitFor(() => expect(document.activeElement?.id).toBe("edit-active"));
  });
});
