// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { apply, project as projectSequence, type SequenceState } from "@verbal/sequence";
import type { FsEntry } from "../server/fs-api";
import Home from "../pages/index";

const ROOT = "/projects/demo";

function reply(body: unknown, status = 200) {
  return { ok: status < 400, status, json: async () => body } as Response;
}

/** An in-memory stand-in for the sequence routes, built on the real pipeline. */
let wordCount = 0;
let items: SequenceState["items"] = [];
let revision = 0;
const undoStack: SequenceState["items"][] = [];
const redoStack: SequenceState["items"][] = [];

function sequenceView() {
  const words = Array.from({ length: wordCount }, (_, index) => ({
    id: `w${index}`,
    text: `word-${index}`,
    start: index,
    end: index + 0.9,
  }));
  const state = {
    sequenceId: "seq-1",
    sourceId: "src-1",
    sourceDurationSeconds: 60,
    items: items.map((item) => ({ ...item })),
    paragraphBreaks: [] as number[],
  };
  return {
    sequenceId: state.sequenceId,
    sourceId: state.sourceId,
    revision,
    items: state.items,
    paragraphBreaks: [],
    projection: projectSequence(state, words),
    transcriptVersion: wordCount === 0 ? null : 1,
    undo: undoStack.length === 0 ? null : { label: "edit" },
    redo: redoStack.length === 0 ? null : { label: "edit" },
    sourceWarning: null,
  };
}

function postSequence(body: { op: { kind: string }; expectedRevision: number }) {
  if (body.expectedRevision !== revision) {
    return { status: 409 as const, body: { code: "stale-revision", revision } };
  }
  if (body.op.kind === "undo" || body.op.kind === "redo") {
    const from = body.op.kind === "undo" ? undoStack : redoStack;
    const to = body.op.kind === "undo" ? redoStack : undoStack;
    const previous = from.pop();
    if (previous === undefined) {
      const code = body.op.kind === "undo" ? "nothing-to-undo" : "nothing-to-redo";
      return { status: 422 as const, body: { code, message: "Nothing to change." } };
    }
    to.push(items);
    items = previous;
    revision += 1;
    return { status: 200 as const, body: sequenceView() };
  }
  const out = apply(
    {
      sequenceId: "seq-1",
      sourceId: "src-1",
      sourceDurationSeconds: 60,
      items: items.map((item) => ({ ...item })),
      paragraphBreaks: [],
    },
    body.op as Parameters<typeof apply>[1],
    `page-test-${revision}`,
  );
  if (!out.ok) {
    return { status: 422 as const, body: { code: out.code, message: out.message } };
  }
  undoStack.push(items);
  redoStack.length = 0;
  items = out.state.items;
  revision += 1;
  return { status: 200 as const, body: sequenceView() };
}

function project() {
  return { schemaVersion: 1, id: "p1", name: "Demo", language: "auto", media: { assetPath: "take.mp4" } };
}

