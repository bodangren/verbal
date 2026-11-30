// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { project as projectSequence } from "@verbal/sequence";
import Home from "../pages/index";

const ROOT = "/projects/demo";
const MISSING_BUNDLER = "Cannot find package '@remotion/bundler' in tools/remotion";

/** The Edit view the page loads: one clip over a single word. */
function sequenceView() {
  const words = [{ id: "w0", text: "hello", start: 0, end: 0.9 }];
  const state = {
    sequenceId: "seq-1",
    sourceId: "src-1",
    sourceDurationSeconds: 60,
    items: [{ kind: "clip" as const, id: "c0", inSeconds: 0, outSeconds: 60 }],
    paragraphBreaks: [] as number[],
  };
  return {
    sequenceId: state.sequenceId,
    sourceId: state.sourceId,
    revision: 0,
    items: state.items.map((item) => ({ ...item })),
    paragraphBreaks: [],
    projection: projectSequence(state, words),
    transcriptVersion: 1,
    undo: null,
    redo: null,
    sourceWarning: null,
  };
}

function reply(body: unknown, status = 200) {
  return { ok: status < 400, status, json: async () => body } as Response;
}

function project() {
  return { schemaVersion: 1, id: "p1", name: "Demo", media: { assetPath: "take.mp4" } };
}

function storyboard() {
  return {
    schemaVersion: 1,
    scenes: [
      {
        id: "s1",
        anchor: { kind: "words", sourceId: "", transcriptVersion: 0, startWordId: "w0", endWordId: "w0" },
        visual: "talk",
        layer: "full-frame",
      },
    ],
  };
}

function preview() {
  return {
    tier: "fast",
    version: 1,
    storyboardHash: "abc",
    scenes: [{ sceneId: "s1", visual: "talk", startSeconds: 0, endSeconds: 1, source: "talk" }],
  };
}

function job(overrides: Record<string, unknown> = {}) {
  return {
    id: "export-1",
    kind: "export",
    status: "running",
    createdAt: "2026-11-24T00:00:00.000Z",
    updatedAt: "2026-11-24T00:00:00.000Z",
    progress: 0.42,
    message: "Rendering step 1 of 6",
    result: null,
    error: null,
    ...overrides,
  };
}

