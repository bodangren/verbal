// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PlayEditControl } from "./PlayEditControl";

afterEach(cleanup);

function idle(overrides: Record<string, unknown> = {}) {
  return {
    status: { stage: "idle" as const },
    playingEdit: false,
    canPlay: true,
    onStart: vi.fn(),
    onBackToSource: vi.fn(),
    ...overrides,
  };
}

describe("PlayEditControl", () => {
  it("offers Play edit and starts the render on click", () => {
    const onStart = vi.fn();
    render(<PlayEditControl {...idle({ onStart })} />);

    fireEvent.click(screen.getByRole("button", { name: "Play edit" }));
    expect(onStart).toHaveBeenCalledTimes(1);
  });

  it("disables Play edit without a sequence revision", () => {
    render(<PlayEditControl {...idle({ canPlay: false })} />);

    expect((screen.getByRole("button", { name: "Play edit" }) as HTMLButtonElement).disabled).toBe(
      true,
    );
  });

  it("shows the render progress", () => {
    render(
      <PlayEditControl
        {...idle({
          status: { stage: "rendering", playbackId: "a", jobId: "job-1", progress: 0.42, revision: 3 },
        })}
      />,
    );

    expect(screen.getByText(/Rendering the edit/)).toBeTruthy();
    expect(screen.getByText(/42%/)).toBeTruthy();
  });

  it("shows Playing the edit with a way back to the source", () => {
    const onBackToSource = vi.fn();
    render(
      <PlayEditControl
        {...idle({
          status: { stage: "ready", playbackId: "a", url: "/edit.mp4", revision: 3 },
          playingEdit: true,
          onBackToSource,
        })}
      />,
    );

    expect(screen.getByText("Playing the edit")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Back to source" }));
    expect(onBackToSource).toHaveBeenCalledTimes(1);
  });

  it("marks a stale edit and offers a fresh render", () => {
    const onStart = vi.fn();
    render(
      <PlayEditControl
        {...idle({
          status: { stage: "stale", playbackId: "a", url: "/edit.mp4", revision: 3 },
          onStart,
        })}
      />,
    );

    expect(screen.getByText("The edit changed.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Play edit" }));
    expect(onStart).toHaveBeenCalledTimes(1);
  });

  it("shows the missing-asset sentence", () => {
    render(
      <PlayEditControl
        {...idle({
          status: {
            stage: "error",
            message: "The generated clip in op-1:2 is missing. Undo the punch-in.",
            detail: null,
            itemId: "op-1:2",
          },
        })}
      />,
    );

    expect(
      screen.getByText("The generated clip in op-1:2 is missing. Undo the punch-in."),
    ).toBeTruthy();
  });

  it("shows the render sentence with the raw error as the detail", () => {
    render(
      <PlayEditControl
        {...idle({
          status: {
            stage: "error",
            message: "The edit could not be rendered. Try again.",
            detail: "playback-off-plan: the render is 1 s, the plan is 10 s.",
            itemId: null,
          },
        })}
      />,
    );

    expect(screen.getByText("The edit could not be rendered. Try again.")).toBeTruthy();
    expect(
      screen.getByText("playback-off-plan: the render is 1 s, the plan is 10 s."),
    ).toBeTruthy();
  });
});
