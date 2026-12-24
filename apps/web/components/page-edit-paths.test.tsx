// @vitest-environment jsdom
// Shortcuts found on the current page:
// - Ctrl+Z and Cmd+Z undo, except inside a text field (index.tsx handleShortcut).
// - Ctrl+Shift+Z, Cmd+Shift+Z, Ctrl+Y and Cmd+Y redo in the same handler.
// - Delete and Backspace delete the selection on the transcript region (TranscriptEditor).
// Escape and teleprompter keys live in child components outside these edit paths.
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SequenceView } from "@verbal/core/project-db";
import type { CleanupProposal } from "@verbal/cleanup";
import { apply, project as projectSequence, type Operation, type SequenceState } from "@verbal/sequence";
import Home from "../pages/index";

const ROOT = "/projects/demo";

/** An in-memory stand-in for the sequence routes, built on the real pipeline. */
let currentTexts: string[] = [];
let currentProposals: CleanupProposal[] = [];
/** Every operation request the page posted, in order. */
let postedBodies: { op: Record<string, unknown>; expectedRevision: number }[] = [];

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
      history: [],
      sourceWarning: null,
    };
  }

  return {
    reset(initial?: SequenceState["items"]) {
      items = initial ?? [{ kind: "clip", id: "c0", inSeconds: 0, outSeconds: 60 }];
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
    currentProposals = [];
    postedBodies = [];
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
          const posted = JSON.parse(String(init?.body)) as Parameters<typeof fakeServer.post>[0];
          postedBodies.push(posted as unknown as (typeof postedBodies)[number]);
          const result = fakeServer.post(posted);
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
          return reply({
            sequenceId: "seq-1",
            revision: fakeServer.get().revision,
            transcriptVersion: 1,
            proposals: currentProposals,
            audioFixes: [],
          });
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

  it("follows the listbox caret, keyboard range and search without moving focus", async () => {
    await openEdit();
    const listbox = screen.getByRole("listbox", { name: "Transcript" });
    const selection = () => screen.getByRole("region", { name: "Selection" }).textContent;
    listbox.focus();
    fireEvent.keyDown(listbox, { key: "ArrowRight" });
    expect(selection()).toContain("bravo");
    expect(selection()).toContain("00:00:01.00");
    fireEvent.keyDown(listbox, { key: "ArrowRight", shiftKey: true });
    expect(selection()).toContain("2 words");
    expect(selection()).toContain("00:00:01.40");
    fireEvent.keyDown(listbox, { key: "Escape" });
    expect(selection()).toContain("charlie");
    expect(document.activeElement).toBe(listbox);
    const search = screen.getByLabelText("Find in Transcript");
    search.focus();
    fireEvent.change(search, { target: { value: "echo" } });
    expect(selection()).toContain("1 word");
    expect(selection()).toContain("00:00:04.00");
    expect(document.activeElement).toBe(search);
  });

  it("shows the acknowledged cuts, preserves the editor and updates totals on undo and redo", async () => {
    await openEdit();
    const listbox = screen.getByRole("listbox", { name: "Transcript" });
    const summary = () => screen.getByRole("region", { name: "Edit summary" }).textContent;
    expect(summary()).toContain("00:01:00.00");
    let acknowledge!: () => void;
    const ack = new Promise<void>((resolve) => { acknowledge = resolve; });
    const fetch = globalThis.fetch;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const response = await fetch(input, init);
      if (String(input).startsWith("/api/sequence/ops")) await ack;
      return response;
    });
    selectRange("w1", "w2");
    fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(fakeServer.get().revision).toBe(1));
    expect(summary()).toContain("0 Cuts");
    acknowledge();
    await waitFor(() => expect(summary()).toContain("1 Cut"));
    // Source boundaries are 0.45 and 2.45, including the cut handles.
    expect(summary()).toMatch(/Removed.*00:00:02\.00/);
    expect(summary()).toMatch(/Kept.*00:00:58\.00/);
    expect(screen.getByRole("region", { name: "Selection" }).textContent).toContain("delta");
    expect(screen.getByRole("listbox", { name: "Transcript" })).toBe(listbox);
    fireEvent.keyDown(window, { key: "z", ctrlKey: true });
    await waitFor(() => expect(summary()).toContain("0 Cuts"));
    expect(summary()).toContain("00:01:00.00");
    fireEvent.keyDown(window, { key: "y", ctrlKey: true });
    await waitFor(() => expect(summary()).toContain("00:00:58.00"));
    cleanup();
    await openEdit();
    expect(summary()).toContain("1 Cut");
    expect(summary()).toContain("00:00:58.00");
  });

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

  describe("cleanup rows (F2)", () => {
    const FILLERS = ["so", "um", "today", "um", "end", "now"];

    function stubMedia(): ReturnType<typeof vi.fn> {
      const times = new WeakMap<HTMLMediaElement, number>();
      Object.defineProperty(HTMLMediaElement.prototype, "currentTime", {
        configurable: true,
        get(this: HTMLMediaElement) {
          return times.get(this) ?? 0;
        },
        set(this: HTMLMediaElement, value: number) {
          times.set(this, value);
        },
      });
      Object.defineProperty(HTMLMediaElement.prototype, "play", {
        configurable: true,
        value: () => Promise.resolve(),
      });
      Object.defineProperty(HTMLMediaElement.prototype, "pause", {
        configurable: true,
        value: () => undefined,
      });
      const scroll = vi.fn();
      Element.prototype.scrollIntoView = scroll as unknown as typeof Element.prototype.scrollIntoView;
      return scroll;
    }

    function filler(id: string, fromIndex: number, toIndex: number): CleanupProposal {
      return {
        id,
        category: "filler",
        fromIndex,
        toIndex,
        confidence: 0.95,
        reason: "filler word",
        cover: "punch-in",
      };
    }

    function stutter(id: string, fromIndex: number, toIndex: number): CleanupProposal {
      return { ...filler(id, fromIndex, toIndex), category: "stutter" };
    }

    function selectedTexts(): string[] {
      return wordButtons()
        .filter((option) => option.getAttribute("aria-selected") === "true")
        .map((option) => option.textContent ?? "");
    }

    async function openReview(label: string) {
      fireEvent.click(await screen.findByRole("button", { name: new RegExp(`^review ${label}$`, "i") }));
    }

    function rowOf(name: string): HTMLElement {
      return screen.getByRole("checkbox", { name }).closest("li") as HTMLElement;
    }

    function player(): HTMLVideoElement {
      const video = document.querySelector("video");
      if (video === null) throw new Error("no player");
      return video;
    }

    const GENERATED_ITEMS = (): SequenceState["items"] => [
      { kind: "clip", id: "c0", inSeconds: 0, outSeconds: 2.5 },
      {
        kind: "generated",
        id: "g1",
        assetId: "a".repeat(64),
        assetDurationSeconds: 5,
        inSeconds: 0,
        outSeconds: 5,
        punchInId: "p-1",
        words: [
          { id: "g1:w1", text: "like", start: 0.5, end: 0.9 },
          { id: "g1:w2", text: "well", start: 1, end: 1.4 },
        ],
        text: "like well",
        cover: "auto",
        coverSourceSeconds: 2,
      },
      { kind: "clip", id: "c1", inSeconds: 2.5, outSeconds: 60 },
    ];

    async function openWith(items?: SequenceState["items"]) {
      currentTexts = FILLERS;
      texts = FILLERS;
      fakeServer.reset(items);
      render(<Home />);
      await waitFor(() => expect(screen.getByRole("button", { name: "Open" })).toBeTruthy());
      fireEvent.click(screen.getByRole("button", { name: "Open" }));
      await waitFor(() => expect(screen.getByRole("heading", { name: "Edit" })).toBeTruthy());
      await waitFor(() => expect(wordButtons().length).toBeGreaterThan(0));
    }

    it("selects the words of a clicked row, scrolls to them and seeks the player", async () => {
      const scroll = stubMedia();
      currentProposals = [filler("p1", 1, 1), filler("p2", 3, 3)];
      await openWith();
      await openReview("Filler Words");

      fireEvent.click(within(rowOf("Remove “um” at 0:03")).getByText("um"));

      await waitFor(() => expect(selectedWordIds()).toEqual(["w3"]));
      expect(player().currentTime).toBe(3);
      expect(
        scroll.mock.contexts.some((element) => (element as HTMLElement).dataset?.wordId === "w3"),
      ).toBe(true);
      expect(fakeServer.get().revision).toBe(0);
    });

    it("selects every word of a multi-word proposal and seeks to its first word", async () => {
      stubMedia();
      currentProposals = [stutter("p1", 2, 3)];
      await openWith();
      await openReview("Stutters");

      fireEvent.click(within(rowOf("Remove “today um” at 0:02")).getByText("today um"));

      await waitFor(() => expect(selectedWordIds()).toEqual(["w2", "w3"]));
      expect(player().currentTime).toBe(2);
    });

    it("maps the proposals past generated words to the recorded occurrences", async () => {
      stubMedia();
      currentProposals = [filler("p1", 1, 1), filler("p2", 3, 3)];
      await openWith(GENERATED_ITEMS());
      await openReview("Filler Words");

      fireEvent.click(within(rowOf("Remove “um” at 0:03")).getByText("um"));

      await waitFor(() => expect(selectedWordIds()).toEqual(["w3"]));
      expect(selectedTexts()).toEqual(["um"]);
      expect(player().currentTime).toBe(3);
    });

    it("keeps generated words inside a selected range but leaves them out of the cut", async () => {
      stubMedia();
      currentProposals = [stutter("p3", 2, 3)];
      await openWith(GENERATED_ITEMS());
      await openReview("Stutters");

      fireEvent.click(within(rowOf("Remove “today um” at 0:02")).getByText("today um"));

      await waitFor(() => expect(selectedTexts()).toEqual(["today", "like", "well", "um"]));
      expect(player().currentTime).toBe(2);

      currentProposals = [];
      fireEvent.click(screen.getByRole("checkbox", { name: "Remove “today um” at 0:02" }));
      fireEvent.click(screen.getByRole("button", { name: "Remove 2" }));

      await waitFor(() => expect(postedBodies).toHaveLength(1));
      expect(postedBodies[0]?.op).toMatchObject({
        kind: "cut",
        cleanup: { transcriptVersion: 1, proposalIds: ["p3"] },
      });
      expect(postedBodies[0]?.op["targets"]).toEqual([
        { itemId: "c0", inSeconds: 1.45, outSeconds: 2.45 },
        { itemId: "c1", inSeconds: 2.5, outSeconds: 3.45 },
      ]);
      await waitFor(() =>
        expect(screen.getByRole("status").textContent).toContain("Removed 2 words"),
      );
      expect(fakeServer.get().items.some((item) => item.kind === "generated")).toBe(true);
    });

    it("offers no row for a proposal with an unmapped or removed member", async () => {
      stubMedia();
      currentProposals = [filler("p1", 1, 1), filler("p2", 3, 3), filler("p9", 99, 99)];
      await openWith();
      await screen.findByRole("heading", { name: "Filler Words · 2 Found" });

      // The word of p2 is removed locally; the next read still names it.
      fireEvent.click(word("w3"));
      fireEvent.keyDown(screen.getByRole("listbox", { name: "Transcript" }), { key: "Delete" });
      await waitFor(() => expect(isRemoved("w3")).toBe(true));

      await screen.findByRole("heading", { name: "Filler Words · 1 Found" });
      await openReview("Filler Words");
      expect(screen.getByRole("checkbox", { name: "Remove “um” at 0:01" })).toBeTruthy();
      expect(screen.queryByRole("checkbox", { name: "Remove “um” at 0:03" })).toBeNull();
    });
  });
});
