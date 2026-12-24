// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ProjectDocument, TranscriptDocument } from "@verbal/core/browser";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { JobProvider } from "../hooks/use-job";
import { DeliverWorkspace } from "./DeliverWorkspace";
import type { PreviewPlan } from "@verbal/compose";

const api = vi.hoisted(() => ({
  getStoryboard: vi.fn(),
  previewStoryboard: vi.fn(),
  exportStoryboard: vi.fn(),
  getPreviewPointer: vi.fn(),
  getJob: vi.fn(),
  requestAnimatic: vi.fn(),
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

function renderDeliver(
  overrides: {
    root?: string;
    project?: ProjectDocument | null;
    transcript?: TranscriptDocument | null;
    sequenceId?: string | null;
    revision?: number | null;
  } = {},
) {
  const {
    root = "/p",
    project = { id: "p1", name: "Demo" } as ProjectDocument,
    transcript = { words: [], removedWordIds: [] } as unknown as TranscriptDocument,
    sequenceId = "seq-1",
    revision = 3,
  } = overrides;
  return render(
    <DeliverWorkspace
      active
      root={root}
      project={project}
      transcript={transcript}
      sequenceId={sequenceId}
      revision={revision}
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
    />,
    { wrapper },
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
    async (_body: unknown, context?: { kind?: string }) =>
      context?.kind === "preview" ? SYNTHETIC_PLAN : RECORDING_PLAN,
  );
  api.getPreviewPointer.mockResolvedValue(POINTER);
  api.exportStoryboard.mockResolvedValue(exportJobRecord());
  api.getJob.mockResolvedValue({ ...exportJobRecord(), status: "done", progress: 1 });
});

async function loadSyntheticPlan() {
  renderDeliver();
  await screen.findByRole("group", { name: "Preview source" });
  fireEvent.change(screen.getByLabelText("Title"), { target: { value: "First" } });
  fireEvent.click(screen.getByRole("button", { name: "Preview (synthetic voice)" }));
  await screen.findByText("Camera: Hello.");
}

describe("Deliver plan snapshot", () => {
  it("clears the player and marks the plan stale when the title changes", async () => {
    api.requestAnimatic.mockImplementation(replyLater({ ready: true, animaticId: "b".repeat(64) }));
    await loadSyntheticPlan();

    fireEvent.click(screen.getByRole("button", { name: "Play animatic" }));
    expect(await screen.findByLabelText("Animatic preview")).toBeTruthy();

    fireEvent.change(screen.getByLabelText("Title"), { target: { value: "Second" } });

    await waitFor(() => expect(screen.queryByLabelText("Animatic preview")).toBeNull());
    expect(
      await screen.findAllByText("The brand settings changed. Reload the preview to use them."),
    ).not.toHaveLength(0);
  });

  it("sends no animatic request while the plan is stale", async () => {
    api.requestAnimatic.mockImplementation(replyLater({ ready: true, animaticId: "b".repeat(64) }));
    await loadSyntheticPlan();

    fireEvent.change(screen.getByLabelText("Title"), { target: { value: "Second" } });
    await screen.findAllByText("The brand settings changed. Reload the preview to use them.");
    fireEvent.click(screen.getByRole("button", { name: "Play animatic" }));

    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(api.requestAnimatic).not.toHaveBeenCalled();
  });

  it("sends no export request while the plan is stale", async () => {
    await loadSyntheticPlan();

    fireEvent.change(screen.getByLabelText("Title"), { target: { value: "Second" } });
    await screen.findAllByText("The brand settings changed. Reload the preview to use them.");
    fireEvent.click(screen.getByRole("button", { name: "Export Video" }));

    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(api.exportStoryboard).not.toHaveBeenCalled();
  });
});

describe("Deliver stale actions", () => {
  it("disables Export and Play animatic with the stale message while the plan is stale", async () => {
    api.requestAnimatic.mockImplementation(replyLater({ ready: true, animaticId: "b".repeat(64) }));
    await loadSyntheticPlan();

    fireEvent.click(screen.getByRole("button", { name: "Play animatic" }));
    expect(await screen.findByLabelText("Animatic preview")).toBeTruthy();

    fireEvent.change(screen.getByLabelText("Title"), { target: { value: "Second" } });

    await waitFor(() => expect(screen.queryByLabelText("Animatic preview")).toBeNull());
    const playButton = screen.getByRole("button", { name: "Play animatic" });
    expect((playButton as HTMLButtonElement).disabled).toBe(true);
    const exportButton = screen.getByRole("button", { name: "Export Video" });
    expect((exportButton as HTMLButtonElement).disabled).toBe(true);
    const notes = screen.getAllByText(
      "The brand settings changed. Reload the preview to use them.",
    );
    expect(notes.length).toBeGreaterThanOrEqual(2);
  });

  it("reloads with the new brand and re-enables the actions", async () => {
    api.requestAnimatic.mockImplementation(replyLater({ ready: true, animaticId: "c".repeat(64) }));
    await loadSyntheticPlan();

    fireEvent.change(screen.getByLabelText("Title"), { target: { value: "Second" } });
    await screen.findAllByText("The brand settings changed. Reload the preview to use them.");
    expect(
      (screen.getByRole("button", { name: "Export Video" }) as HTMLButtonElement).disabled,
    ).toBe(true);

    fireEvent.click(
      within(screen.getByRole("region", { name: "Export" })).getByRole("button", {
        name: "Preview",
      }),
    );
    await waitFor(() =>
      expect(
        (screen.getByRole("button", { name: "Export Video" }) as HTMLButtonElement).disabled,
      ).toBe(false),
    );
    expect(
      screen.queryByText("The brand settings changed. Reload the preview to use them."),
    ).toBeNull();
    expect(
      (screen.getByRole("button", { name: "Play animatic" }) as HTMLButtonElement).disabled,
    ).toBe(false);

    const previewCalls = api.previewStoryboard.mock.calls.length;
    const lastPreview = api.previewStoryboard.mock.calls.at(-1)?.[0] as {
      brand: { title: { text: string } };
    };
    expect(lastPreview.brand.title.text).toBe("Second");

    fireEvent.click(screen.getByRole("button", { name: "Play animatic" }));
    await waitFor(() => expect(api.requestAnimatic).toHaveBeenCalledTimes(1));
    expect(
      (api.requestAnimatic.mock.calls[0]?.[0] as { brand: { title: { text: string } } }).brand
        .title.text,
    ).toBe("Second");

    fireEvent.click(screen.getByRole("button", { name: "Export Video" }));
    await waitFor(() => expect(api.exportStoryboard).toHaveBeenCalledTimes(1));
    expect(
      (api.exportStoryboard.mock.calls[0]?.[0] as { brand: { title: { text: string } } }).brand
        .title.text,
    ).toBe("Second");
    expect(previewCalls).toBeGreaterThanOrEqual(2);
  });

  it("clears the stale mark when the settings revert to the snapshot", async () => {
    await loadSyntheticPlan();

    fireEvent.change(screen.getByLabelText("Title"), { target: { value: "Second" } });
    await screen.findAllByText("The brand settings changed. Reload the preview to use them.");

    fireEvent.change(screen.getByLabelText("Title"), { target: { value: "First" } });
    await waitFor(() =>
      expect(
        screen.queryByText("The brand settings changed. Reload the preview to use them."),
      ).toBeNull(),
    );
    expect(
      (screen.getByRole("button", { name: "Export Video" }) as HTMLButtonElement).disabled,
    ).toBe(false);
    expect(
      (screen.getByRole("button", { name: "Play animatic" }) as HTMLButtonElement).disabled,
    ).toBe(false);
  });

  it("marks the recording plan stale on a brand change", async () => {
    renderDeliver();
    await waitFor(() => expect(screen.getByText("Plays 53.40s")).toBeTruthy());
    expect(
      (screen.getByRole("button", { name: "Export Video" }) as HTMLButtonElement).disabled,
    ).toBe(false);

    fireEvent.change(screen.getByLabelText("Title"), { target: { value: "Changed" } });

    await screen.findAllByText("The brand settings changed. Reload the preview to use them.");
    expect(
      (screen.getByRole("button", { name: "Export Video" }) as HTMLButtonElement).disabled,
    ).toBe(true);

    fireEvent.change(screen.getByLabelText("Title"), { target: { value: "Demo" } });
    await waitFor(() =>
      expect(
        screen.queryByText("The brand settings changed. Reload the preview to use them."),
      ).toBeNull(),
    );
    expect(
      (screen.getByRole("button", { name: "Export Video" }) as HTMLButtonElement).disabled,
    ).toBe(false);
  });

  it("keeps the recording export body identical when nothing is stale", async () => {
    renderDeliver();
    await waitFor(() => expect(screen.getByText("Plays 53.40s")).toBeTruthy());

    fireEvent.click(screen.getByRole("button", { name: "Export Video" }));

    await waitFor(() => expect(api.exportStoryboard).toHaveBeenCalledTimes(1));
    const [body, context] = api.exportStoryboard.mock.calls[0] as [unknown, unknown];
    const expected = {
      root: "/p",
      sequenceId: "seq-1",
      revision: 3,
      outputPath: "/p/exports/Demo.mp4",
      preset: "web-h264",
      includeBrand: true,
      brand: {
        title: { text: "Demo" },
        outro: { text: "" },
        contact: { name: "" },
        lowerThird: { name: "" },
        loudnessLufs: -16,
      },
      geometry: { fps: 30, width: 1280, height: 720 },
    };
    expect(body).toEqual(expected);
    expect(JSON.stringify(body)).toBe(JSON.stringify(expected));
    expect(context).toBeUndefined();
  });

  it("sends the shown title when Export is clicked before the effects of the first plan run", async () => {
    let resolvePlan!: (plan: PreviewPlan) => void;
    api.previewStoryboard.mockReturnValue(
      new Promise<PreviewPlan>((resolve) => {
        resolvePlan = resolve;
      }),
    );
    renderDeliver();
    await waitFor(() => expect(api.previewStoryboard).toHaveBeenCalledTimes(1));

    // Outside `act`, React commits the plan and runs the effects in a later task.
    const environment = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
    environment.IS_REACT_ACT_ENVIRONMENT = false;
    try {
      // The observer runs between that commit and the effects.
      await new Promise<void>((resolve) => {
        const observer = new MutationObserver(() => {
          if (screen.queryByText("Plays 53.40s") === null) return;
          observer.disconnect();
          screen.getByRole("button", { name: "Export Video" }).click();
          resolve();
        });
        observer.observe(document.body, { childList: true, subtree: true });
        resolvePlan(RECORDING_PLAN);
      });
    } finally {
      environment.IS_REACT_ACT_ENVIRONMENT = true;
    }

    await waitFor(() => expect(api.exportStoryboard).toHaveBeenCalledTimes(1));
    expect(api.exportStoryboard.mock.calls[0]?.[0]).toMatchObject({
      outputPath: "/p/exports/Demo.mp4",
      brand: { title: { text: "Demo" } },
    });
  });
});

describe("Deliver animatic snapshot", () => {
  it("shows no old player after a reload with new settings", async () => {
    api.requestAnimatic.mockImplementation(replyLater({ ready: true, animaticId: "b".repeat(64) }));
    await loadSyntheticPlan();

    fireEvent.click(screen.getByRole("button", { name: "Play animatic" }));
    expect(await screen.findByLabelText("Animatic preview")).toBeTruthy();

    fireEvent.change(screen.getByLabelText("Title"), { target: { value: "Second" } });
    await screen.findAllByText("The brand settings changed. Reload the preview to use them.");

    fireEvent.click(
      within(screen.getByRole("region", { name: "Export" })).getByRole("button", {
        name: "Preview",
      }),
    );
    await waitFor(() =>
      expect(
        screen.queryByText("The brand settings changed. Reload the preview to use them."),
      ).toBeNull(),
    );
    expect(screen.queryByLabelText("Animatic preview")).toBeNull();
  });

  it("plays again with the new brand after a reload", async () => {
    api.requestAnimatic.mockImplementation(replyLater({ ready: true, animaticId: "b".repeat(64) }));
    await loadSyntheticPlan();

    fireEvent.click(screen.getByRole("button", { name: "Play animatic" }));
    expect(await screen.findByLabelText("Animatic preview")).toBeTruthy();

    fireEvent.change(screen.getByLabelText("Title"), { target: { value: "Second" } });
    await screen.findAllByText("The brand settings changed. Reload the preview to use them.");

    fireEvent.click(
      within(screen.getByRole("region", { name: "Export" })).getByRole("button", {
        name: "Preview",
      }),
    );
    await waitFor(() =>
      expect(
        screen.queryByText("The brand settings changed. Reload the preview to use them."),
      ).toBeNull(),
    );
    expect(screen.queryByLabelText("Animatic preview")).toBeNull();

    api.requestAnimatic.mockImplementation(replyLater({ ready: true, animaticId: "c".repeat(64) }));
    fireEvent.click(screen.getByRole("button", { name: "Play animatic" }));

    await waitFor(() => expect(api.requestAnimatic).toHaveBeenCalledTimes(2));
    const request = api.requestAnimatic.mock.calls[1]?.[0] as {
      brand: { title: { text: string } };
    };
    expect(request.brand.title.text).toBe("Second");
    const video = await screen.findByLabelText("Animatic preview");
    expect(video.getAttribute("src")).toContain("c".repeat(64));
  });
});

describe("Deliver request generations", () => {
  it("a plan request while a pointer notification is pending still applies the pointer", async () => {
    const resolvers: Array<(value: typeof POINTER) => void> = [];
    api.getPreviewPointer.mockImplementation(
      () =>
        new Promise<typeof POINTER>((resolve) => {
          resolvers.push(resolve);
        }),
    );
    const { notifyPreviewReady } = await import("../lib/preview-ready");
    renderDeliver();
    await waitFor(() => expect(screen.getByText("Plays 53.40s")).toBeTruthy());
    expect(screen.queryByRole("group", { name: "Preview source" })).toBeNull();

    notifyPreviewReady("/p");
    fireEvent.click(screen.getByRole("button", { name: "Full" }));
    await waitFor(() => expect(api.previewStoryboard).toHaveBeenCalled());
    for (const resolve of resolvers.splice(0)) {
      resolve(POINTER);
    }

    expect(await screen.findByRole("group", { name: "Preview source" })).toBeTruthy();
  });

  it("a reload during an animatic render clears busy and drops the old completion", async () => {
    let resolveAnimatic!: (value: { jobId: string; animaticId: string }) => void;
    api.requestAnimatic.mockReturnValue(
      new Promise<{ jobId: string; animaticId: string }>((resolve) => {
        resolveAnimatic = resolve;
      }),
    );
    api.getJob.mockReturnValue(new Promise<never>(() => {}));
    await loadSyntheticPlan();

    fireEvent.click(screen.getByRole("button", { name: "Play animatic" }));
    await waitFor(() => expect(api.requestAnimatic).toHaveBeenCalledTimes(1));
    expect(screen.getByRole("button", { name: "Rendering animatic…" })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Full" }));
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: "Rendering animatic…" })).toBeNull(),
    );

    resolveAnimatic({ jobId: "anim-1", animaticId: "a".repeat(64) });
    api.getJob.mockResolvedValue({
      ...exportJobRecord(),
      id: "anim-1",
      kind: "animatic",
      status: "done",
      progress: 1,
    });
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(screen.queryByLabelText("Animatic preview")).toBeNull();
    expect(screen.queryByRole("button", { name: "Rendering animatic…" })).toBeNull();

    api.requestAnimatic.mockImplementation(replyLater({ ready: true, animaticId: "d".repeat(64) }));
    fireEvent.click(screen.getByRole("button", { name: "Play animatic" }));
    const video = await screen.findByLabelText("Animatic preview");
    expect(video.getAttribute("src")).toContain("d".repeat(64));
  });
});

