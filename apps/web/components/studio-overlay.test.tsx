// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  StudioOverlay,
  type StudioCapture,
  type StudioOverlayProps,
  type StudioTakeView,
} from "./StudioOverlay";
import type { DraftTakeStatus } from "../hooks/use-draft";

afterEach(cleanup);

function capture(overrides: Partial<StudioCapture> = {}): StudioCapture {
  return {
    state: "idle",
    countdown: null,
    elapsedSeconds: 0,
    markers: [],
    markerAnnouncement: "",
    draftAnnouncement: { text: "", seq: 0 },
    onRetryDraft: vi.fn(),
    onOpenDraft: vi.fn(),
    onNextBeat: vi.fn(),
    onRetryBeat: vi.fn(),
    cameraAvailable: true,
    previewing: true,
    cameras: [{ deviceId: "cam-1", label: "Face Camera" }],
    microphones: [{ deviceId: "mic-1", label: "USB Mic" }],
    cameraId: null,
    microphoneId: null,
    takes: [],
    onStart: vi.fn(),
    onStop: vi.fn(),
    onStartPreview: vi.fn(),
    onCameraChange: vi.fn(),
    onMicrophoneChange: vi.fn(),
    ...overrides,
  };
}

function makeProps(overrides: Partial<StudioOverlayProps> = {}): StudioOverlayProps {
  return {
    projectName: "Alpha",
    script: "First line.\nSecond line.",
    words: 4,
    readTime: "0:02",
    offsetWords: 0,
    wpm: 150,
    fontSize: 40,
    mirror: false,
    playing: false,
    videoRef: { current: null },
    capture: capture(),
    review: null,
    reviewing: false,
    reviewLlm: {
      provider: null,
      estimate: null,
      proposals: [],
      running: false,
      onPreview: vi.fn(),
      onRun: vi.fn(),
      onToggle: vi.fn(),
      onApply: vi.fn(),
      onDismiss: vi.fn(),
    },
    takeUrl: "/api/media/file?root=/p",
    onReview: vi.fn(),
    onReread: vi.fn(),
    onStatusChange: vi.fn(),
    onSeek: vi.fn(),
    onClose: vi.fn(),
    onScriptChange: vi.fn(),
    onUseTranscript: vi.fn(),
    onTogglePlay: vi.fn(),
    onWpmChange: vi.fn(),
    onFontSizeChange: vi.fn(),
    onToggleMirror: vi.fn(),
    onReset: vi.fn(),
    language: "th",
    onLanguageSave: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  };
}

function setup(overrides: Partial<StudioOverlayProps> = {}) {
  const props = makeProps(overrides);
  render(<StudioOverlay {...props} />);
  return props;
}