describe("Home browser summaries", () => {
  let lists: number;
  let words: number;
  let hasMedia: boolean;
  let showSecondProject: boolean;
  let failProjectLoad = false;
  let slowOpen: Promise<Response> | null;
  let requestedRoots: string[];

  beforeEach(() => {
    cleanup();
    window.localStorage.clear();
    lists = 0;
    words = 0;
    wordCount = 0;
    hasMedia = false;
    showSecondProject = false;
    failProjectLoad = false;
    slowOpen = null;
    requestedRoots = [];
    items = [{ kind: "clip", id: "c0", inSeconds: 0, outSeconds: 60 }];
    revision = 0;
    undoStack.length = 0;
    redoStack.length = 0;

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: unknown, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? "GET";

        if (url.startsWith("/api/fs/list")) {
          lists += 1;
          if (url.includes("includeFiles=1")) {
            return reply({
              path: "/projects",
              parent: null,
              entries: [
                {
                  name: "sample.mp4",
                  path: "/projects/sample.mp4",
                  isProject: false,
                  kind: "file",
                  isMedia: true,
                },
              ],
            });
          }
          const entries: FsEntry[] = [
            {
              name: "Demo",
              path: ROOT,
              isProject: true,
              kind: "directory" as const,
              summary: {
                name: "Demo",
                transcriptWords: words,
                hasMedia,
                createdAt: new Date().toISOString(),
                durationSeconds: words > 0 ? 58 : 0,
              },
            },
          ];
          if (showSecondProject) {
            entries.push({
              name: "Other",
              path: "/projects/other",
              isProject: true,
              kind: "directory",
              summary: {
                name: "Other",
                transcriptWords: 0,
                hasMedia: false,
                createdAt: new Date().toISOString(),
                durationSeconds: 0,
              },
            });
          }
          return reply({
            path: "/projects",
            parent: null,
            entries,
          });
        }

        if (url.startsWith("/api/system")) {
          return reply({ transcription: { label: "Test", cloud: false } });
        }
        if (url.startsWith("/api/projects")) {
          const target = new URL(url, "http://localhost").searchParams.get("root");
          if (target !== null) requestedRoots.push(target);
          if (failProjectLoad && target === ROOT) return reply({ error: "Unable to open project." }, 500);
          if (target === ROOT && slowOpen !== null) return slowOpen;
          return reply({ ...project(), id: target === "/projects/other" ? "p2" : "p1", name: target === "/projects/other" ? "Other" : "Demo", language: target === "/projects/other" ? "en" : "th" });
        }
        if (url.startsWith("/api/sequence/ops") && method === "POST") {
          const result = postSequence(JSON.parse(String(init?.body)) as Parameters<typeof postSequence>[0]);
          return reply(result.body, result.status);
        }
        if (url.startsWith("/api/sequence")) {
          return reply(sequenceView());
        }
        if (url.startsWith("/api/storyboard")) {
          return reply({
            document: { schemaVersion: 1, scenes: [] },
            version: "d".repeat(64),
          });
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
        if (url.startsWith("/api/media/import")) {
          hasMedia = true;
          return reply({ project: project() });
        }
        if (url.startsWith("/api/transcribe")) {
          return reply({
            id: "job-1",
            kind: "transcribe",
            status: "queued",
            createdAt: "2026-11-24T00:00:00.000Z",
            updatedAt: "2026-11-24T00:00:00.000Z",
            progress: 0,
            message: null,
            result: null,
            error: null,
          });
        }
        if (url.startsWith("/api/jobs/")) {
          words = 1;
          wordCount = 1;
          return reply({
            id: "job-1",
            kind: "transcribe",
            status: "done",
            createdAt: "2026-11-24T00:00:00.000Z",
            updatedAt: "2026-11-24T00:00:00.000Z",
            progress: 1,
            message: "saving transcript",
            result: { words: 1 },
            error: null,
          });
        }

        return reply({});
      }),
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    cleanup();
  });

  it("clears a finished job's words when the mode changes", async () => {
    render(<Home />);
    await waitFor(() => expect(screen.getByText(/No transcript.*No media/)).toBeTruthy());

    fireEvent.click(screen.getByRole("button", { name: "Open" }));
    await waitFor(() => expect(screen.getByRole("heading", { name: "Edit" })).toBeTruthy());

    fireEvent.click(screen.getByRole("button", { name: "Ingest" }));
    fireEvent.click(screen.getByRole("button", { name: "Transcribe" }));
    await waitFor(() => expect(screen.getByText("Transcribed 1 words")).toBeTruthy());

    fireEvent.click(
      within(screen.getByRole("navigation", { name: "Workspace mode" })).getByRole("button", {
        name: "Export",
      }),
    );
    await waitFor(() => expect(screen.getByRole("heading", { name: "Export", level: 2 })).toBeTruthy());
    expect(screen.queryByText(/Job done/)).toBeNull();
  });

  it("refreshes the browsed listing after open, import, transcription and save", async () => {
    render(<Home />);
    await waitFor(() => expect(screen.getByText(/No transcript.*No media/)).toBeTruthy());
    const afterMount = lists;

    fireEvent.click(screen.getByRole("button", { name: "Open" }));
    await waitFor(() => expect(lists).toBeGreaterThan(afterMount));
    const afterOpen = lists;

    fireEvent.click(screen.getByRole("button", { name: "Ingest" }));
    fireEvent.click(screen.getByRole("button", { name: "Import Media" }));
    await waitFor(() => expect(screen.getByTitle("Import sample.mp4")).toBeTruthy());
    fireEvent.click(screen.getByTitle("Import sample.mp4"));
    await waitFor(() => expect(lists).toBeGreaterThan(afterOpen));
    await waitFor(() => expect(screen.getByText(/No transcript.*Media/)).toBeTruthy());
    const afterImport = lists;

    fireEvent.click(screen.getByRole("button", { name: "Transcribe" }));
    await waitFor(() => expect(lists).toBeGreaterThan(afterImport));
    await waitFor(() => expect(screen.getByText(/1 word.*Media/)).toBeTruthy());
    const afterTranscribe = lists;

    fireEvent.click(screen.getByRole("button", { name: "Open" }));
    await waitFor(() => expect(document.querySelector('[role="option"][data-word-id]')).toBeTruthy());
    const beforeEdit = lists;
    fireEvent.click(document.querySelector('[role="option"][data-word-id]') as HTMLElement);
    fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    // The acknowledged edit bumps the revision, which refreshes the browser.
    await waitFor(() => expect(lists).toBeGreaterThan(beforeEdit), { timeout: 4000 });
    expect(lists).toBeGreaterThan(afterTranscribe);
  });

  it("keeps the open project and its language when another project fails to open", async () => {
    showSecondProject = true;
    failProjectLoad = true;
    render(<Home />);
    await screen.findByTitle("Open Other");
    fireEvent.click(screen.getByTitle("Open Other"));
    await waitFor(() => expect(screen.getByRole("heading", { name: "Other", level: 1 })).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: "Ingest" }));
    await waitFor(() => expect(screen.getByRole("radio", { name: "English" }).getAttribute("aria-checked")).toBe("true"));
    fireEvent.click(screen.getByTitle("Open Demo"));
    await waitFor(() => expect(requestedRoots).toContain(ROOT));
    expect((await screen.findAllByText(/Unable to open project/)).length).toBeGreaterThan(0);
    expect(screen.getByRole("heading", { name: "Other", level: 1 })).toBeTruthy();
    expect(screen.getByRole("radio", { name: "English" }).getAttribute("aria-checked")).toBe("true");
    expect(screen.queryByText("Not set. Transcription uses the system setting.")).toBeNull();
  });

  it("keeps the quick second project open when the first response arrives later", async () => {
    showSecondProject = true;
    let finishSlow!: (value: Response) => void;
    slowOpen = new Promise<Response>((resolve) => { finishSlow = resolve; });
    render(<Home />);
    await screen.findByTitle("Open Demo");
    fireEvent.click(screen.getByTitle("Open Demo"));
    await waitFor(() => expect(requestedRoots).toContain(ROOT));
    fireEvent.click(screen.getByTitle("Open Other"));
    await waitFor(() => expect(screen.getByRole("heading", { name: "Other", level: 1 })).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: "Ingest" }));
    await waitFor(() => expect(screen.getByRole("radiogroup", { name: "Spoken language" })).toBeTruthy());
    finishSlow(reply({ ...project(), name: "Demo", language: "th" }));
    await waitFor(() => expect(screen.getByRole("radio", { name: "English" }).getAttribute("aria-checked")).toBe("true"));
    expect(screen.getByRole("heading", { name: "Other", level: 1 })).toBeTruthy();
  });
});
