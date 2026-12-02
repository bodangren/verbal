import { describe, expect, it } from "vitest";
import {
  notifyPreviewReady,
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