describe("Export flow names and busy state", () => {
  let current: Record<string, unknown>;
  let exportReply: Response | Promise<Response> | null;
  let saveStoryboardReply: Response | Promise<Response> | null;

  beforeEach(() => {
    cleanup();
    window.localStorage.clear();
    current = job();
    exportReply = null;
    saveStoryboardReply = null;

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: unknown, init?: RequestInit) => {
        const url = String(input);

        if (url.startsWith("/api/fs/list")) {
          return reply({
            path: "/projects",
            parent: null,
            entries: [
              {
                name: "Demo",
                path: ROOT,
                isProject: true,
                kind: "directory",
                summary: {
                  name: "Demo",
                  transcriptWords: 1,
                  hasMedia: true,
                  createdAt: new Date().toISOString(),
                  durationSeconds: 1,
                },
              },
            ],
          });
        }
        if (url.startsWith("/api/system")) {
          return reply({ transcription: { label: "Test", cloud: false } });
        }
        if (url.startsWith("/api/projects")) {
          return reply(project());
        }
        if (url.startsWith("/api/sequence")) {
          return reply(sequenceView());
        }
        if (url.startsWith("/api/storyboard/export")) {
          return exportReply ?? reply(job({ status: "queued", progress: 0, message: null }));
        }
        if (url.startsWith("/api/storyboard/preview")) {
          return reply(preview());
        }
        if (url.startsWith("/api/storyboard")) {
          if (init?.method === "PUT" && saveStoryboardReply !== null) {
            return saveStoryboardReply;
          }
          return reply({ document: storyboard(), version: "d".repeat(64) });
        }
        if (url.startsWith("/api/jobs/")) {
          return reply(current);
        }
        if (url.startsWith("/api/script")) {
          return reply({ script: "" });
        }
        if (url.startsWith("/api/takes")) {
          return reply({ takes: [] });
        }
        if (url.startsWith("/api/cleanup")) {
          return reply({ proposals: [] });
        }
        if (url.startsWith("/api/media/probe")) {
          return reply({ durationSeconds: 1, sizeBytes: 1024, streams: [{ kind: "video" }] });
        }

        return reply({});
      }),
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    cleanup();
  });

  async function openProject() {
    render(<Home />);
    await waitFor(() => expect(screen.getByRole("button", { name: "Open" })).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: "Open" }));
    await waitFor(() => expect(screen.getByRole("heading", { name: "Edit" })).toBeTruthy());
  }

  async function openExport() {
    await openProject();
    fireEvent.click(modeTab("Export"));
    await waitFor(() =>
      expect(screen.getByRole("heading", { name: "Export", level: 2 })).toBeTruthy(),
    );
  }

  function modeTab(name: string): HTMLElement {
    return within(screen.getByRole("navigation", { name: "Workspace mode" })).getByRole(
      "button",
      { name },
    );
  }

  it("names the mode tab Export and no visible text says Deliver", async () => {
    await openProject();

    expect(modeTab("Export")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Deliver" })).toBeNull();

    fireEvent.click(modeTab("Export"));
    await waitFor(() =>
      expect(screen.getByRole("heading", { name: "Export", level: 2 })).toBeTruthy(),
    );
    expect(document.body.textContent).not.toContain("Deliver");
  });

  it("titles the stage Export and the panel button Export Video", async () => {
    await openExport();

    expect(screen.getByRole("button", { name: "Export Video" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Export Storyboard" })).toBeNull();
    expect(document.body.textContent).not.toContain("Export Storyboard");
  });

  it("sends the sequence id and the shown revision with the export request", async () => {
    await openExport();
    fireEvent.click(screen.getByRole("button", { name: "Export Video" }));

    await waitFor(() => {
      const call = vi
        .mocked(fetch)
        .mock.calls.find(([input]) => String(input).startsWith("/api/storyboard/export"));
      expect(call).toBeDefined();
    });

    const call = vi
      .mocked(fetch)
      .mock.calls.find(([input]) => String(input).startsWith("/api/storyboard/export"));
    const body = JSON.parse(String((call?.[1] as RequestInit | undefined)?.body)) as {
      sequenceId: string;
      revision: number;
    };
    expect(body.sequenceId).toBe("seq-1");
    expect(body.revision).toBe(0);
  });

  it("has no Save button in Edit and no save clause in the source", async () => {
    await openProject();

    expect(screen.queryByRole("button", { name: "Save" })).toBeNull();

    const source = readFileSync("apps/web/pages/index.tsx", "utf8");
    expect(source).not.toContain("Save the transcript to keep it");
  });

  it("disables Export and Preview with a labelled progress while a job runs", async () => {
    await openExport();
    fireEvent.click(screen.getByRole("button", { name: "Export Video" }));

    await waitFor(() => expect(screen.getByRole("button", { name: "Exporting…" })).toBeTruthy());
    const exportButton = screen.getByRole("button", { name: "Exporting…" }) as HTMLButtonElement;
    const previewButton = screen.getByRole("button", { name: "Preview" }) as HTMLButtonElement;
    expect(exportButton.disabled).toBe(true);
    expect(previewButton.disabled).toBe(true);

    const bar = screen.getByRole("progressbar", { name: "Export progress" }) as HTMLProgressElement;
    expect(bar.value).toBe(42);

    const panel = document.getElementById("export-panel") as HTMLElement;
    expect(within(panel).queryByText(/Job running/)).toBeNull();

    current = job({ status: "done", progress: 1, message: null });
    await waitFor(() => expect(screen.getByRole("button", { name: "Export Video" })).toBeTruthy());
  });

  it("sends the start and done texts to the one status region", async () => {
    await openExport();
    fireEvent.click(screen.getByRole("button", { name: "Export Video" }));

    await waitFor(() => expect(screen.getByRole("status").textContent).toBe("Export started"));

    current = job({ status: "done", progress: 1, message: null, result: null });
    await waitFor(
      () => expect(screen.getByRole("status").textContent).toBe("Export finished"),
      { timeout: 3000 },
    );
    expect(screen.getAllByRole("status")).toHaveLength(1);
  });

  it("keeps the output path in the done text and the export panel", async () => {
    await openExport();
    fireEvent.click(screen.getByRole("button", { name: "Export Video" }));

    await waitFor(() => expect(screen.getByRole("button", { name: "Exporting…" })).toBeTruthy());

    current = job({
      status: "done",
      progress: 1,
      message: null,
      result: { outputPath: "/projects/demo/exports/Demo.mp4" },
    });
    await waitFor(
      () => expect(screen.getByRole("status").textContent).toContain("/projects/demo/exports/Demo.mp4"),
      { timeout: 3000 },
    );

    const panel = document.getElementById("export-panel") as HTMLElement;
    expect(within(panel).getByText(/\/projects\/demo\/exports\/Demo\.mp4/)).toBeTruthy();
    expect(screen.getAllByRole("status")).toHaveLength(1);
  });

  it("shows a failed export request in the Export panel, not on the stage", async () => {
    await openExport();
    exportReply = reply({ error: "Export could not start" }, 500);
    fireEvent.click(screen.getByRole("button", { name: "Export Video" }));

    const panel = document.getElementById("export-panel") as HTMLElement;
    await waitFor(() => expect(within(panel).getByRole("alert")).toBeTruthy());
    const alert = within(panel).getByRole("alert");
    expect(alert.textContent).toContain("Something went wrong");
    expect(alert.textContent).toContain("Export could not start");
    expect(document.querySelector(".stage .pane-alert")).toBeNull();
  });

  it("announces one export with one done message and no Exported to text", async () => {
    await openExport();
    const status = screen.getByRole("status");
    const seen: string[] = [];
    const observer = new MutationObserver(() => seen.push(status.textContent ?? ""));
    observer.observe(status, { childList: true, characterData: true, subtree: true });

    fireEvent.click(screen.getByRole("button", { name: "Export Video" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Exporting…" })).toBeTruthy());
    current = job({
      status: "done",
      progress: 1,
      message: null,
      result: { outputPath: "/projects/demo/exports/Demo.mp4" },
    });
    await waitFor(
      () => expect(status.textContent).toBe("Export finished: /projects/demo/exports/Demo.mp4"),
      { timeout: 3000 },
    );
    observer.disconnect();

    expect(seen.filter((text) => text.includes("Exported to"))).toEqual([]);
    expect([...new Set(seen.filter((text) => text.includes("Export finished")))]).toEqual([
      "Export finished: /projects/demo/exports/Demo.mp4",
    ]);
  });

  async function finishExport(path = "/projects/demo/exports/Demo.mp4") {
    await openExport();
    fireEvent.click(screen.getByRole("button", { name: "Export Video" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Exporting…" })).toBeTruthy());
    current = job({ status: "done", progress: 1, message: null, result: { outputPath: path } });
    await waitFor(
      () => expect(screen.getByRole("status").textContent).toContain(path),
      { timeout: 3000 },
    );
  }

  it("clears the done text when a later export request fails", async () => {
    await finishExport();
    exportReply = reply({ error: "Export could not start" }, 500);
    fireEvent.click(screen.getByRole("button", { name: "Export Video" }));

    const panel = document.getElementById("export-panel") as HTMLElement;
    await waitFor(() => expect(within(panel).getByRole("alert")).toBeTruthy());
    expect(screen.getByRole("status").textContent).not.toContain("Export finished");
    expect(screen.getByRole("status").textContent).toBe("Export failed");
  });

  it("clears the done text when a new export starts", async () => {
    await finishExport();
    exportReply = new Promise<Response>(() => {});
    fireEvent.click(screen.getByRole("button", { name: "Export Video" }));

    await waitFor(() =>
      expect(screen.getByRole("status").textContent).not.toContain("Export finished"),
    );
  });

  it("sends the failure text to the one status region", async () => {
    await openExport();
    current = job({
      status: "failed",
      progress: 0.42,
      message: "Rendering step 1 of 6",
      error: MISSING_BUNDLER,
    });
    fireEvent.click(screen.getByRole("button", { name: "Export Video" }));

    await waitFor(
      () => expect(screen.getByRole("status").textContent).toMatch(/npm install in tools\/remotion/),
      { timeout: 3000 },
    );
    expect(screen.getAllByRole("status")).toHaveLength(1);
  });

  it("keeps a newer draft and sends it with the version from the completed save", async () => {
    await openExport();
    fireEvent.click(screen.getByText("Advanced: Storyboard Document"));
    const editor = screen.getByLabelText("Storyboard JSON") as HTMLTextAreaElement;
    const draft = JSON.stringify({ schemaVersion: 1, scenes: [] }, null, 2);

    const putCalls = () =>
      vi
        .mocked(fetch)
        .mock.calls.filter(
          ([input, init]) =>
            String(input) === "/api/storyboard" &&
            (init as RequestInit | undefined)?.method === "PUT",
        );
    let release!: (response: Response) => void;
    saveStoryboardReply = new Promise((resolve) => {
      release = resolve;
    });

    fireEvent.click(screen.getByRole("button", { name: "Save Storyboard" }));
    await waitFor(() => expect(putCalls()).toHaveLength(1));

    fireEvent.change(editor, { target: { value: draft } });
    release(reply({ document: storyboard(), version: "e".repeat(64) }));

    await waitFor(() =>
      expect(screen.getByRole("status").textContent).toContain("Storyboard saved"),
    );
    expect(editor.value).toBe(draft);

    saveStoryboardReply = reply({
      document: { schemaVersion: 1, scenes: [] },
      version: "f".repeat(64),
    });
    fireEvent.click(screen.getByRole("button", { name: "Save Storyboard" }));
    await waitFor(() => expect(putCalls()).toHaveLength(2));

    const body = JSON.parse(
      String((putCalls()[1]?.[1] as RequestInit | undefined)?.body),
    ) as { expectedVersion: string; document: unknown };
    expect(body.expectedVersion).toBe("e".repeat(64));
    expect(body.document).toEqual({ schemaVersion: 1, scenes: [] });
  });

  it("keeps the draft and offers a reload after a stale storyboard save", async () => {
    await openExport();
    fireEvent.click(screen.getByText("Advanced: Storyboard Document"));
    const editor = screen.getByLabelText("Storyboard JSON") as HTMLTextAreaElement;
    const draft = JSON.stringify({ schemaVersion: 1, scenes: [] }, null, 2);
    fireEvent.change(editor, { target: { value: draft } });

    saveStoryboardReply = reply(
      {
        code: "stale-version",
        error: "storyboard changed since it was read",
        document: storyboard(),
        version: "e".repeat(64),
      },
      409,
    );
    fireEvent.click(screen.getByRole("button", { name: "Save Storyboard" }));

    await waitFor(() =>
      expect(screen.getByRole("alert").textContent).toContain(
        "The storyboard changed since it was loaded. Your draft is still here.",
      ),
    );
    expect(editor.value).toBe(draft);

    fireEvent.click(screen.getByRole("button", { name: "Reload Storyboard" }));

    await waitFor(() => expect(editor.value).toContain('"s1"'));
    expect(screen.queryByRole("button", { name: "Reload Storyboard" })).toBeNull();
  });
});
