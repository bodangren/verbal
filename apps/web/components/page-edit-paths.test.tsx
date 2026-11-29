// @vitest-environment jsdom
// Shortcuts found on the current page:
// - Ctrl+Z and Cmd+Z undo, except inside a text field (index.tsx handleShortcut).
// - Ctrl+Shift+Z, Cmd+Shift+Z, Ctrl+Y and Cmd+Y redo in the same handler.
// - Delete and Backspace delete the selection on the transcript region (TranscriptEditor).
// Escape and teleprompter keys live in child components outside these edit paths.
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SequenceView } from "@verbal/core/project-db";
import { apply, project as projectSequence, type Operation, type SequenceState } from "@verbal/sequence";
import Home from "../pages/index";

const ROOT = "/projects/demo";

/** An in-memory stand-in for the sequence routes, built on the real pipeline. */
let currentTexts: string[] = [];

const fakeServer = (() => {
  let items: SequenceState["items"] = [];
  let revision = 0;
  const undoStack: SequenceState["items"][] = [];
  const redoStack: SequenceState["items"][] = [];

  function words() {
    return currentTexts.map((text, index) => ({ id: `w${index}`, text, start: index, end: index + 0.4 }));
  }

  function state(): SequenceState {
    return {
      sequenceId: "seq-1",
      sourceId: "src-1",
      sourceDurationSeconds: 60,
      items: items.map((item) => ({ ...item })),
      paragraphBreaks: [],
    };
  }

  function view(): SequenceView & { sourceWarning: null } {
    const current = state();
    return {
      sequenceId: current.sequenceId,
      sourceId: current.sourceId,
      revision,
      items: current.items,
      paragraphBreaks: [],
      projection: projectSequence(current, words()),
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
    post(body: { op: Operation; expectedRevision: number }) {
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
      undoStack.push(items);
      redoStack.length = 0;
      const out = apply(state(), body.op, `page-test-${revision}`);
      if (!out.ok) {
        undoStack.pop();
        return { status: 422 as const, body: { code: out.code, message: out.message } };
      }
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

describe("Home edit paths", () => {
  let texts: string[];

  beforeEach(() => {
    cleanup();
    window.localStorage.clear();
    texts = ["alpha", "bravo", "charlie", "delta", "echo", "foxtrot"];
    currentTexts = texts;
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
    await waitFor(() => expect(wordIds()).toEqual(texts.map((_text, index) => `w${index}`)));
  }

  function wordButtons(): HTMLElement[] {
    return Array.from(document.querySelectorAll<HTMLElement>('[role="option"][data-word-id]'));
  }

  function wordIds(): string[] {
    return wordButtons().map((button) => button.dataset.wordId ?? "");
  }

  function word(id: string): HTMLElement {
    const option = wordButtons().find((item) => item.dataset.wordId === id);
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

  function selectedWordIds(): string[] {
    return wordButtons()
      .filter((option) => option.getAttribute("aria-selected") === "true")
      .map((option) => option.dataset.wordId ?? "");
  }

  async function selectFromHome() {
    await openEdit();
    const listbox = screen.getByRole("listbox", { name: "Transcript" });
    listbox.focus();
    fireEvent.keyDown(listbox, { key: "Home" });
    for (let step = 0; step < 5; step += 1) {
      fireEvent.keyDown(listbox, { key: "ArrowRight", shiftKey: true });
    }
    return listbox;
  }

  it("keeps a keyboard range across five Shift+ArrowRight presses", async () => {
    await selectFromHome();

    expect(selectedWordIds()).toEqual(["w0", "w1", "w2", "w3", "w4", "w5"]);
    expect(screen.getByRole("button", { name: "Delete" }).hasAttribute("disabled")).toBe(false);
  });

  it("shrinks a keyboard range with four Shift+ArrowLeft presses", async () => {
    const listbox = await selectFromHome();
    for (let step = 0; step < 4; step += 1) {
      fireEvent.keyDown(listbox, { key: "ArrowLeft", shiftKey: true });
    }

    expect(selectedWordIds()).toEqual(["w0", "w1"]);
  });

  it("deletes a keyboard-built range and restores it with Ctrl+Z", async () => {
    const listbox = await selectFromHome();
    fireEvent.keyDown(listbox, { key: "Delete" });

    for (const id of ["w0", "w1", "w2", "w3", "w4", "w5"]) {
      await waitFor(() => expect(isRemoved(id)).toBe(true));
    }
    expect(screen.getByRole("status").textContent).toContain("Removed 6 words");

    fireEvent.keyDown(window, { key: "z", ctrlKey: true });
    for (const id of ["w0", "w1", "w2", "w3", "w4", "w5"]) {
      await waitFor(() => expect(isRemoved(id)).toBe(false));
    }
  });

  it("deletes a selected range and restores it with Ctrl+Z", async () => {
    await openEdit();
    selectRange("w1", "w2");
    expect(word("w1").dataset.selected).toBe("true");
    expect(word("w2").dataset.selected).toBe("true");

    const listbox = screen.getByRole("listbox", { name: "Transcript" });
    listbox.focus();
    fireEvent.keyDown(listbox, { key: "Delete" });

    await waitFor(() => expect(isRemoved("w1")).toBe(true));
    expect(isRemoved("w2")).toBe(true);
    expect(isRemoved("w0")).toBe(false);
    // The caret moves to the next kept word after the removed range.
    expect(listbox.getAttribute("aria-activedescendant")).toBe("transcript-word-w3");
    expect(screen.getByRole("status").textContent).toContain("Removed 2 words");

    fireEvent.keyDown(window, { key: "z", ctrlKey: true });
    await waitFor(() => expect(isRemoved("w1")).toBe(false));
    expect(isRemoved("w2")).toBe(false);
  });

  it("moves a selected block forward and back", async () => {
    await openEdit();
    selectRange("w1", "w2");

    fireEvent.click(screen.getByRole("button", { name: "Move Forward" }));
    await waitFor(() => expect(wordIds()).toEqual(["w0", "w3", "w4", "w1", "w2", "w5"]));
    // The selection follows its word keys after the acknowledgement, in the
    // render after the new order; wait for it before the next click, or the
    // next move acts on a selection that has not followed yet.
    await waitFor(() => {
      expect(word("w1").dataset.selected).toBe("true");
      expect(word("w2").dataset.selected).toBe("true");
    });

    fireEvent.click(screen.getByRole("button", { name: "Move Back" }));
    await waitFor(() => expect(wordIds()).toEqual(["w0", "w1", "w2", "w3", "w4", "w5"]));
  });

  it("inserts silence, reports it, and shows it in the transcript", async () => {
    await openEdit();
    fireEvent.click(word("w1"));
    fireEvent.change(screen.getByLabelText("Silence (s)"), { target: { value: "2" } });

    fireEvent.click(screen.getByRole("button", { name: "Insert Silence" }));
    await waitFor(() =>
      expect(screen.getByRole("status").textContent).toBe("Inserted 2s of silence"),
    );

    // The saved view carries the silence after w1; no Save button remains.
    await waitFor(() =>
      expect(screen.getByLabelText("2 seconds of silence").textContent).toContain("2 s silence"),
    );
  });

  it("counts search matches and selects a match with Next", async () => {
    texts = ["alpha", "echo", "bravo", "echo", "charlie", "echo"];
    currentTexts = texts;
    await openEdit();
    const find = screen.getByPlaceholderText("Find in Transcript…");

    fireEvent.change(find, { target: { value: "echo" } });
    expect(screen.getByText("1 of 3")).toBeTruthy();
    expect(word("w1").dataset.match).toBe("true");
    expect(word("w3").dataset.match).toBe("true");
    expect(word("w5").dataset.match).toBe("true");
    // Match 1 is selected as soon as a query is typed.
    expect(word("w1").dataset.selected).toBe("true");

    fireEvent.click(screen.getByRole("button", { name: "Next match" }));
    expect(screen.getByText("2 of 3")).toBeTruthy();
    expect(word("w3").dataset.selected).toBe("true");
    expect(word("w1").hasAttribute("data-selected")).toBe(false);

    // Enter in the search field moves to the next match.
    fireEvent.keyDown(find, { key: "Enter" });
    expect(screen.getByText("3 of 3")).toBeTruthy();
    expect(word("w5").dataset.selected).toBe("true");

    fireEvent.click(screen.getByRole("button", { name: "Previous match" }));
    expect(screen.getByText("2 of 3")).toBeTruthy();
    expect(word("w3").dataset.selected).toBe("true");
  });

  it("applies every current keyboard shortcut", async () => {
    await openEdit();

    fireEvent.click(word("w1"));
    fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(isRemoved("w1")).toBe(true));

    fireEvent.keyDown(window, { key: "z", ctrlKey: true });
    await waitFor(() => expect(isRemoved("w1")).toBe(false));
    fireEvent.keyDown(window, { key: "y", ctrlKey: true });
    await waitFor(() => expect(isRemoved("w1")).toBe(true));
    fireEvent.keyDown(window, { key: "z", ctrlKey: true });
    await waitFor(() => expect(isRemoved("w1")).toBe(false));
    fireEvent.keyDown(window, { key: "Z", ctrlKey: true, shiftKey: true });
    await waitFor(() => expect(isRemoved("w1")).toBe(true));
    fireEvent.keyDown(window, { key: "z", metaKey: true });
    await waitFor(() => expect(isRemoved("w1")).toBe(false));

    fireEvent.click(word("w2"));
    fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(isRemoved("w2")).toBe(true));
    const find = screen.getByPlaceholderText("Find in Transcript…");
    fireEvent.keyDown(find, { key: "z", ctrlKey: true });
    expect(isRemoved("w2")).toBe(true);

    fireEvent.click(word("w3"));
    const region = screen.getByRole("listbox", { name: "Transcript" });
    region.focus();
    fireEvent.keyDown(region, { key: "Delete" });
    await waitFor(() => expect(isRemoved("w3")).toBe(true));

    fireEvent.keyDown(window, { key: "z", ctrlKey: true });
    await waitFor(() => expect(isRemoved("w3")).toBe(false));
    fireEvent.click(word("w4"));
    region.focus();
    fireEvent.keyDown(region, { key: "Backspace" });
    await waitFor(() => expect(isRemoved("w4")).toBe(true));
  });
});
