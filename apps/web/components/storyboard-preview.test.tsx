// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PreviewPlan } from "@verbal/compose";
import { StoryboardPreview } from "./StoryboardPreview";

afterEach(cleanup);

const PLAN: PreviewPlan = {
  tier: "fast",
  version: 3,
  storyboardHash: "abc",
  scenes: [
    {
      sceneId: "s1",
      visual: "slide",
      startSeconds: 0,
      endSeconds: 1,
      source: "placeholder",
    },
    {
      sceneId: "s2",
      visual: "talk",
      startSeconds: 1,
      endSeconds: 2,
      source: "talk",
    },
  ],
};

describe("StoryboardPreview", () => {
  it("shows the preview version and one row per scene", () => {
    render(<StoryboardPreview plan={PLAN} tier="fast" onTierChange={() => undefined} />);

    expect(screen.getByText("v3")).toBeTruthy();
    expect(screen.getAllByRole("listitem")).toHaveLength(2);
    expect(screen.getByText("Placeholder")).toBeTruthy();
    expect(screen.getByText("Speaker")).toBeTruthy();
  });

  it("shows how long a talk scene plays and keeps the source span as a title", () => {
    const plan: PreviewPlan = {
      ...PLAN,
      scenes: [
        {
          sceneId: "t1",
          visual: "talk",
          startSeconds: 0,
          endSeconds: 58,
          playSeconds: 53.4,
          source: "talk",
        },
      ],
    };
    render(<StoryboardPreview plan={plan} tier="fast" onTierChange={() => undefined} />);

    const time = screen.getByText("Plays 53.40s");
    expect(time.getAttribute("title")).toBe("Source 0.00–58.00s");
    expect(screen.queryByText("0.00–58.00s")).toBeNull();
  });

  it("falls back to the source span when a scene has no play length", () => {
    render(<StoryboardPreview plan={PLAN} tier="fast" onTierChange={() => undefined} />);

    expect(screen.getByText("0.00–1.00s")).toBeTruthy();
  });

  it("marks the active tier", () => {
    render(<StoryboardPreview plan={PLAN} tier="fast" onTierChange={() => undefined} />);

    expect(screen.getByRole("button", { name: "Fast" }).getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByRole("button", { name: "Full" }).getAttribute("aria-pressed")).toBe("false");
  });

  it("reports a tier change", () => {
    const onTierChange = vi.fn();
    render(<StoryboardPreview plan={PLAN} tier="fast" onTierChange={onTierChange} />);

    fireEvent.click(screen.getByRole("button", { name: "Full" }));

    expect(onTierChange).toHaveBeenCalledWith("full");
  });

  it("exposes scene sources as data attributes", () => {
    render(<StoryboardPreview plan={PLAN} tier="fast" onTierChange={() => undefined} />);

    const rows = screen.getAllByRole("listitem");
    expect(rows[0]?.getAttribute("data-source")).toBe("placeholder");
    expect(rows[1]?.getAttribute("data-source")).toBe("talk");
  });
});