describe("StudioOverlay", () => {
  it("is one full-screen dialog with the camera and prompter", () => {
    setup();

    expect(screen.getByRole("dialog", { name: "Studio" })).toBeTruthy();
    expect(screen.getByTestId("studio-video")).toBeTruthy();
    expect(screen.getByRole("region", { name: "Teleprompter" })).toBeTruthy();
    expect(screen.getByText("First line.")).toBeTruthy();
  });

  it("closes from the bar and Escape", () => {
    const props = setup();

    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(props.onClose).toHaveBeenCalledTimes(1);

    fireEvent.keyDown(window, { key: "Escape" });
    expect(props.onClose).toHaveBeenCalledTimes(2);
  });

  it("opens the script panel on demand", () => {
    const props = setup();

    expect(screen.queryByRole("textbox", { name: "Script" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Script" }));

    const editor = screen.getByRole("textbox", { name: "Script" });
    fireEvent.change(editor, { target: { value: "New script." } });
    expect(props.onScriptChange).toHaveBeenCalledWith("New script.");

    fireEvent.click(screen.getByRole("button", { name: "Use Transcript" }));
    expect(props.onUseTranscript).toHaveBeenCalledTimes(1);
  });

  it("opens the script panel for an empty script", () => {
    setup({ script: "" });

    expect(screen.getByRole("textbox", { name: "Script" })).toBeTruthy();
  });

  it("offers Start Camera when the preview is off", () => {
    const props = setup({ capture: capture({ previewing: false }) });

    expect(screen.getByText("Camera preview is off")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Start Camera" }));
    expect(props.capture.onStartPreview).toHaveBeenCalledTimes(1);
  });

  it("records and stops", () => {
    const idle = setup();
    expect(screen.queryByRole("button", { name: /Next beat/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /Retry beat/ })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Record" }));
    expect(idle.capture.onStart).toHaveBeenCalledTimes(1);

    cleanup();
    const recording = setup({ capture: capture({ state: "recording", elapsedSeconds: 5 }) });
    fireEvent.click(screen.getByRole("button", { name: "Stop" }));
    expect(recording.capture.onStop).toHaveBeenCalledTimes(1);
    expect(screen.getByText("0:05")).toBeTruthy();
  });

  it("offers Next and Retry only while recording and routes allowed keys", () => {
    const props = setup({ capture: capture({ state: "recording" }) });
    fireEvent.keyDown(window, { key: "N" });
    fireEvent.keyDown(window, { key: "r" });
    fireEvent.keyDown(window, { key: "n", repeat: true });
    fireEvent.keyDown(window, { key: "r", ctrlKey: true });
    expect(props.capture.onNextBeat).toHaveBeenCalledTimes(1);
    expect(props.capture.onRetryBeat).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("button", { name: /Next beat/ })).toBeTruthy();
    expect(screen.getByRole("button", { name: /Retry beat/ })).toBeTruthy();
    expect(screen.getByText("", { selector: '[aria-live="polite"]' })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Script" }));
    fireEvent.keyDown(screen.getByRole("textbox", { name: "Script" }), { key: "n" });
    expect(props.capture.onNextBeat).toHaveBeenCalledTimes(1);
  });

  it("accepts physical N and R keys on a Thai keyboard", () => {
    const props = setup({ capture: capture({ state: "recording" }) });
    fireEvent.keyDown(window, { key: "ื", code: "KeyN" });
    fireEvent.keyDown(window, { key: "พ", code: "KeyR" });
    expect(props.capture.onNextBeat).toHaveBeenCalledTimes(1);
    expect(props.capture.onRetryBeat).toHaveBeenCalledTimes(1);
  });

  it("keeps focus on the teleprompter after a key and Space does not stop", () => {
    const props = setup({ capture: capture({ state: "recording" }) });
    const prompter = screen.getByRole("region", { name: "Teleprompter" });
    prompter.focus();
    fireEvent.keyDown(prompter, { key: "n", code: "KeyN" });
    expect(document.activeElement).toBe(prompter);
    fireEvent.keyDown(prompter, { key: " " });
    expect(props.onTogglePlay).toHaveBeenCalledTimes(1);
    expect(props.capture.onStop).not.toHaveBeenCalled();
  });

  it("returns focus to Stop when a marker button is clicked", () => {
    setup({ capture: capture({ state: "recording" }) });
    fireEvent.click(screen.getByRole("button", { name: /Next beat/ }));
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Stop" }));
  });

  it("keeps one keydown listener across capture rerenders", () => {
    const addListener = vi.spyOn(window, "addEventListener");
    const props = makeProps({ capture: capture({ state: "recording" }) });
    const view = render(<StudioOverlay {...props} />);
    for (let index = 1; index <= 10; index += 1) {
      view.rerender(
        <StudioOverlay
          {...props}
          capture={{ ...props.capture, elapsedSeconds: index / 10 }}
        />,
      );
    }
    expect(addListener.mock.calls.filter(([type]) => type === "keydown")).toHaveLength(1);
  });

  it("exposes the marker shortcuts as accessible names and key hints", () => {
    setup({ capture: capture({ state: "recording" }) });
    const next = screen.getByRole("button", { name: "Next beat" });
    const retry = screen.getByRole("button", { name: "Retry beat" });
    expect(next.getAttribute("aria-keyshortcuts")).toBe("N");
    expect(retry.getAttribute("aria-keyshortcuts")).toBe("R");
    expect(next.querySelector("kbd")?.getAttribute("aria-hidden")).toBe("true");
    expect(retry.querySelector("kbd")?.getAttribute("aria-hidden")).toBe("true");
  });

  it("wraps and sizes the Studio transport for narrow and touch screens", () => {
    const css = readFileSync(join(__dirname, "..", "styles", "globals.css"), "utf8");
    const transport = css.match(/\.studio-overlay__transport\s*\{[^}]*\}/)?.[0] ?? "";
    expect(transport).toContain("flex-wrap: wrap");
    expect(transport).toContain("justify-content: center");
    expect(transport).toContain("max-width: calc(100% - 2 * var(--space-4))");
    const mobile = css.slice(css.indexOf("@media (max-width: 480px)"));
    expect(
      mobile.match(/\.studio-overlay__transport\s+kbd,\s*\.studio-overlay__recording-label\s*\{[^}]*\}/)?.[0],
    ).toContain("display: none");
    const coarse = css.slice(css.indexOf("@media (pointer: coarse)"));
    expect(coarse.match(/\.studio-overlay__transport\s+\.button\s*\{[^}]*\}/)?.[0]).toContain("min-height: 44px");
  });

  it("shows the countdown and disables Record while busy", () => {
    setup({ capture: capture({ state: "countdown", countdown: 2 }) });

    expect(screen.getByText("2").getAttribute("aria-live")).toBe("assertive");
    const button = screen.getByRole("button", { name: "Record" }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
  });

  it("shows language selection and disables it while recording", () => {
    setup({ capture: capture({ state: "recording" }) });
    fireEvent.click(screen.getByRole("button", { name: "Script" }));
    const thai = screen.getByRole("radio", { name: "Thai" }) as HTMLButtonElement;
    expect(thai.getAttribute("aria-disabled")).toBe("true");
    expect(screen.getByText("Spoken language cannot change while recording or uploading.")).toBeTruthy();
  });

  it("changes devices and lists takes", () => {
    const props = setup({
      capture: capture({
        takes: [
          {
            id: "take-1",
            fileName: "take-1.mp4",
            createdAt: "2026-11-23T10:00:00.000Z",
            durationSeconds: 65,
          },
        ],
      }),
    });

    fireEvent.click(screen.getByRole("button", { name: "Script" }));
    fireEvent.change(screen.getByLabelText("Camera"), { target: { value: "cam-1" } });
    expect(props.capture.onCameraChange).toHaveBeenCalledWith("cam-1");

    expect(screen.getByText("take-1.mp4")).toBeTruthy();
    expect(screen.getByText("1:05")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Review" }));
    expect(props.onReview).toHaveBeenCalledWith("take-1");
  });

  const take = {
    id: "take-1",
    fileName: "take-1.mp4",
    createdAt: "2026-11-23T10:00:00.000Z",
    durationSeconds: 65,
  };

  function draftTake(draft: DraftTakeStatus): StudioTakeView {
    return { ...take, draft };
  }

  function baseDraft(overrides: Partial<DraftTakeStatus> = {}): DraftTakeStatus {
    return {
      state: "drafting" as const,
      sourceId: null,
      message: null,
      step: null,
      lastRevision: null,
      retryable: false,
      detection: false,
      manual: false,
      ready: false,
      pending: false,
      origin: "live",
      ...overrides,
    };
  }

  it("offers Open in Edit for a ready draft with a status badge", () => {
    const props = setup({
      capture: capture({
        takes: [draftTake(baseDraft({ state: "drafted", sourceId: "src_draft", ready: true }))],
        draftAnnouncement: { text: "Draft ready.", seq: 1 },
      }),
    });

    fireEvent.click(screen.getByRole("button", { name: "Script" }));
    expect(screen.getByText("DRAFT READY")).toBeTruthy();
    expect(
      screen.getAllByRole("status").map((element) => element.textContent?.replace(/\u200b/g, "")),
    ).toContain("Draft ready.");
    fireEvent.click(screen.getByRole("button", { name: "Open in Edit, take-1.mp4" }));
    expect(props.capture.onOpenDraft).toHaveBeenCalledWith("take-1");
  });

  it("shows the sentence without a raw step word, and both actions for a registered source", () => {
    const props = setup({
      capture: capture({
        takes: [draftTake(baseDraft({
          state: "failed",
          sourceId: "src_1",
          message: "Source registration failed, so retry the take.",
          step: "registered",
          retryable: true,
          manual: true,
        }))],
        draftAnnouncement: { text: "Draft failed. Source registration failed, so retry the take.", seq: 1 },
      }),
    });

    fireEvent.click(screen.getByRole("button", { name: "Script" }));
    expect(screen.queryByText(/at registered/)).toBeNull();
    expect(screen.getAllByText(/Source registration failed/).length).toBeGreaterThan(0);
    expect(screen.getByText("FAILED")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Retry draft, take-1.mp4" }));
    expect(props.capture.onRetryDraft).toHaveBeenCalledWith("take-1");
    fireEvent.click(screen.getByRole("button", { name: "Edit take manually, take-1.mp4" }));
    expect(props.capture.onOpenDraft).toHaveBeenCalledWith("take-1");
  });

  it("offers Retry for a detection failure once a language is set", () => {
    const props = setup({
      language: "th",
      capture: capture({
        takes: [draftTake(baseDraft({
          state: "failed",
          step: "transcribed",
          message: "Speech detection did not return Thai or English.",
          detection: true,
          manual: true,
        }))],
      }),
    });

    fireEvent.click(screen.getByRole("button", { name: "Script" }));
    fireEvent.click(screen.getByRole("button", { name: "Retry draft, take-1.mp4" }));
    expect(props.capture.onRetryDraft).toHaveBeenCalledWith("take-1");
    expect(screen.getByText("Set the project language, then retry the take.")).toBeTruthy();
    expect(
      within(screen.getByRole("list", { name: "Takes" })).getByRole("radiogroup", {
        name: "Spoken language",
      }),
    ).toBeTruthy();
  });

  it("shows Drafting and an aria-disabled row while a retry runs", () => {
    const props = setup({
      capture: capture({
        takes: [draftTake(baseDraft({
          state: "failed",
          step: "registered",
          message: "Source registration failed, so retry the take.",
          retryable: true,
          pending: true,
        }))],
      }),
    });

    fireEvent.click(screen.getByRole("button", { name: "Script" }));
    expect(screen.getByText("DRAFTING…")).toBeTruthy();
    const retry = screen.getByRole("button", { name: "Retry draft, take-1.mp4" });
    expect(retry.getAttribute("aria-disabled")).toBe("true");
    fireEvent.click(retry);
    expect(props.capture.onRetryDraft).not.toHaveBeenCalled();
  });

  it("opens the Takes and script panels when a panel request arrives", async () => {
    setup({
      panelRequest: 1,
      capture: capture({ takes: [draftTake(baseDraft({ state: "failed", message: "Failed." }))] }),
    });

    await waitFor(() => expect(screen.getByRole("textbox", { name: "Script" })).toBeTruthy());
    expect(screen.getByText(/Draft failed\. Failed\./)).toBeTruthy();
  });

  it("shows the job progress message while saving", () => {
    setup({ capture: capture({ state: "uploading" }), jobMessage: "Transcribing…" });

    expect(screen.getByText("Transcribing…")).toBeTruthy();
    expect(screen.queryByText("Saving take…")).toBeNull();
  });

  it("closes the Script panel after a failed draft opens it", async () => {
    const { rerender } = render(
      <StudioOverlay {...makeProps({
        panelRequest: 1,
        capture: capture({ takes: [draftTake(baseDraft({
          state: "failed", message: "Draft failed.", manual: true,
        }))] }),
      })} />,
    );
    const scriptButton = screen.getByRole("button", { name: "Script" });
    await waitFor(() => expect(scriptButton.getAttribute("aria-expanded")).toBe("true"));

    fireEvent.click(screen.getByRole("button", { name: "Close Script" }));

    expect(screen.queryByRole("textbox", { name: "Script" })).toBeNull();
    expect(scriptButton.getAttribute("aria-expanded")).toBe("false");

    rerender(<StudioOverlay {...makeProps({ panelRequest: 2 })} />);
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Script" }).getAttribute("aria-expanded")).toBe("true"),
    );
  });

  it("keeps one live region while draft and marker text change", async () => {
    const props = makeProps({
      capture: capture({ draftAnnouncement: { text: "Draft ready.", seq: 1 } }),
    });
    const { rerender } = render(<StudioOverlay {...props} />);
    const region = screen.getAllByRole("status").find((element) =>
      element.getAttribute("aria-live") === "polite",
    );
    expect(region?.textContent).toContain("Draft ready.");

    rerender(<StudioOverlay {...makeProps({
      capture: capture({
        state: "recording",
        markerAnnouncement: "Beat 2, attempt 1.",
        draftAnnouncement: { text: "Draft ready.", seq: 2 },
      }),
    })} />);
    const afterDraft = screen.getAllByRole("status").find((element) =>
      element.getAttribute("aria-live") === "polite",
    );
    expect(afterDraft).toBe(region);
    expect(afterDraft?.textContent).toContain("Beat 2, attempt 1.");

    rerender(<StudioOverlay {...makeProps({
      capture: capture({ draftAnnouncement: { text: "Draft ready.", seq: 2 } }),
    })} />);
    const afterMarker = screen.getAllByRole("status").find((element) =>
      element.getAttribute("aria-live") === "polite",
    );
    expect(afterMarker).toBe(region);
    expect(afterMarker?.textContent).toContain("Draft ready.");
  });

  it("shows a drafted result's message in the row", () => {
    setup({
      capture: capture({
        takes: [draftTake(baseDraft({
          state: "drafted",
          sourceId: "src_draft",
          message: "The take needs no cuts.",
        }))],
      }),
    });

    fireEvent.click(screen.getByRole("button", { name: "Script" }));
    expect(screen.getByText("The take needs no cuts.")).toBeTruthy();
  });

  it("hides Edit take manually when the failed take has no source", () => {
    setup({
      capture: capture({
        takes: [draftTake(baseDraft({
          state: "failed",
          message: "The take's script is not valid, so edit the take manually.",
          manual: true,
        }))],
      }),
    });

    fireEvent.click(screen.getByRole("button", { name: "Script" }));
    expect(screen.queryByRole("button", { name: /Edit take manually/ })).toBeNull();
  });

  it("shows the message for a reused source without an action", () => {
    setup({
      capture: capture({
        takes: [draftTake(baseDraft({
          state: "skipped",
          sourceId: "src_old",
          message: "The source is already used by another take, so no draft was made.",
        }))],
      }),
    });

    fireEvent.click(screen.getByRole("button", { name: "Script" }));
    expect(screen.getByText(/already used by another take/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Open in Edit/ })).toBeNull();
  });
});
