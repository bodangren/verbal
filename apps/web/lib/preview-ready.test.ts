import { describe, expect, it } from "vitest";
import {
  notifyPreviewBuild,
  notifyPreviewReady,
  subscribePreviewBuild,
  subscribePreviewReady,
} from "./preview-ready";

describe("preview ready signal", () => {
  it("runs the listeners of one root and keeps roots apart", () => {
    const heard: string[] = [];
    const stopA = subscribePreviewReady("/a", () => {
      heard.push("a");
    });
    const stopB = subscribePreviewReady("/b", () => {
      heard.push("b");
    });

    notifyPreviewReady("/a");
    notifyPreviewReady("/b");
    expect(heard).toEqual(["a", "b"]);

    stopA();
    notifyPreviewReady("/a");
    notifyPreviewReady("/b");
    expect(heard).toEqual(["a", "b", "b"]);
    stopB();
  });

  it("ignores a root with no listeners", () => {
    expect(() => notifyPreviewReady("/quiet")).not.toThrow();
  });
});

describe("preview build signal", () => {
  it("runs the build watchers of one root with the job id", () => {
    const heard: Array<{ root: string; jobId: string }> = [];
    const stopA = subscribePreviewBuild("/a", (jobId) => {
      heard.push({ root: "a", jobId });
    });
    const stopB = subscribePreviewBuild("/b", (jobId) => {
      heard.push({ root: "b", jobId });
    });

    notifyPreviewBuild("/a", "job-1");
    notifyPreviewBuild("/b", "job-2");
    expect(heard).toEqual([
      { root: "a", jobId: "job-1" },
      { root: "b", jobId: "job-2" },
    ]);

    stopA();
    stopB();
    notifyPreviewBuild("/a", "job-3");
    expect(heard).toHaveLength(2);
  });
});