describe("StoryboardPreview synthetic voice", () => {
  const SYNTHETIC_PLAN: PreviewPlan = {
    tier: "fast",
    version: 3,
    storyboardHash: "abc",
    scenes: [
      {
        sceneId: "s1",
        visual: "slide",
        startSeconds: 0,
        endSeconds: 1,
        source: "placeholder",
        placeholderText: "Camera: Hello.",
      },
      {
        sceneId: "s2",
        visual: "slide",
        startSeconds: 1,
        endSeconds: 2,
        source: "render",
        previewLayout: "full-frame",
      },
    ],
    output: {
      steps: [
        {
          kind: "preview-card",
          id: "preview",
          label: "PREVIEW — synthetic voice",
          startSeconds: 0,
          endSeconds: 2,
          startFrame: 0,
          endFrame: 60,
        },
        {
          kind: "scene",
          id: "s1",
          startSeconds: 2,
          endSeconds: 3,
          startFrame: 60,
          endFrame: 90,
        },
      ],
      totalFrames: 90,
      fps: 30,
    },
  };

  function renderSynthetic(
    overrides: Partial<Parameters<typeof StoryboardPreview>[0]> = {},
  ) {
    return render(
      <StoryboardPreview
        plan={SYNTHETIC_PLAN}
        tier="fast"
        onTierChange={() => undefined}
        synthetic
        {...overrides}
      />,
    );
  }

  it("labels a synthetic preview and keeps the label off a recording", () => {
    renderSynthetic();
    expect(screen.getByText("Preview (synthetic voice)")).toBeTruthy();

    cleanup();
    render(<StoryboardPreview plan={PLAN} tier="fast" onTierChange={() => undefined} />);
    expect(screen.queryByText("Preview (synthetic voice)")).toBeNull();
  });

  it("renders the preview card step first with its label and length", () => {
    renderSynthetic();

    const card = screen.getByText("PREVIEW — synthetic voice");
    expect(card.closest("li")?.textContent).toContain("2.00s");
  });

  it("shows the camera placeholder text for talk and disabled scenes", () => {
    renderSynthetic();

    expect(screen.getByText("Camera: Hello.")).toBeTruthy();
  });

  it("marks a full-frame scene without a camera picture", () => {
    renderSynthetic();

    const layout = screen.getByText("Full frame");
    expect(layout.closest("li")?.textContent).toContain("s2");
  });

  it("tells the creator to anchor a recording-words scene to the script", () => {
    renderSynthetic({ unresolved: { s1: "recording-words" } });

    expect(
      screen.getByText("This scene uses recording words. Anchor it to the script to preview it."),
    ).toBeTruthy();
  });

  it("names any other unresolved reason without the recording-words sentence", () => {
    renderSynthetic({ unresolved: { s2: "stale-script" } });

    expect(screen.getByText(/stale-script/)).toBeTruthy();
    expect(
      screen.queryByText("This scene uses recording words. Anchor it to the script to preview it."),
    ).toBeNull();
  });

  it("plays the rendered animatic when its url is ready", () => {
    renderSynthetic({
      onPlayAnimatic: () => undefined,
      animaticUrl: "/api/media/animatic?root=%2Fp&id=abc",
    });

    const video = document.querySelector("video");
    expect(video).not.toBeNull();
    expect(video?.getAttribute("src")).toBe("/api/media/animatic?root=%2Fp&id=abc");
    expect(video?.hasAttribute("controls")).toBe(true);
    expect(screen.queryByRole("button", { name: "Play animatic" })).toBeNull();
  });

  it("offers Play animatic when no render is ready yet", () => {
    const onPlayAnimatic = vi.fn();
    renderSynthetic({ onPlayAnimatic });

    const button = screen.getByRole("button", { name: "Play animatic" });
    expect(button).toBeTruthy();
    fireEvent.click(button);
    expect(onPlayAnimatic).toHaveBeenCalledTimes(1);
    expect(document.querySelector("video")).toBeNull();
  });

  it("disables Play animatic while the render runs", () => {
    renderSynthetic({ onPlayAnimatic: () => undefined, animaticBusy: true });

    const button = screen.getByRole("button", { name: "Rendering animatic…" }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
  });

  it("disables Play animatic and shows the stale note without mounting a player", () => {
    const onPlayAnimatic = vi.fn();
    renderSynthetic({
      onPlayAnimatic,
      animaticDisabled: true,
      animaticNote: "The brand settings changed. Reload the preview to use them.",
    });

    const button = screen.getByRole("button", { name: "Play animatic" }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    expect(
      screen.getByText("The brand settings changed. Reload the preview to use them."),
    ).toBeTruthy();
    fireEvent.click(button);
    expect(onPlayAnimatic).not.toHaveBeenCalled();
    expect(document.querySelector("video")).toBeNull();
  });

  it("shows no player or button without an animatic action", () => {
    renderSynthetic();

    expect(screen.queryByRole("button", { name: "Play animatic" })).toBeNull();
    expect(document.querySelector("video")).toBeNull();
  });
});
