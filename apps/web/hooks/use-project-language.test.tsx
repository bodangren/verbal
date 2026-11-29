// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { setProjectLanguage } from "../lib/api-client";
import { useProjectLanguage } from "./use-project-language";

vi.mock("../lib/api-client", () => ({ setProjectLanguage: vi.fn() }));
const saveMock = vi.mocked(setProjectLanguage);

beforeEach(() => vi.resetAllMocks());

describe("useProjectLanguage", () => {
  it("ignores stale saves and applies only the latest response", async () => {
    const replies: ((value: { language: "en" | "th" }) => void)[] = [];
    saveMock.mockImplementation(() => new Promise((resolve) => replies.push(resolve)));
    const { result } = renderHook(() => useProjectLanguage());
    act(() => {
      result.current.selectRoot("/p");
      void result.current.save("en");
      void result.current.save("th");
    });
    await act(async () => replies[0]!({ language: "en" }));
    expect(result.current.language).toBeUndefined();
    await act(async () => replies[1]!({ language: "th" }));
    expect(result.current.language).toBe("th");
  });

  it("ignores save results after the project changes", async () => {
    let resolve!: (value: { language: "en" }) => void;
    saveMock.mockImplementation(() => new Promise((done) => { resolve = done; }));
    const { result } = renderHook(() => useProjectLanguage());
    let pending!: Promise<boolean>;
    act(() => {
      result.current.selectRoot("/old");
      pending = result.current.save("en");
      result.current.selectRoot("/new");
    });
    await act(async () => resolve({ language: "en" }));
    expect(await pending).toBe(false);
    expect(result.current.language).toBeUndefined();
  });

  it("keeps only the latest project load", () => {
    const { result } = renderHook(() => useProjectLanguage());
    act(() => {
      result.current.selectRoot("/first");
      result.current.selectRoot("/second");
      result.current.load("/second", "en");
      // The slower request for the first project lands last; it must not win.
      result.current.load("/first", "th");
      result.current.failLoad("/first");
    });
    expect(result.current.language).toBe("en");
    expect(result.current.error).toBeNull();
  });

  it("stores an error instead of a false unset value when loading fails", () => {
    const { result } = renderHook(() => useProjectLanguage());
    act(() => {
      result.current.selectRoot("/p");
      result.current.failLoad("/p");
    });
    expect(result.current.language).toBeUndefined();
    expect(result.current.error).toBe("Could not load the spoken language. Try again.");
  });
});
