// @vitest-environment jsdom
// Honest feedback after each edit: focus after delete, the removal message,
// the silence chip, scroll-into-view, and search keyboard control.
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createTranscript } from "@verbal/core/browser";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { apply, project as projectSequence, type SequenceState } from "@verbal/sequence";
import { TranscriptEditor } from "./TranscriptEditor";
import Home from "../pages/index";

const ROOT = "/projects/demo";

/** An in-memory stand-in for the sequence routes, built on the real pipeline. */
let currentTexts: string[] = [];

const fakeServer = (() => {
  let items: SequenceState["items"] = [];
  let revision = 0;
  const undoStack: SequenceState["items"][] = [];
  const redoStack: SequenceState["items"][] = [];

  function view() {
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
      projection: projectSequence(
        state,
        currentTexts.map((text, index) => ({ id: `w${index}`, text, start: index, end: index + 0.4 })),
      ),
      transcriptVersion: 1,
      undo: undoStack.length === 0 ? null : { label: "edit" },
      redo: redoStack.length === 0 ? null : { label: "edit" },
      sourceWarning: null,
    };
  }

  return {
    reset() {
      items = [{ kind: "clip", id: "c0", inSeconds: 0, outSeconds: 60 }];
      revision = 0;
      undoStack.length = 0;
      redoStack.length = 0;
    },
    get: () => view(),
    post: (body: { op: { kind: string }; expectedRevision: number }) => {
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
        return { status: 200 as const, body: view() };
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
      return { status: 200 as const, body: view() };
    },
  };
})();

function reply(body: unknown, status = 200) {
  return { ok: status < 400, status, json: async () => body } as Response;
}

function project() {
  return { schemaVersion: 1, id: "p1", name: "Demo", media: { assetPath: "take.mp4" } };
}

const words = [
  { text: "hello", start: 0, end: 0.4 },
  { text: "world", start: 0.45, end: 0.9 },
  { text: "again", start: 1.8, end: 2.2 },
];

describe("TranscriptEditor feedback", () => {
  afterEach(cleanup);

  it("renders a silence chip after the word it follows", () => {
    const transcript = {
      ...createTranscript(words),
      silences: [
        { afterWordId: "w0", seconds: 1 },
        { afterWordId: "w1", seconds: 2 },
      ],
    };
    render(<TranscriptEditor transcript={transcript} />);

    const first = screen.getByText("1 s silence");
    expect(first.className).toContain("transcript__silence");
    expect(first.getAttribute("aria-label")).toBe("1 second of silence");
    expect(screen.getByRole("option", { name: "hello" }).nextElementSibling).toBe(first);

    const second = screen.getByText("2 s silence");
    expect(second.getAttribute("aria-label")).toBe("2 seconds of silence");
    expect(screen.getByRole("option", { name: "world" }).nextElementSibling).toBe(second);
    expect(screen.getByRole("option", { name: "again" }).nextElementSibling).toBeNull();
  });

  describe("scroll-into-view", () => {
    let original: typeof Element.prototype.scrollIntoView;

    beforeEach(() => {
      original = Element.prototype.scrollIntoView;
      Element.prototype.scrollIntoView = vi.fn();
    });

    afterEach(() => {
      Element.prototype.scrollIntoView = original;
      cleanup();
    });

    it("calls scrollIntoView with block nearest when a word is selected", () => {
      render(<TranscriptEditor transcript={createTranscript(words)} />);

      fireEvent.click(screen.getByRole("option", { name: "world" }));

      expect(Element.prototype.scrollIntoView).toHaveBeenCalledWith({ block: "nearest" });
    });
  });
});