describe("Deliver project reset", () => {
  it("drops an old animatic completion after a root change", async () => {
    let resolveJob!: (value: unknown) => void;
    api.requestAnimatic.mockReturnValue(
      new Promise<unknown>((resolve) => {
        resolveJob = resolve;
      }),
    );
    api.getJob.mockReturnValue(
      new Promise<unknown>(() => {
        // Never resolves for the old render; the old completion arrives late.
      }),
    );
    const view = renderDeliver();
    await screen.findByRole("group", { name: "Preview source" });
    fireEvent.click(screen.getByRole("button", { name: "Preview (synthetic voice)" }));
    await screen.findByText("Camera: Hello.");
    fireEvent.click(screen.getByRole("button", { name: "Play animatic" }));
    await waitFor(() => expect(api.requestAnimatic).toHaveBeenCalledTimes(1));
    expect(screen.getByRole("button", { name: "Rendering animatic…" })).toBeTruthy();

    api.getStoryboard.mockResolvedValue({
      document: { schemaVersion: 1, scenes: [SCENE] },
      version: "e".repeat(64),
    });
    api.getPreviewPointer.mockRejectedValue(new Error("no preview has been published"));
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

    await waitFor(() =>
      expect(screen.queryByRole("button", { name: "Rendering animatic…" })).toBeNull(),
    );
    expect(screen.queryByLabelText("Animatic preview")).toBeNull();

    await waitFor(() =>
      expect(resolveJob).toBeTruthy(),
    );
    resolveJob({ jobId: "anim-1", animaticId: "a".repeat(64) });
    api.getJob.mockResolvedValue({ ...exportJobRecord(), id: "anim-1", status: "done" });
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(screen.queryByLabelText("Animatic preview")).toBeNull();
    expect(screen.queryByRole("button", { name: "Rendering animatic…" })).toBeNull();
  });

  it("ignores a late pointer reply for the old root", async () => {
    let resolvePointer!: (value: typeof POINTER) => void;
    api.getPreviewPointer.mockReturnValue(
      new Promise<typeof POINTER>((resolve) => {
        resolvePointer = resolve;
      }),
    );
    const view = renderDeliver();
    await waitFor(() => expect(api.getPreviewPointer).toHaveBeenCalledTimes(1));

    api.getPreviewPointer.mockRejectedValue(new Error("no preview has been published"));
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

    resolvePointer(POINTER);
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(screen.queryByRole("group", { name: "Preview source" })).toBeNull();
  });
});

