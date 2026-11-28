// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StatusBar } from "./StatusBar";

afterEach(() => {
  cleanup();
  document.body.innerHTML = "";
});

describe("StatusBar dismiss", () => {
  it("moves focus to the transcript after Dismiss", () => {
    const transcript = document.createElement("section");
    transcript.setAttribute("role", "listbox");
    transcript.setAttribute("aria-label", "Transcript");
    transcript.tabIndex = 0;
    document.body.appendChild(transcript);

    const onDismissError = vi.fn();
    render(
      <StatusBar
        jobText="Ready"
        mediaLabel="Media loaded"
        message={null}
        error={{ message: 'Could not cut "bravo".', detail: "" }}
        onDismissError={onDismissError}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Dismiss message" }));

    expect(onDismissError).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(transcript);
  });

  it("shows no Dismiss button without a handler", () => {
    render(
      <StatusBar
        jobText="Ready"
        mediaLabel="Media loaded"
        message={null}
        error={{ message: "Export failed.", detail: "" }}
      />,
    );

    expect(screen.queryByRole("button", { name: "Dismiss message" })).toBeNull();
  });
});
