// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import type { JobRecord } from "@verbal/core/browser";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getJob } from "../lib/api-client";
import { JobProvider, useJob, useJobActions } from "./use-job";

vi.mock("../lib/api-client", () => ({ getJob: vi.fn() }));

const reads = vi.mocked(getJob);
const SECOND = 1_000;
const MINUTE = 60 * SECOND;

function record(status: JobRecord["status"]): JobRecord {
  return {
    id: "job-1",
    kind: "export",
    status,
    createdAt: "2026-12-24T00:00:00.000Z",
    updatedAt: "2026-12-24T00:00:00.000Z",
    progress: status === "done" ? 1 : 0.5,
    message: null,
    result: null,
    error: null,
  };
}

/** The error of a request that the server answered. */
const answered = (status: number, message: string) => Object.assign(new Error(message), { status });

/** How the server answers at `elapsed` milliseconds after the start. */
function server(answer: (elapsed: number) => JobRecord | Error): void {
  const start = Date.now();
  reads.mockImplementation(async () => {
    const value = answer(Date.now() - start);
    if (value instanceof Error) throw value;
    return value;
  });
}

/** The option of a caller whose panel says that Verbal does not answer. */
const KEEP = { keepWaiting: true };

type Outcome = { done?: JobRecord; failed?: unknown };

function outcomeOf(read: Promise<JobRecord>): Outcome {
  const outcome: Outcome = {};
  read.then(
    (done) => {
      outcome.done = done;
    },
    (failed: unknown) => {
      outcome.failed = failed;
    },
  );
  return outcome;
}

function watch(options?: typeof KEEP) {
  const view = renderHook(() => ({ ...useJob(), ...useJobActions() }), { wrapper: JobProvider });
  let outcome: Outcome = {};
  act(() => {
    outcome = outcomeOf(view.result.current.pollJob("job-1", options));
  });
  return { view, outcome };
}

const pass = (milliseconds: number) =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(milliseconds);
  });

