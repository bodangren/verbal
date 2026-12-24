// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ProjectDocument, TranscriptDocument } from "@verbal/core/browser";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { JobProvider } from "../hooks/use-job";
import { notifyPreviewReady } from "../lib/preview-ready";
import { DeliverWorkspace, previewReadErrorCopy } from "./DeliverWorkspace";
import type { PreviewPlan } from "@verbal/compose";

const api = vi.hoisted(() => ({
  getStoryboard: vi.fn(),
  previewStoryboard: vi.fn(),
  exportStoryboard: vi.fn(),
  getPreviewPointer: vi.fn(),
  getJob: vi.fn(),
  requestAnimatic: vi.fn(),
  animaticUrl: vi.fn(),
}));

vi.mock("../lib/api-client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/api-client")>();
  return { ...actual, ...api };
});

afterEach(cleanup);

const SCENE = {
  id: "t1",
  anchor: { kind: "words", sourceId: "", transcriptVersion: 0, startWordId: "w0", endWordId: "w2" },
  visual: "talk",
  layer: "full-frame",
};

const RECORDING_PLAN: PreviewPlan = {
  tier: "fast",
  version: 1,
  storyboardHash: "abc",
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

const SYNTHETIC_PLAN: PreviewPlan = {
  tier: "fast",
  version: 2,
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

const POINTER = {
  sourceId: "src_aaa",
  sequenceId: "seq_aaa",
  revision: 1,
  transcriptVersion: 2,
  scriptRevision: "rev-1",
  previewIdentity: "a".repeat(64),
  createdAt: "2026-11-30T00:00:00.000Z",
};

const VERSION = "v".repeat(64);

function wrapper({ children }: { children: ReactNode }) {
  return <JobProvider>{children}</JobProvider>;
}

/** The export panel in the inspector, which owns the export label. */
function exportPanel(): HTMLElement {
  return screen.getByRole("region", { name: "Export" });
}

function renderDeliver(
  overrides: {
    transcript?: TranscriptDocument | null;
    sequenceId?: string | null;
    revision?: number | null;
    root?: string;
  } = {},
) {
  return render(deliverElement(overrides), { wrapper });
}

function deliverElement(
  overrides: {
    transcript?: TranscriptDocument | null;
    sequenceId?: string | null;
    revision?: number | null;
    active?: boolean;
    root?: string;
  } = {},
) {
  const { transcript = { words: [], removedWordIds: [] } as unknown as TranscriptDocument } =
    overrides;
  return (
    <DeliverWorkspace
      active={overrides.active ?? true}
      root={overrides.root ?? "/p"}
      project={{ id: "p1", name: "Demo" } as ProjectDocument}
      transcript={transcript}
      sequenceId={overrides.sequenceId === undefined ? "seq-1" : overrides.sequenceId}
      revision={overrides.revision === undefined ? 3 : overrides.revision}
      sourceWarning={null}
      paneError={null}
      onDismissPaneError={vi.fn()}
      guard={async (run: () => Promise<void>) => {
        await run();
      }}
      setMessage={vi.fn()}
      setError={vi.fn()}
      onGoToIngest={vi.fn()}
      onTranscribe={vi.fn()}
    />
  );
}

function exportJobRecord() {
  return {
    id: "job-1",
    kind: "export",
    status: "queued",
    createdAt: "2026-11-30T00:00:00.000Z",
    updatedAt: "2026-11-30T00:00:00.000Z",
    progress: 0,
    message: null,
    result: null,
    error: null,
  };
}

function doneExportJob() {
  return { ...exportJobRecord(), status: "done", progress: 1 };
}

/**
 * A reply that arrives on a later task than the click, as a server reply does.
 * A reply inside the task of the click can precede the player reset of the new plan.
 */
function replyLater<T>(value: T): () => Promise<T> {
  return () => new Promise<T>((resolve) => setTimeout(() => resolve(value), 0));
}

beforeEach(() => {
  for (const fn of Object.values(api)) fn.mockReset();
  api.getStoryboard.mockResolvedValue({
    document: { schemaVersion: 1, scenes: [SCENE] },
    version: VERSION,
  });
  api.previewStoryboard.mockImplementation(
    async (
      _body: unknown,
      context?: { kind?: string },
    ) => (context?.kind === "preview" ? SYNTHETIC_PLAN : RECORDING_PLAN),
  );
  api.getPreviewPointer.mockResolvedValue(POINTER);
  api.exportStoryboard.mockResolvedValue(exportJobRecord());
  api.getJob.mockResolvedValue(doneExportJob());
  api.animaticUrl.mockImplementation(
    (root: string, id: string) =>
      `/api/media/animatic?root=${encodeURIComponent(root)}&id=${encodeURIComponent(id)}`,
  );
});

describe("Deliver preview source", () => {
  it("shows no preview choice when no pointer was published", async () => {
    api.getPreviewPointer.mockRejectedValue(new Error("no preview has been published at /p"));
    renderDeliver();

    await waitFor(() => expect(screen.getByText("Plays 53.40s")).toBeTruthy());
    expect(screen.queryByRole("group", { name: "Preview source" })).toBeNull();
    expect(screen.queryByText("Preview (synthetic voice)")).toBeNull();
  });

  it("offers the recording and the synthetic preview when a pointer exists", async () => {
    renderDeliver();

    const group = await screen.findByRole("group", { name: "Preview source" });
    expect(group).toBeTruthy();
    expect(screen.getByRole("button", { name: "Recording" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Preview (synthetic voice)" })).toBeTruthy();
  });

  it("choosing the preview sends the full context and renders the label and the card", async () => {
    renderDeliver();
    await screen.findByRole("group", { name: "Preview source" });

    fireEvent.click(screen.getByRole("button", { name: "Preview (synthetic voice)" }));

    await waitFor(() =>
      expect(api.previewStoryboard).toHaveBeenCalledWith(
        expect.objectContaining({ root: "/p" }),
        {
          kind: "preview",
          sourceId: POINTER.sourceId,
          sequenceId: POINTER.sequenceId,
          revision: POINTER.revision,
          transcriptVersion: POINTER.transcriptVersion,
          scriptRevision: POINTER.scriptRevision,
          storyboardVersion: VERSION,
        },
      ),
    );
    expect(screen.getAllByText("Preview (synthetic voice)").length).toBeGreaterThanOrEqual(2);
    expect(screen.getByText("PREVIEW — synthetic voice")).toBeTruthy();
    expect(screen.getByText("Camera: Hello.")).toBeTruthy();
  });

  it("maps a stale preview to a new-preview step", async () => {
    api.previewStoryboard.mockImplementation(async (_body: unknown, context?: { kind?: string }) => {
      if (context?.kind === "preview") {
        throw new Error("the context does not name the published preview");
      }
      return RECORDING_PLAN;
    });
    renderDeliver();
    await screen.findByRole("group", { name: "Preview source" });

    fireEvent.click(screen.getByRole("button", { name: "Preview (synthetic voice)" }));

    expect(await screen.findByText("The preview is out of date. Make a new preview.")).toBeTruthy();
  });

  it("maps a missing preview to a make-one step and drops the choice", async () => {
    api.previewStoryboard.mockImplementation(async (_body: unknown, context?: { kind?: string }) => {
      if (context?.kind === "preview") {
        throw new Error("no preview has been published at /p");
      }
      return RECORDING_PLAN;
    });
    renderDeliver();
    await screen.findByRole("group", { name: "Preview source" });

    fireEvent.click(screen.getByRole("button", { name: "Preview (synthetic voice)" }));

    expect(
      await screen.findByText("There is no preview yet. Make one with your voice first."),
    ).toBeTruthy();
    await waitFor(() =>
      expect(screen.queryByRole("group", { name: "Preview source" })).toBeNull(),
    );
  });

  it("shows the anchor sentence when a scene still uses recording words", async () => {
    const { PreviewUnresolvedError } = await import("../lib/api-client");
    api.previewStoryboard.mockImplementation(async (_body: unknown, context?: { kind?: string }) => {
      if (context?.kind === "preview") {
        throw new PreviewUnresolvedError(["s1"], { s1: "recording-words" });
      }
      return RECORDING_PLAN;
    });
    renderDeliver();
    await screen.findByRole("group", { name: "Preview source" });

    fireEvent.click(screen.getByRole("button", { name: "Preview (synthetic voice)" }));

    expect(
      await screen.findByText(
        "This scene uses recording words. Anchor it to the script to preview it.",
      ),
    ).toBeTruthy();
  });

  it("exports from the preview with its context and label", async () => {
    renderDeliver();
    await screen.findByRole("group", { name: "Preview source" });
    fireEvent.click(screen.getByRole("button", { name: "Preview (synthetic voice)" }));
    await screen.findByText("Camera: Hello.");

    fireEvent.change(screen.getByLabelText("Title"), { target: { value: "Demo" } });
    fireEvent.click(screen.getByRole("button", { name: "Export Video" }));

    await waitFor(() => expect(api.exportStoryboard).toHaveBeenCalledTimes(1));
    const [body, context] = api.exportStoryboard.mock.calls[0] as [
      { sequenceId: string; revision: number },
      { kind: string } | undefined,
    ];
    expect(body.sequenceId).toBe(POINTER.sequenceId);
    expect(body.revision).toBe(POINTER.revision);
    expect(context).toMatchObject({
      kind: "preview",
      sourceId: POINTER.sourceId,
      sequenceId: POINTER.sequenceId,
      revision: POINTER.revision,
      transcriptVersion: POINTER.transcriptVersion,
      scriptRevision: POINTER.scriptRevision,
      storyboardVersion: VERSION,
    });
    expect(
      within(exportPanel()).getByText("Preview (synthetic voice)"),
    ).toBeTruthy();
  });

  it("exports from the recording with no context when the recording is chosen", async () => {
    renderDeliver();
    await waitFor(() => expect(screen.getByText("Plays 53.40s")).toBeTruthy());

    fireEvent.change(screen.getByLabelText("Title"), { target: { value: "Demo" } });
    fireEvent.click(screen.getByRole("button", { name: "Export Video" }));

    await waitFor(() => expect(api.exportStoryboard).toHaveBeenCalledTimes(1));
    const [body, context] = api.exportStoryboard.mock.calls[0] as [
      { sequenceId: string; revision: number },
      undefined,
    ];
    expect(body.sequenceId).toBe("seq-1");
    expect(body.revision).toBe(3);
    expect(context).toBeUndefined();
    expect(within(exportPanel()).queryByText("Preview (synthetic voice)")).toBeNull();
  });

  it("refetches the pointer when a preview build finishes", async () => {
    renderDeliver();
    await screen.findByRole("group", { name: "Preview source" });
    expect(api.getPreviewPointer).toHaveBeenCalledTimes(1);

    notifyPreviewReady("/p");

    await waitFor(() => expect(api.getPreviewPointer).toHaveBeenCalledTimes(2));
  });

  it("ignores a ready notice for another project", async () => {
    renderDeliver();
    await screen.findByRole("group", { name: "Preview source" });
    expect(api.getPreviewPointer).toHaveBeenCalledTimes(1);

    notifyPreviewReady("/other");

    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(api.getPreviewPointer).toHaveBeenCalledTimes(1);
  });

  it("shows the preview choice without a transcript when a pointer exists", async () => {
    // Record every DOM state: the choice must never appear next to the
    // recording's "No Transcript Yet" message, not even for one commit.
    let flashed = false;
    const observer = new MutationObserver(() => {
      const choice = document.querySelector('[aria-label="Preview source"]');
      if (choice !== null && document.body.textContent?.includes("No Transcript Yet")) {
        flashed = true;
      }
    });
    observer.observe(document.body, { childList: true, subtree: true, characterData: true });
    renderDeliver({ transcript: null, sequenceId: null, revision: null });

    const group = await screen.findByRole("group", { name: "Preview source" });
    observer.disconnect();
    expect(group).toBeTruthy();
    expect(flashed).toBe(false);
    expect(screen.queryByText("No Transcript Yet")).toBeNull();
    expect(
      screen.getByRole("button", { name: "Preview (synthetic voice)" }).getAttribute("aria-pressed"),
    ).toBe("true");
  });

  it("previews and exports from the pointer with no transcript and no Edit sequence", async () => {
    renderDeliver({ transcript: null, sequenceId: null, revision: null });
    await screen.findByRole("group", { name: "Preview source" });

    fireEvent.click(screen.getByRole("button", { name: "Preview (synthetic voice)" }));
    await waitFor(() =>
      expect(api.previewStoryboard).toHaveBeenCalledWith(
        expect.objectContaining({ root: "/p" }),
        expect.objectContaining({ kind: "preview", sequenceId: POINTER.sequenceId }),
      ),
    );
    expect(screen.getByText("Camera: Hello.")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Export Video" }));
    await waitFor(() => expect(api.exportStoryboard).toHaveBeenCalledTimes(1));
    const [body, context] = api.exportStoryboard.mock.calls[0] as [
      { sequenceId: string; revision: number },
      { kind: string } | undefined,
    ];
    expect(body.sequenceId).toBe(POINTER.sequenceId);
    expect(body.revision).toBe(POINTER.revision);
    expect(context).toMatchObject({ kind: "preview", sequenceId: POINTER.sequenceId });
  });

  it("sends the creator brand with the preview request", async () => {
    renderDeliver();
    await screen.findByRole("group", { name: "Preview source" });

    fireEvent.change(screen.getByLabelText("Title"), { target: { value: "My Title" } });
    fireEvent.change(screen.getByLabelText("Outro"), { target: { value: "See you" } });
    fireEvent.click(screen.getByRole("button", { name: "Preview (synthetic voice)" }));

    await waitFor(() => expect(api.previewStoryboard).toHaveBeenCalled());
    const requestBody = api.previewStoryboard.mock.calls.at(-1)?.[0] as {
      brand?: { title?: { text?: string }; outro?: { text?: string } };
      includeBrand?: boolean;
    };
    expect(requestBody.brand).toMatchObject({
      title: { text: "My Title" },
      outro: { text: "See you" },
    });
    expect(requestBody.includeBrand).toBe(true);
  });

  it("sends includeBrand false when the brand cards are off", async () => {
    renderDeliver();
    await screen.findByRole("group", { name: "Preview source" });

    fireEvent.click(screen.getByLabelText("Add Title And Outro Cards"));
    fireEvent.click(screen.getByRole("button", { name: "Preview (synthetic voice)" }));

    await waitFor(() => expect(api.previewStoryboard).toHaveBeenCalled());
    const requestBody = api.previewStoryboard.mock.calls.at(-1)?.[0] as {
      includeBrand?: boolean;
    };
    expect(requestBody.includeBrand).toBe(false);
  });

  it("plays the rendered animatic in the preview area", async () => {
    api.requestAnimatic.mockResolvedValue({
      jobId: "anim-1",
      animaticId: "a".repeat(64),
    });
    renderDeliver();
    await screen.findByRole("group", { name: "Preview source" });
    fireEvent.click(screen.getByRole("button", { name: "Preview (synthetic voice)" }));
    await screen.findByText("Camera: Hello.");

    fireEvent.click(screen.getByRole("button", { name: "Play animatic" }));

    await waitFor(() => expect(api.requestAnimatic).toHaveBeenCalledTimes(1));
    const request = api.requestAnimatic.mock.calls[0]?.[0] as {
      root: string;
      context: { kind: string };
      brand: { title: { text: string } };
      includeBrand: boolean;
      preset: string;
    };
    expect(request.root).toBe("/p");
    expect(request.context.kind).toBe("preview");
    expect(request.brand.title.text).toBe("Demo");
    expect(request.includeBrand).toBe(true);

    const video = await screen.findByLabelText("Animatic preview");
    expect(video.tagName).toBe("VIDEO");
    expect(video.getAttribute("src")).toContain("/api/media/animatic");
    expect(video.getAttribute("src")).toContain("a".repeat(64));
  });

  it("shows the cached animatic without starting a job", async () => {
    api.requestAnimatic.mockImplementation(replyLater({
      ready: true,
      animaticId: "b".repeat(64),
    }));
    renderDeliver();
    await screen.findByRole("group", { name: "Preview source" });
    fireEvent.click(screen.getByRole("button", { name: "Preview (synthetic voice)" }));
    await screen.findByText("Camera: Hello.");

    fireEvent.click(screen.getByRole("button", { name: "Play animatic" }));

    const video = await screen.findByLabelText("Animatic preview");
    expect(video.getAttribute("src")).toContain("b".repeat(64));
    expect(api.getJob).not.toHaveBeenCalledWith("anim-1");
  });

  it("does not request the previous project's animatic after a project switch", async () => {
    const oldAnimaticId = "c".repeat(64);
    api.requestAnimatic.mockImplementation(replyLater({ ready: true, animaticId: oldAnimaticId }));
    const view = renderDeliver();
    await screen.findByRole("group", { name: "Preview source" });
    fireEvent.click(screen.getByRole("button", { name: "Preview (synthetic voice)" }));
    await screen.findByText("Camera: Hello.");
    fireEvent.click(screen.getByRole("button", { name: "Play animatic" }));
    await screen.findByLabelText("Animatic preview");
    expect(api.animaticUrl).toHaveBeenCalledWith("/p", oldAnimaticId);

    view.rerender(deliverElement({ root: "/q" }));

    expect(api.animaticUrl).not.toHaveBeenCalledWith("/q", oldAnimaticId);
  });

  it("refetches the pointer when a tracked build finishes in Deliver", async () => {
    const { notifyPreviewBuild } = await import("../lib/preview-ready");
    renderDeliver();
    await screen.findByRole("group", { name: "Preview source" });
    expect(api.getPreviewPointer).toHaveBeenCalledTimes(1);

    notifyPreviewBuild("/p", "preview-9");

    await waitFor(() => expect(api.getPreviewPointer).toHaveBeenCalledTimes(2));
  });

  it("still refetches the pointer when Deliver opened again during the build", async () => {
    const { notifyPreviewBuild } = await import("../lib/preview-ready");
    let finishBuild: (job: unknown) => void = () => undefined;
    api.getJob.mockImplementation((jobId: string) =>
      jobId === "preview-9"
        ? new Promise((resolve) => {
            finishBuild = resolve;
          })
        : Promise.resolve(doneExportJob()),
    );
    const view = renderDeliver();
    await screen.findByRole("group", { name: "Preview source" });
    expect(api.getPreviewPointer).toHaveBeenCalledTimes(1);

    notifyPreviewBuild("/p", "preview-9");
    await waitFor(() => expect(api.getJob).toHaveBeenCalledWith("preview-9"));
    // The creator leaves Deliver and opens it again while the build runs.
    view.rerender(deliverElement({ active: false }));
    view.rerender(deliverElement({ active: true }));
    await waitFor(() => expect(api.getPreviewPointer).toHaveBeenCalledTimes(2));

    finishBuild({ ...doneExportJob(), id: "preview-9", kind: "preview" });

    await waitFor(() => expect(api.getPreviewPointer).toHaveBeenCalledTimes(3));
  });

  it("reloads the storyboard when the project changes even with a stale plan", async () => {
    const view = renderDeliver();
    await screen.findByText("Plays 53.40s");
    api.getStoryboard.mockResolvedValue({
      document: { schemaVersion: 1, scenes: [SCENE] },
      version: "e".repeat(64),
    });

    view.rerender(
      <JobProvider>
        <DeliverWorkspace
          active
          root="/other"
          project={{ id: "p2", name: "Other" } as ProjectDocument}
          transcript={null}
          sequenceId={null}
          revision={null}
          sourceWarning={null}
          paneError={null}
          onDismissPaneError={vi.fn()}
          guard={async (run: () => Promise<void>) => {
            await run();
          }}
          setMessage={vi.fn()}
          setError={vi.fn()}
          onGoToIngest={vi.fn()}
          onTranscribe={vi.fn()}
        />
      </JobProvider>,
    );

    await waitFor(() => expect(api.getStoryboard).toHaveBeenCalledWith("/other"));
    fireEvent.click(screen.getByRole("button", { name: "Preview (synthetic voice)" }));
    await waitFor(() => expect(api.previewStoryboard).toHaveBeenCalled());
    const context = api.previewStoryboard.mock.calls.at(-1)?.[1] as
      | { storyboardVersion?: string }
      | undefined;
    expect(context?.storyboardVersion).toBe("e".repeat(64));
  });
});

describe("previewReadErrorCopy and a name of the person", () => {
  it.each([
    ["no preview has been published at /p", /There is no preview yet/],
    ["the context does not name the published preview", /out of date/],
    ["storyboard changed since it was read", /The storyboard changed/],
    ["The storyboard changed since it was loaded.", /The storyboard changed/],
    ["revision 4 does not exist", /revision is unknown/],
    ["the preview source s1 is missing; rebuild the preview", /source is missing/],
    ["the preview sequence for s1 is missing; rebuild the preview", /source is missing/],
  ])("keeps the copy of the sentence %s", (sentence, copy) => {
    expect(previewReadErrorCopy(new Error(sentence)).message).toMatch(copy);
  });

  it.each([
    "does not exist",
    "unknown revision",
    "storyboard changed",
    "does not name the published preview",
    "no preview has been published",
    "preview source missing",
  ])("takes no cause from a folder named %s", (name) => {
    expect(previewReadErrorCopy(new Error(`the asset /p/${name}/a.png is not a file`)).message).toBe(
      "Something went wrong. Try again, or check the server log.",
    );
  });
});