describe("Home edit feedback", () => {
  const texts = ["alpha", "bravo", "charlie", "delta", "echo", "foxtrot"];

  beforeEach(() => {
    cleanup();
    window.localStorage.clear();
    currentTexts = [...texts];
    fakeServer.reset();

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: unknown, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? "GET";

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
                  transcriptWords: texts.length,
                  hasMedia: true,
                  createdAt: new Date().toISOString(),
                  durationSeconds: 60,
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
        if (url.startsWith("/api/sequence/ops") && method === "POST") {
          const result = fakeServer.post(JSON.parse(String(init?.body)) as Parameters<typeof fakeServer.post>[0]);
          return reply(result.body, result.status);
        }
        if (url.startsWith("/api/sequence")) {
          return reply(fakeServer.get());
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
        if (url.startsWith("/api/media/probe")) {
          return reply({
            durationSeconds: 60,
            sizeBytes: 1024,
            streams: [{ kind: "video" }],
          });
        }
        if (url.startsWith("/api/jobs/")) {
          return reply({
            id: "job-1",
            kind: "transcribe",
            status: "done",
            createdAt: "2026-11-24T00:00:00.000Z",
            updatedAt: "2026-11-24T00:00:00.000Z",
            progress: 1,
            message: null,
            result: { words: texts.length },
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

  async function openEdit() {
    render(<Home />);
    await waitFor(() => expect(screen.getByRole("button", { name: "Open" })).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: "Open" }));
    await waitFor(() => expect(screen.getByRole("heading", { name: "Edit" })).toBeTruthy());
    await waitFor(() =>
      expect(
        Array.from(document.querySelectorAll<HTMLElement>('[role="option"][data-word-id]')).map(
          (button) => button.dataset.wordId,
        ),
      ).toEqual(texts.map((_text, index) => `w${index}`)),
    );
  }

  function word(id: string): HTMLElement {
    const option = Array.from(
      document.querySelectorAll<HTMLElement>('[role="option"][data-word-id]'),
    ).find((item) => item.dataset.wordId === id);
    if (option === undefined) {
      throw new Error(`missing word ${id}`);
    }
    return option;
  }

  function isRemoved(id: string): boolean {
    return word(id).dataset.removed === "true";
  }

  function selectRange(from: string, to: string) {
    fireEvent.click(word(from));
    fireEvent.click(word(to), { shiftKey: true });
  }

  it("moves the caret to the next kept word and reports the removal", async () => {
    await openEdit();
    selectRange("w1", "w2");
    const listbox = screen.getByRole("listbox", { name: "Transcript" });
    listbox.focus();
    fireEvent.keyDown(listbox, { key: "Delete" });

    await waitFor(() => expect(isRemoved("w1")).toBe(true));
    await waitFor(() => expect(isRemoved("w2")).toBe(true));
    expect(listbox.getAttribute("aria-activedescendant")).toBe("transcript-word-w3");
    expect(screen.getByRole("status").textContent).toContain("Removed 2 words");
  });

  it("reports a single removed word", async () => {
    await openEdit();
    fireEvent.click(word("w1"));
    const listbox = screen.getByRole("listbox", { name: "Transcript" });
    listbox.focus();
    fireEvent.keyDown(listbox, { key: "Delete" });

    await waitFor(() => expect(isRemoved("w1")).toBe(true));
    expect(screen.getByRole("status").textContent).toContain("Removed 1 word");
  });

  it("falls back to the previous kept word when none follows", async () => {
    await openEdit();
    selectRange("w4", "w5");
    const listbox = screen.getByRole("listbox", { name: "Transcript" });
    listbox.focus();
    fireEvent.keyDown(listbox, { key: "Delete" });

    await waitFor(() =>
      expect(listbox.getAttribute("aria-activedescendant")).toBe("transcript-word-w3"),
    );
  });

  it("selects match 1 on input and moves with Enter, Shift+Enter, and Next", async () => {
    currentTexts = ["alpha", "echo", "bravo", "echo", "charlie", "echo"];
    await openEdit();
    const find = screen.getByPlaceholderText("Find in Transcript…");

    fireEvent.change(find, { target: { value: "echo" } });
    expect(screen.getByText("1 of 3")).toBeTruthy();
    expect(word("w1").dataset.selected).toBe("true");

    fireEvent.click(screen.getByRole("button", { name: "Next match" }));
    expect(screen.getByText("2 of 3")).toBeTruthy();
    expect(word("w3").dataset.selected).toBe("true");

    fireEvent.keyDown(find, { key: "Enter" });
    expect(screen.getByText("3 of 3")).toBeTruthy();
    expect(word("w5").dataset.selected).toBe("true");

    fireEvent.keyDown(find, { key: "Enter", shiftKey: true });
    expect(screen.getByText("2 of 3")).toBeTruthy();
    expect(word("w3").dataset.selected).toBe("true");

    fireEvent.click(screen.getByRole("button", { name: "Previous match" }));
    expect(screen.getByText("1 of 3")).toBeTruthy();
    expect(word("w1").dataset.selected).toBe("true");
  });
});