beforeEach(() => {
  vi.useFakeTimers();
  reads.mockReset();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("the watch of a job", () => {
  it("reads a job of 20 minutes to its end", async () => {
    server((elapsed) => record(elapsed < 20 * MINUTE ? "running" : "done"));
    const { view, outcome } = watch();

    await pass(19 * MINUTE);
    expect(outcome).toEqual({});
    expect(view.result.current.runningJob).toBe(true);

    await pass(2 * MINUTE);
    expect(outcome.done?.status).toBe("done");
    expect(view.result.current.runningJob).toBe(false);
  });

  it.each([
    ["no connection", () => new TypeError("Failed to fetch")],
    ["a 503", () => answered(503, "HTTP 503")],
  ])("goes on after 10 s of %s", async (_name, fault) => {
    server((elapsed) => {
      if (elapsed >= 2 * SECOND && elapsed < 12 * SECOND) return fault();
      return record(elapsed < 20 * SECOND ? "running" : "done");
    });
    const { outcome } = watch();

    await pass(30 * SECOND);

    expect(outcome.done?.status).toBe("done");
    expect(outcome.failed).toBeUndefined();
  });

  it("waits longer between the reads while the server is away", async () => {
    server(() => new TypeError("Failed to fetch"));
    const times: number[] = [];
    const answers = reads.getMockImplementation()!;
    const start = Date.now();
    reads.mockImplementation((id) => {
      times.push(Date.now() - start);
      return answers(id);
    });
    watch();

    await pass(18 * SECOND);

    expect(times).toEqual([0, 500, 1_500, 3_500, 7_500, 12_500, 17_500]);
  });

  it("throws the last error when the server is away for good", async () => {
    let count = 0;
    server(() => new TypeError(`Failed to fetch ${(count += 1)}`));
    const { outcome } = watch();

    await pass(2 * MINUTE - SECOND);
    expect(outcome).toEqual({});

    await pass(10 * SECOND);
    expect(outcome.failed).toEqual(new TypeError(`Failed to fetch ${count}`));
    expect(vi.getTimerCount()).toBe(0);
  });

  it("counts the two minutes again after each answer", async () => {
    // Away for 90 s, one answer, away for 90 s again.
    server((elapsed) => {
      const away = (elapsed > 0 && elapsed < 90 * SECOND) || (elapsed > 100 * SECOND && elapsed < 190 * SECOND);
      if (away) return new TypeError("Failed to fetch");
      return record(elapsed < 200 * SECOND ? "running" : "done");
    });
    const { outcome } = watch();

    await pass(4 * MINUTE);

    expect(outcome.done?.status).toBe("done");
  });

  it("throws a 404 at once and drops the job that the server does not know", async () => {
    server((elapsed) => (elapsed < SECOND ? record("running") : answered(404, "job not found")));
    const { view, outcome } = watch();

    await pass(SECOND);

    expect(outcome.failed).toEqual(answered(404, "job not found"));
    expect(reads).toHaveBeenCalledTimes(3);
    expect(view.result.current.job).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    ["a 400", () => answered(400, "invalid job id")],
    ["an error that is no transport fault", () => new Error("the poll failed")],
  ])("throws %s at once", async (_name, fault) => {
    server(() => fault());
    const { outcome } = watch();

    await pass(0);

    expect(outcome.failed).toEqual(fault());
    expect(reads).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  /** Running for 2 s, then no server until `back`, then done. */
  const outage = (back: number) => (elapsed: number) => {
    if (elapsed >= 2 * SECOND && elapsed < back) return new TypeError("Failed to fetch");
    return record(elapsed < back ? "running" : "done");
  };

  it("goes on past two minutes for a job that it knows as running, each 5 s", async () => {
    server(outage(5 * MINUTE));
    const times: number[] = [];
    const answers = reads.getMockImplementation()!;
    const start = Date.now();
    reads.mockImplementation((id) => {
      times.push(Date.now() - start);
      return answers(id);
    });
    const { view, outcome } = watch(KEEP);

    await pass(MINUTE);
    expect(view.result.current.noAnswer).toBe(false);

    await pass(2 * MINUTE);
    expect(outcome).toEqual({});
    expect(view.result.current.runningJob).toBe(true);
    expect(view.result.current.noAnswer).toBe(true);
    const late = times.filter((time) => time > 2 * MINUTE);
    expect(late.slice(1).map((time, index) => time - late[index]!)).toEqual(
      late.slice(1).map(() => 5 * SECOND),
    );

    await pass(3 * MINUTE);
    expect(outcome.done?.status).toBe("done");
    expect(view.result.current.noAnswer).toBe(false);
    expect(view.result.current.runningJob).toBe(false);
  });

  it("takes the state of a queued job from its caller", async () => {
    server((elapsed) =>
      elapsed < 3 * MINUTE ? new TypeError("Failed to fetch") : record("done"),
    );
    const view = renderHook(() => ({ ...useJob(), ...useJobActions() }), { wrapper: JobProvider });
    const outcome: { done?: JobRecord; failed?: unknown } = {};
    act(() => {
      view.result.current.setJob(record("queued"));
      view.result.current.pollJob("job-1", KEEP).then(
        (done) => {
          outcome.done = done;
        },
        (failed: unknown) => {
          outcome.failed = failed;
        },
      );
    });

    await pass(4 * MINUTE);

    expect(outcome.failed).toBeUndefined();
    expect(outcome.done?.status).toBe("done");
  });

  it("takes the word about no answer away when the server says 404", async () => {
    server((elapsed) => {
      if (elapsed < SECOND) return record("running");
      return elapsed < 3 * MINUTE ? new TypeError("Failed to fetch") : answered(404, "job not found");
    });
    const { view, outcome } = watch(KEEP);
    await pass(150 * SECOND);
    expect(view.result.current.noAnswer).toBe(true);

    await pass(MINUTE);

    expect(outcome.failed).toEqual(answered(404, "job not found"));
    expect(view.result.current.noAnswer).toBe(false);
    expect(view.result.current.job).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("stops at an unmount while the server is away", async () => {
    server(outage(60 * MINUTE));
    const { view, outcome } = watch(KEEP);
    await pass(3 * MINUTE);

    view.unmount();
    await pass(MINUTE);

    expect(vi.getTimerCount()).toBe(0);
    expect(outcome).toEqual({});
  });

  it("goes on after a 200 answer that it cannot read", async () => {
    const actual = await vi.importActual<typeof import("../lib/api-client")>("../lib/api-client");
    reads.mockImplementation(actual.getJob);
    const start = Date.now();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        const elapsed = Date.now() - start;
        return {
          ok: true,
          status: 200,
          json: async () => {
            if (elapsed >= SECOND && elapsed < 5 * SECOND) throw new SyntaxError("Unexpected end");
            return record(elapsed < 8 * SECOND ? "running" : "done");
          },
        } as Response;
      }),
    );
    try {
      const { view, outcome } = watch();

      await pass(3 * SECOND);
      expect(outcome).toEqual({});
      expect(view.result.current.job?.status).toBe("running");

      await pass(15 * SECOND);
      expect(outcome.done?.status).toBe("done");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("keeps a finished job when an older answer of a second watch arrives", async () => {
    const answers: ((value: JobRecord) => void)[] = [];
    reads.mockImplementation(() => new Promise<JobRecord>((resolve) => answers.push(resolve)));
    const { view } = watch();
    act(() => {
      void view.result.current.pollJob("job-1");
    });
    await pass(0);
    expect(answers).toHaveLength(2);

    await act(async () => answers[0]!(record("done")));
    await act(async () => answers[1]!(record("running")));

    expect(view.result.current.job?.status).toBe("done");
    view.unmount();
  });

  it("ends after two minutes without an answer when its caller cannot say so", async () => {
    server(outage(60 * MINUTE));
    const { view, outcome } = watch();

    await pass(MINUTE);
    expect(outcome).toEqual({});
    await pass(2 * MINUTE);

    expect(outcome.failed).toEqual(new TypeError("Failed to fetch"));
    expect(view.result.current.noAnswer).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("ends such a watch too when no 200 answer can be read", async () => {
    const actual = await vi.importActual<typeof import("../lib/api-client")>("../lib/api-client");
    reads.mockImplementation(actual.getJob);
    const start = Date.now();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        const elapsed = Date.now() - start;
        return {
          ok: true,
          status: 200,
          json: async () => {
            if (elapsed >= SECOND) throw new SyntaxError("Unexpected end");
            return record("running");
          },
        } as Response;
      }),
    );
    try {
      const { view, outcome } = watch();

      await pass(3 * MINUTE);

      expect(outcome.done).toBeUndefined();
      expect(outcome.failed).toBeInstanceOf(TypeError);
      expect(view.result.current.job?.status).toBe("running");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("recovers when one watch of the job gave up and another still waits", async () => {
    server(outage(5 * MINUTE));
    const { view, outcome: waiting } = watch(KEEP);
    let plain: Outcome = {};
    act(() => {
      plain = outcomeOf(view.result.current.pollJob("job-1"));
    });

    await pass(3 * MINUTE);
    expect(plain.failed).toBeInstanceOf(TypeError);
    expect(waiting).toEqual({});
    expect(view.result.current.noAnswer).toBe(true);

    await pass(3 * MINUTE);
    expect(waiting.done?.status).toBe("done");
    expect(view.result.current.noAnswer).toBe(false);
    expect(view.result.current.job?.status).toBe("done");
  });

  it("stops when the provider unmounts", async () => {
    server(() => record("running"));
    const { view, outcome } = watch();
    await pass(2 * SECOND);
    const before = reads.mock.calls.length;

    view.unmount();
    await pass(MINUTE);

    expect(reads.mock.calls.length).toBeLessThanOrEqual(before + 1);
    expect(vi.getTimerCount()).toBe(0);
    // No later step of the caller runs.
    expect(outcome).toEqual({});
  });
});