describe("Deliver animatic player", () => {
  it("shows an error and no player when the animatic job is cancelled", async () => {
    api.requestAnimatic.mockResolvedValue({ jobId: "anim-1", animaticId: "a".repeat(64) });
    api.getJob.mockResolvedValue({
      ...exportJobRecord(),
      id: "anim-1",
      kind: "animatic",
      status: "cancelled",
      error: "cancelled by the creator",
    });
    await loadSyntheticPlan();

    fireEvent.click(screen.getByRole("button", { name: "Play animatic" }));

    expect(await screen.findByText("The animatic could not be rendered. Try again.")).toBeTruthy();
    expect(screen.queryByLabelText("Animatic preview")).toBeNull();
  });

  it("shows an error and no player when the animatic job fails", async () => {
    api.requestAnimatic.mockResolvedValue({ jobId: "anim-1", animaticId: "a".repeat(64) });
    api.getJob.mockResolvedValue({
      ...exportJobRecord(),
      id: "anim-1",
      kind: "animatic",
      status: "failed",
      error: "render broke",
    });
    await loadSyntheticPlan();

    fireEvent.click(screen.getByRole("button", { name: "Play animatic" }));

    expect(await screen.findByText("The animatic could not be rendered. Try again.")).toBeTruthy();
    expect(screen.queryByLabelText("Animatic preview")).toBeNull();
  });
});
