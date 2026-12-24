// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ProjectDocument, TranscriptDocument } from "@verbal/core/browser";
import type { PreviewPlan } from "@verbal/compose";
import { useLayoutEffect } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { JobProvider } from "../hooks/use-job";
import { DeliverWorkspace } from "./DeliverWorkspace";

/**
 * The Replace confirm of the Deliver panel (S8c), on the real
 * `DeliverWorkspace` and the real `api-client`, with a stubbed network.
 *
 * The stub answers the real 409 body `{code, error, token, outputPath}`.
 */

const ROOT = "/p";
const VERSION = "a".repeat(64);
const TOKEN_ONE = "tok-1";
const TOKEN_TWO = "tok-2";
const CONFIRM_TITLE = "Replace existing file?";
const REPLACE_BUTTON = "Replace";
const KEEP_BUTTON = "Keep existing";
const SERVER_REFUSAL =
  "A file is at the output path. Choose a different name, or confirm that you want to replace it.";

const SCENE = {
  id: "t1",
  anchor: { kind: "words", sourceId: "", transcriptVersion: 0, startWordId: "w0", endWordId: "w2" },
  visual: "talk",
  layer: "full-frame",
};

const PLAN: PreviewPlan = {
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

const POINTER = {
  sourceId: "src_aaa",
  sequenceId: "seq_aaa",
  revision: 1,
  transcriptVersion: 2,
  scriptRevision: "rev-1",
  previewIdentity: "a".repeat(64),
  createdAt: "2026-12-23T00:00:00.000Z",
};

const TRANSCRIPT = { words: [], removedWordIds: [] } as unknown as TranscriptDocument;
const PROJECT = { id: "p1", name: "Demo" } as ProjectDocument;
const OTHER_PROJECT = { id: "p2", name: "Other" } as ProjectDocument;

type Answer = { status: number; body: unknown } | "pending";

function reply(status: number, body: unknown): Response {
  return {
    ok: status < 400,
    status,
    json: async () => body,
  } as Response;
}

/** The real 409 body of a replacement refusal. */
function destinationExists(outputPath: string, token: string): Answer {
  return {
    status: 409,
    body: { code: "destination-exists", error: SERVER_REFUSAL, token, outputPath },
  };
}

function exportJob(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "job-1",
    kind: "export",
    status: "queued",
    createdAt: "2026-12-23T00:00:00.000Z",
    updatedAt: "2026-12-23T00:00:00.000Z",
    progress: 0,
    message: null,
    result: null,
    error: null,
    ...overrides,
  };
}

/** The exact text of the confirm body for one file name. */
function confirmBody(name: string): string {
  return `${name} already exists. Replace overwrites the file on disk.`;
}

let exportAnswers: Answer[];
let exportBodies: Record<string, unknown>[];
let pendingExport: ((answer: Response) => void) | null;
let jobReads: number;

beforeEach(() => {
  exportAnswers = [];
  exportBodies = [];
  pendingExport = null;
  jobReads = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: unknown, init?: RequestInit): Promise<Response> => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (method === "GET" && url.startsWith("/api/storyboard?")) {
        return reply(200, {
          document: { schemaVersion: 1, scenes: [SCENE] },
          version: VERSION,
        });
      }
      if (method === "GET" && url.startsWith("/api/preview/pointer")) {
        return reply(200, POINTER);
      }
      if (method === "POST" && url === "/api/storyboard/preview") {
        return reply(200, PLAN);
      }
      if (method === "POST" && url === "/api/storyboard/export") {
        exportBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        const answer = exportAnswers.shift();
        if (answer === "pending") {
          return new Promise<Response>((resolve) => {
            pendingExport = resolve;
          });
        }
        return reply(answer?.status ?? 202, answer?.body ?? exportJob());
      }
      if (method === "GET" && url.startsWith("/api/jobs/")) {
        jobReads += 1;
        return reply(
          200,
          exportJob({
            status: "done",
            progress: 1,
            result: { outputPath: "/p/exports/talk.mp4" },
          }),
        );
      }
      throw new Error(`unexpected request: ${method} ${url}`);
    }),
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

/** The status line of the app: what a screen reader hears. */
const setMessage = vi.fn();

function deliver(props: { root: string; project: ProjectDocument | null }) {
  return (
    <DeliverWorkspace
      active
      root={props.root}
      project={props.project}
      transcript={TRANSCRIPT}
      sequenceId="seq-1"
      revision={3}
      sourceWarning={null}
      paneError={null}
      onDismissPaneError={vi.fn()}
      guard={async (run: () => Promise<void>) => {
        await run();
      }}
      setMessage={setMessage}
      setError={vi.fn()}
      onGoToIngest={vi.fn()}
      onTranscribe={vi.fn()}
    />
  );
}

function renderDeliver() {
  const view = render(<JobProvider>{deliver({ root: ROOT, project: PROJECT })}</JobProvider>);
  return {
    ...view,
    showProject(root: string, project: ProjectDocument | null) {
      view.rerender(<JobProvider>{deliver({ root, project })}</JobProvider>);
    },
  };
}

function exportButton(): HTMLButtonElement {
  return screen.getByRole("button", { name: "Export Video" }) as HTMLButtonElement;
}

function exportPanel(): HTMLElement {
  return screen.getByRole("region", { name: "Export" });
}

function outputFileInput(): HTMLInputElement {
  return screen.getByLabelText(/Output File/) as HTMLInputElement;
}

async function waitForExportEnabled(): Promise<void> {
  await waitFor(() => expect(exportButton().disabled).toBe(false));
}

/** Sets the form path, clicks Export and waits for the Replace confirm. */
async function openConfirm(outputPath = "/p/exports/talk.mov"): Promise<HTMLElement> {
  await waitForExportEnabled();
  fireEvent.change(outputFileInput(), { target: { value: outputPath } });
  fireEvent.click(exportButton());
  return screen.findByRole("dialog", { name: CONFIRM_TITLE });
}

function requestedBody(index: number): Record<string, unknown> {
  const body = exportBodies[index];
  if (body === undefined) {
    throw new Error(`no export request ${index + 1} was sent`);
  }
  return body;
}

/** The second request is the first one, unchanged, plus its token. */
function expectSecondRequest(token: string): void {
  expect(exportBodies).toHaveLength(2);
  expect(requestedBody(1)).toEqual({ ...requestedBody(0), replaceToken: token });
}

async function expectCancelSendsNothing(cancel: (dialog: HTMLElement) => void): Promise<void> {
  exportAnswers = [destinationExists("/p/exports/talk.mp4", TOKEN_ONE)];
  renderDeliver();
  const dialog = await openConfirm();

  cancel(dialog);

  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(exportBodies).toHaveLength(1);
  expect(outputFileInput().value).toBe("/p/exports/talk.mov");
}

describe("Replace confirm", () => {
  it("names the file in the 409 answer, not the name in the form", async () => {
    exportAnswers = [destinationExists("/p/exports/talk.mp4", TOKEN_ONE)];
    renderDeliver();

    const dialog = await openConfirm("/p/exports/talk.mov");

    expect(within(dialog).getByText(confirmBody("talk.mp4"))).toBeTruthy();
    expect(within(dialog).getByRole("button", { name: REPLACE_BUTTON })).toBeTruthy();
    expect(within(dialog).getByRole("button", { name: KEEP_BUTTON })).toBeTruthy();
    expect(within(dialog).getByRole("button", { name: "Close" })).toBeTruthy();
    expect(within(exportPanel()).queryByRole("alert")).toBeNull();
    expect(dialog.textContent?.toLowerCase()).not.toContain("export");
    expect(outputFileInput().value).toBe("/p/exports/talk.mov");
  });

  it("shows the complete Linux filename when it contains a backslash", async () => {
    const filename = "Session 1\\take.mp4";
    const outputPath = `/p/exports/${filename}`;
    exportAnswers = [destinationExists(outputPath, TOKEN_ONE)];
    renderDeliver();

    const dialog = await openConfirm(outputPath);

    expect(within(dialog).getByText(confirmBody(filename), { exact: true })).toBeTruthy();
  });

  it("posts the same request with the token when Replace is clicked", async () => {
    exportAnswers = [
      destinationExists("/p/exports/talk.mp4", TOKEN_ONE),
      { status: 202, body: exportJob() },
    ];
    renderDeliver();
    const dialog = await openConfirm();

    fireEvent.click(within(dialog).getByRole("button", { name: REPLACE_BUTTON }));

    await waitFor(() => expect(exportBodies).toHaveLength(2));
    expectSecondRequest(TOKEN_ONE);
  });

  it("sends one request when Replace is clicked twice", async () => {
    exportAnswers = [destinationExists("/p/exports/talk.mp4", TOKEN_ONE), "pending"];
    renderDeliver();
    const dialog = await openConfirm();
    const replace = within(dialog).getByRole("button", { name: REPLACE_BUTTON }) as HTMLButtonElement;

    fireEvent.click(replace);
    // A second click of a double click reaches the handler only while the
    // button still offers itself; a closed dialog or a disabled button does not.
    if (replace.isConnected && !replace.disabled) {
      fireEvent.click(replace);
    }

    expect(exportBodies).toHaveLength(2);
    const resolve = pendingExport;
    expect(resolve).not.toBeNull();
    resolve?.(reply(202, exportJob()));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(exportBodies).toHaveLength(2);
  });

  it("keeps the form and sends nothing when Keep existing is clicked", async () => {
    await expectCancelSendsNothing((dialog) => {
      fireEvent.click(within(dialog).getByRole("button", { name: KEEP_BUTTON }));
    });
  });

  it("keeps the form and sends nothing on Escape", async () => {
    await expectCancelSendsNothing(() => {
      fireEvent.keyDown(window, { key: "Escape" });
    });
  });

  it("keeps the form and sends nothing when the close button is clicked", async () => {
    await expectCancelSendsNothing((dialog) => {
      fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
    });
  });

  it("closes the confirm and sends nothing when the project changes", async () => {
    exportAnswers = [destinationExists("/p/exports/talk.mp4", TOKEN_ONE)];
    const view = renderDeliver();
    await openConfirm();

    view.showProject("/other", OTHER_PROJECT);

    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(exportBodies).toHaveLength(1);
  });

  it("shows the confirm again with the new token after a second 409", async () => {
    exportAnswers = [
      destinationExists("/p/exports/talk.mp4", TOKEN_ONE),
      destinationExists("/p/exports/talk.mp4", TOKEN_TWO),
      { status: 202, body: exportJob() },
    ];
    renderDeliver();
    const dialog = await openConfirm();

    fireEvent.click(within(dialog).getByRole("button", { name: REPLACE_BUTTON }));
    await waitFor(() => expect(exportBodies).toHaveLength(2));

    const again = await screen.findByRole("dialog", { name: CONFIRM_TITLE });
    fireEvent.click(within(again).getByRole("button", { name: REPLACE_BUTTON }));

    await waitFor(() => expect(exportBodies).toHaveLength(3));
    expect(requestedBody(2)).toEqual({ ...requestedBody(0), replaceToken: TOKEN_TWO });
  });

  it("sends the snapshot of the first request when the form changed under the confirm", async () => {
    exportAnswers = [
      destinationExists("/p/exports/talk.mp4", TOKEN_ONE),
      { status: 202, body: exportJob() },
    ];
    renderDeliver();
    const dialog = await openConfirm();

    fireEvent.change(screen.getByLabelText("Title"), { target: { value: "Changed" } });
    fireEvent.change(outputFileInput(), { target: { value: "/p/exports/other.mov" } });
    fireEvent.click(within(dialog).getByRole("button", { name: REPLACE_BUTTON }));

    await waitFor(() => expect(exportBodies).toHaveLength(2));
    expectSecondRequest(TOKEN_ONE);
  });

  it("follows the job after the Replace is accepted", async () => {
    exportAnswers = [
      destinationExists("/p/exports/talk.mp4", TOKEN_ONE),
      { status: 202, body: exportJob() },
    ];
    renderDeliver();
    const dialog = await openConfirm();

    fireEvent.click(within(dialog).getByRole("button", { name: REPLACE_BUTTON }));

    await waitFor(() => expect(screen.getByText(/Export finished/)).toBeTruthy());
    expect(jobReads).toBeGreaterThan(0);
    expect(outputFileInput().value).toBe("/p/exports/talk.mp4");
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("names the preview file from the 409 and keeps the context on Replace", async () => {
    exportAnswers = [
      destinationExists("/p/exports/preview-1a2b3c4d.mp4", TOKEN_ONE),
      { status: 202, body: exportJob() },
    ];
    renderDeliver();
    await waitFor(() => expect(screen.getByRole("group", { name: "Preview source" })).toBeTruthy());
    await waitFor(() => expect(screen.getByText("Plays 53.40s")).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: "Preview (synthetic voice)" }));
    await waitForExportEnabled();

    fireEvent.click(exportButton());

    const dialog = await screen.findByRole("dialog", { name: CONFIRM_TITLE });
    expect(within(dialog).getByText(confirmBody("preview-1a2b3c4d.mp4"))).toBeTruthy();
    expect(requestedBody(0).context).toMatchObject({
      kind: "preview",
      sequenceId: "seq_aaa",
      revision: 1,
    });

    fireEvent.click(within(dialog).getByRole("button", { name: REPLACE_BUTTON }));

    await waitFor(() => expect(exportBodies).toHaveLength(2));
    expectSecondRequest(TOKEN_ONE);
  });
});

describe("Replace confirm guards", () => {
  it("keeps the plain error for an uncoded 409 answer", async () => {
    exportAnswers = [{ status: 409, body: { error: "The destination is not writable." } }];
    renderDeliver();
    await waitForExportEnabled();

    fireEvent.click(exportButton());

    const alert = await within(exportPanel()).findByRole("alert");
    expect(
      within(alert).getByText("Something went wrong. Try again, or check the server log."),
    ).toBeTruthy();
    expect(within(alert).getByText("The destination is not writable.")).toBeTruthy();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("keeps the present error and shows no confirm for a source-changed 409", async () => {
    exportAnswers = [
      { status: 409, body: { code: "source-changed", error: "The source video changed." } },
    ];
    renderDeliver();
    await waitForExportEnabled();

    fireEvent.click(exportButton());

    const alert = await within(exportPanel()).findByRole("alert");
    expect(
      within(alert).getByText("Something went wrong. Try again, or check the server log."),
    ).toBeTruthy();
    expect(within(alert).getByText("The source video changed.")).toBeTruthy();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("keeps the present error and shows no confirm for a stale-context 409", async () => {
    exportAnswers = [
      { status: 409, body: { code: "stale-context", error: "The plan was read for another revision." } },
    ];
    renderDeliver();
    await waitForExportEnabled();

    fireEvent.click(exportButton());

    const alert = await within(exportPanel()).findByRole("alert");
    expect(
      within(alert).getByText("Something went wrong. Try again, or check the server log."),
    ).toBeTruthy();
    expect(within(alert).getByText("The plan was read for another revision.")).toBeTruthy();
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});

describe("Replace confirm focus", () => {
  it("moves focus to Keep existing on open and back to Export on Escape", async () => {
    exportAnswers = [destinationExists("/p/exports/talk.mp4", TOKEN_ONE)];
    renderDeliver();

    const dialog = await openConfirm();

    expect(document.activeElement).toBe(within(dialog).getByRole("button", { name: KEEP_BUTTON }));

    fireEvent.keyDown(window, { key: "Escape" });

    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(document.activeElement).toBe(exportButton());
  });

  it("returns focus to Export after Escape when it was disabled when the confirm opened", async () => {
    exportAnswers = [destinationExists("/p/exports/talk.mp4", TOKEN_ONE)];
    renderDeliver();
    await waitForExportEnabled();

    fireEvent.click(exportButton());
    // The button is disabled at the moment the confirm opens.
    fireEvent.change(screen.getByLabelText("Title"), { target: { value: "" } });
    await screen.findByRole("dialog", { name: CONFIRM_TITLE });
    expect(exportButton().disabled).toBe(true);

    fireEvent.change(screen.getByLabelText("Title"), { target: { value: "Demo" } });
    await waitForExportEnabled();

    fireEvent.keyDown(window, { key: "Escape" });

    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(document.activeElement).toBe(exportButton());
  });
});

/** Lets a late answer reach the panel. */
async function settle(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

/** The panel of the other project shows nothing of the export of the first one. */
function expectUntouchedOtherPanel(requests: number): void {
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(within(exportPanel()).queryByRole("alert")).toBeNull();
  expect(screen.queryByRole("progressbar")).toBeNull();
  expect(screen.queryByText(/Export finished/)).toBeNull();
  expect(exportBodies).toHaveLength(requests);
  expect(jobReads).toBe(0);
  expect(outputFileInput().value).toBe("/other/exports/Other.mp4");
}

const LATE_ANSWERS: [string, () => Response][] = [
  ["409", () => reply(409, (destinationExists("/p/exports/talk.mp4", TOKEN_TWO) as { body: unknown }).body)],
  ["error", () => reply(500, { error: "The disk is full." })],
  ["202", () => reply(202, exportJob())],
];

async function answerLate(answer: () => Response): Promise<void> {
  const resolve = pendingExport;
  expect(resolve).not.toBeNull();
  resolve?.(answer());
  await settle();
}

describe("Replace confirm one answer", () => {
  it("sends one request for two clicks on Replace before the next draw", async () => {
    exportAnswers = [destinationExists("/p/exports/talk.mp4", TOKEN_ONE), "pending", "pending"];
    renderDeliver();
    const dialog = await openConfirm();
    const replace = within(dialog).getByRole("button", { name: REPLACE_BUTTON });

    act(() => {
      replace.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      replace.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });

    expect(exportBodies).toHaveLength(2);
  });

  it("sends nothing for a Replace click that follows Keep existing before the next draw", async () => {
    exportAnswers = [destinationExists("/p/exports/talk.mp4", TOKEN_ONE)];
    renderDeliver();
    const dialog = await openConfirm();
    const keep = within(dialog).getByRole("button", { name: KEEP_BUTTON });
    const replace = within(dialog).getByRole("button", { name: REPLACE_BUTTON });

    act(() => {
      keep.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      replace.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });

    expect(exportBodies).toHaveLength(1);
  });
});

describe("Replace confirm after a project change", () => {
  it.each(LATE_ANSWERS)("drops a late %s of the first request", async (_name, answer) => {
    exportAnswers = ["pending"];
    const view = renderDeliver();
    await waitForExportEnabled();
    fireEvent.click(exportButton());

    view.showProject("/other", OTHER_PROJECT);
    await answerLate(answer);

    expectUntouchedOtherPanel(1);
  });

  it.each(LATE_ANSWERS)("drops a late %s of the request that Replace sent", async (_name, answer) => {
    exportAnswers = [destinationExists("/p/exports/talk.mp4", TOKEN_ONE), "pending"];
    const view = renderDeliver();
    const dialog = await openConfirm();
    fireEvent.click(within(dialog).getByRole("button", { name: REPLACE_BUTTON }));

    view.showProject("/other", OTHER_PROJECT);
    await answerLate(answer);

    expectUntouchedOtherPanel(2);
  });

  it("does not bring the confirm back when the first project opens again", async () => {
    exportAnswers = [destinationExists("/p/exports/talk.mp4", TOKEN_ONE)];
    const view = renderDeliver();
    await openConfirm();

    view.showProject("/other", OTHER_PROJECT);
    view.showProject(ROOT, PROJECT);
    await settle();

    expect(screen.queryByRole("dialog")).toBeNull();
    expect(exportBodies).toHaveLength(1);
  });

  it("follows an export clicked before the passive effects of the new project ran", async () => {
    exportAnswers = [destinationExists("/other/exports/Other.mp4", TOKEN_ONE)];
    // A sibling layout effect is the place of a click between the draw and the
    // passive effects.
    function ClickAfterDraw({ root }: { root: string }) {
      useLayoutEffect(() => {
        if (root !== ROOT) {
          exportButton().click();
        }
      }, [root]);
      return null;
    }
    const tree = (root: string, project: ProjectDocument) => (
      <JobProvider>
        {deliver({ root, project })}
        <ClickAfterDraw root={root} />
      </JobProvider>
    );
    const view = render(tree(ROOT, PROJECT));
    await waitForExportEnabled();

    // The same name keeps Export enabled on the first draw of the other project.
    view.rerender(tree("/other", { ...OTHER_PROJECT, name: PROJECT.name }));
    await settle();

    expect(exportBodies).toHaveLength(1);
    expect(requestedBody(0).root).toBe("/other");
    expect(requestedBody(0).outputPath).toBe("/other/exports/Demo.mp4");
    expect(screen.queryByRole("dialog", { name: CONFIRM_TITLE })).not.toBeNull();
  });
});

/** Clicks Export between the draw of another project and its passive effects. */
function ClickAfterDraw({ root }: { root: string }) {
  useLayoutEffect(() => {
    if (root !== ROOT) {
      exportButton().click();
    }
  }, [root]);
  return null;
}

function switchAndClick(root: string, project: ProjectDocument) {
  const tree = (nextRoot: string, nextProject: ProjectDocument) => (
    <JobProvider>
      {deliver({ root: nextRoot, project: nextProject })}
      <ClickAfterDraw root={nextRoot} />
    </JobProvider>
  );
  const view = render(tree(ROOT, PROJECT));
  return { switch: () => view.rerender(tree(root, project)) };
}

describe("Export on the first draw of another project", () => {
  beforeEach(() => {
    // A refusal keeps the request from starting a job.
    exportAnswers = [{ status: 409, body: { error: "stop here" } }];
  });

  it("posts the root, the output path and the title of that project", async () => {
    const view = switchAndClick("/other", OTHER_PROJECT);
    await waitForExportEnabled();

    view.switch();
    await settle();

    expect(exportBodies).toHaveLength(1);
    expect(requestedBody(0).root).toBe("/other");
    expect(requestedBody(0).outputPath).toBe("/other/exports/Other.mp4");
    expect(requestedBody(0).brand).toMatchObject({ title: { text: "Other" } });
  });

  it("does not post the preview of the earlier project", async () => {
    const view = switchAndClick("/other", { ...OTHER_PROJECT, name: PROJECT.name });
    await waitFor(() => expect(screen.getByText("Plays 53.40s")).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: "Preview (synthetic voice)" }));
    await waitForExportEnabled();

    view.switch();
    await settle();

    expect(exportBodies).toHaveLength(1);
    expect(requestedBody(0).root).toBe("/other");
    expect(requestedBody(0).outputPath).toBe("/other/exports/Demo.mp4");
    expect(requestedBody(0).context).toBeUndefined();
  });
});

describe("Export job in the panel", () => {
  /** What the server says about the job; null lets the first stub answer "done". */
  let serverJob: Record<string, unknown> | null;
  let cancels: string[];

  beforeEach(() => {
    serverJob = exportJob({ status: "running", progress: 0.95, message: "Checking the export" });
    cancels = [];
    const base = globalThis.fetch;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string, init?: RequestInit): Promise<Response> => {
        if (input.startsWith("/api/jobs/")) {
          if (init?.method === "DELETE") {
            cancels.push(input);
            serverJob = exportJob({
              status: "cancelled",
              progress: 0.95,
              message: "Checking the export",
            });
          }
          if (serverJob !== null) {
            return reply(200, serverJob);
          }
        }
        return base(input, init);
      }),
    );
  });

  /** Ends the job and waits, so no poll outlives the test. */
  async function finishJob(): Promise<void> {
    serverJob = null;
    await waitFor(() => expect(screen.getByText(/Export finished/)).toBeTruthy(), {
      timeout: 3000,
    });
  }

  async function replaceAndRun(): Promise<void> {
    exportAnswers = [
      destinationExists("/p/exports/talk.mp4", TOKEN_ONE),
      { status: 202, body: exportJob() },
    ];
    renderDeliver();
    const dialog = await openConfirm();
    const replace = within(dialog).getByRole("button", { name: REPLACE_BUTTON });
    replace.focus();
    fireEvent.click(replace);
    await waitFor(() => expect(screen.getByRole("progressbar")).toBeTruthy());
  }

  it("holds the focus on the panel while the replacing job runs, then gives it to Export", async () => {
    await replaceAndRun();

    expect(exportButton).toThrow();
    expect(document.activeElement).toBe(exportPanel());

    await finishJob();
    await waitFor(() => expect(document.activeElement).toBe(exportButton()));
  });

  it("leaves the focus where the person moved it during the job", async () => {
    await replaceAndRun();
    outputFileInput().focus();

    await finishJob();
    await settle();

    expect(document.activeElement).toBe(outputFileInput());
  });

  it.each([
    ["Keep existing", (dialog: HTMLElement) => fireEvent.click(within(dialog).getByRole("button", { name: KEEP_BUTTON }))],
    ["Escape", () => fireEvent.keyDown(window, { key: "Escape" })],
    ["Close", (dialog: HTMLElement) => fireEvent.click(within(dialog).getByRole("button", { name: "Close" }))],
  ])("waits for Export to be enabled after %s", async (_name, close) => {
    exportAnswers = [destinationExists("/p/exports/talk.mp4", TOKEN_ONE)];
    renderDeliver();
    const dialog = await openConfirm();
    fireEvent.change(screen.getByLabelText("Title"), { target: { value: "" } });

    close(dialog);

    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(document.activeElement).toBe(exportPanel());

    fireEvent.change(screen.getByLabelText("Title"), { target: { value: "Demo" } });
    await waitFor(() => expect(document.activeElement).toBe(exportButton()));
  });

  async function exportToTheCheck(): Promise<void> {
    renderDeliver();
    await waitForExportEnabled();
    fireEvent.click(exportButton());
    await waitFor(() =>
      expect(within(exportPanel()).getByText("Checking the export")).toBeTruthy(),
    );
  }

  it("shows the checking step of the job in the panel", async () => {
    await exportToTheCheck();

    await finishJob();
  });

  it("cancels the job at the checking step with Cancel Export", async () => {
    await exportToTheCheck();

    fireEvent.click(within(exportPanel()).getByRole("button", { name: "Cancel Export" }));

    await waitFor(
      () => expect(within(exportPanel()).getByText("Export cancelled")).toBeTruthy(),
      { timeout: 3000 },
    );
    expect(cancels).toEqual(["/api/jobs/job-1"]);
    expect(screen.queryByRole("button", { name: "Cancel Export" })).toBeNull();
    // The focus is given by a passive effect, after the text shows.
    await waitFor(() => expect(document.activeElement).toBe(exportButton()));
  });

  it.each([
    "ENAMETOOLONG: name too long, open '/p/exports/talk.c2684628.partial.mp4'",
    "FFmpeg failed: /p/exports/talk.partial.mp4: File name too long",
  ])("says that a name is too long when the job fails with %s", async (error) => {
    serverJob = exportJob({ status: "failed", progress: 1, error });
    renderDeliver();
    await waitForExportEnabled();
    fireEvent.click(exportButton());

    const alert = await within(exportPanel()).findByRole("alert");
    expect(alert.querySelector(".pane-alert__message")?.textContent).toBe(
      "A file or folder name is too long. Use a shorter name, then try again.",
    );
  });

  async function exportAndRefuseCancel(after: Record<string, unknown>): Promise<void> {
    await exportToTheCheck();
    const base = globalThis.fetch;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string, init?: RequestInit): Promise<Response> => {
        if (init?.method === "DELETE") {
          cancels.push(input);
          serverJob = exportJob(after);
          return reply(409, { error: "The job is already publishing its result." });
        }
        return base(input, init);
      }),
    );
    fireEvent.click(within(exportPanel()).getByRole("button", { name: "Cancel Export" }));
  }

  it("says that it is too late to cancel a publishing job, and follows it to the end", async () => {
    const tooLate = "It is too late to cancel. Verbal is saving the files.";
    await exportAndRefuseCancel({ status: "running", progress: 1, message: "Saving the export" });

    await waitFor(() => expect(within(exportPanel()).getByText(tooLate)).toBeTruthy());
    expect(within(exportPanel()).getByText("Saving the export")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Cancel Export" })).toBeNull();

    await finishJob();
    expect(within(exportPanel()).queryByText(tooLate)).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(exportButton()));
  });

  it("shows the state of a job that ended before the cancel arrived", async () => {
    await exportAndRefuseCancel({
      status: "done",
      progress: 1,
      result: { outputPath: "/p/exports/talk.mp4" },
    });

    await waitFor(() => expect(screen.getByText(/Export finished/)).toBeTruthy());
    expect(screen.queryByText(/too late/)).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(exportButton()));
  });

  it("names the project of the running export when another project is open", async () => {
    const view = render(
      <JobProvider>{deliver({ root: ROOT, project: PROJECT })}</JobProvider>,
    );
    await waitForExportEnabled();
    fireEvent.click(exportButton());
    await waitFor(() =>
      expect(within(exportPanel()).getByText("Checking the export")).toBeTruthy(),
    );
    // The open project needs no name.
    expect(within(exportPanel()).queryByText(`Exporting ${PROJECT.name}`)).toBeNull();

    view.rerender(<JobProvider>{deliver({ root: "/other", project: OTHER_PROJECT })}</JobProvider>);

    await waitFor(() =>
      expect(within(exportPanel()).getByText(`Exporting ${PROJECT.name}`)).toBeTruthy(),
    );
    expect(within(exportPanel()).getByRole("button", { name: "Cancel Export" })).toBeTruthy();

    view.rerender(<JobProvider>{deliver({ root: ROOT, project: PROJECT })}</JobProvider>);
    await waitFor(() =>
      expect(within(exportPanel()).queryByText(`Exporting ${PROJECT.name}`)).toBeNull(),
    );
    await finishJob();
  });

  describe("when the server does not answer for more than two minutes", () => {
    const NO_ANSWER =
      "Verbal does not answer. Check that it still runs. This panel tries again by itself.";
    const readOut = () =>
      setMessage.mock.calls.filter(([message]) => message === `\n${NO_ANSWER}`).length;

    beforeEach(() => {
      setMessage.mockClear();
      vi.useFakeTimers({ shouldAdvanceTime: true });
    });

    afterEach(() => {
      cleanup();
      vi.useRealTimers();
    });

    const pass = (milliseconds: number) =>
      act(async () => {
        await vi.advanceTimersByTimeAsync(milliseconds);
      });

    /** Fails each job request until the returned function runs. */
    function goAway(): () => void {
      const base = globalThis.fetch;
      let away = true;
      vi.stubGlobal(
        "fetch",
        vi.fn((input: string, init?: RequestInit): Promise<Response> =>
          away && input.startsWith("/api/jobs/")
            ? Promise.reject(new TypeError("Failed to fetch"))
            : base(input, init),
        ),
      );
      return () => {
        away = false;
      };
    }

    async function outageThenDone(): Promise<void> {
      const comeBack = goAway();
      await pass(3 * 60_000);

      expect(within(exportPanel()).getByText(NO_ANSWER)).toBeTruthy();
      expect(within(exportPanel()).getByRole("progressbar")).toBeTruthy();

      comeBack();
      serverJob = null;
      await pass(10_000);

      expect(within(exportPanel()).queryByText(NO_ANSWER)).toBeNull();
      expect(screen.getByText(/Export finished/)).toBeTruthy();
      expect(exportButton().disabled).toBe(false);
    }

    it("shows the export to its end without a reload", async () => {
      await exportToTheCheck();
      expect(within(exportPanel()).queryByText(NO_ANSWER)).toBeNull();

      await outageThenDone();
    });

    it("reads the sentence out one time for each outage", async () => {
      await exportToTheCheck();

      let comeBack = goAway();
      await pass(3 * 60_000);
      await pass(3 * 60_000);
      expect(readOut()).toBe(1);

      comeBack();
      await pass(2 * 60_000);
      expect(within(exportPanel()).queryByText(NO_ANSWER)).toBeNull();

      comeBack = goAway();
      await pass(4 * 60_000);
      expect(readOut()).toBe(2);

      comeBack();
      serverJob = null;
      await pass(2 * 60_000);
    });

    it("does the same after a cancel that was too late", async () => {
      await exportAndRefuseCancel({ status: "running", progress: 1, message: "Saving the export" });
      await waitFor(() => expect(within(exportPanel()).getByText(/too late to cancel/)).toBeTruthy());

      await outageThenDone();
    });
  });

  it("says that the destination changed during the job, and what to do", async () => {
    const changed = "The destination changed while the export ran. The export did not replace it.";
    serverJob = exportJob({ status: "failed", progress: 1, error: changed });
    renderDeliver();
    await waitForExportEnabled();
    fireEvent.click(exportButton());

    const alert = await within(exportPanel()).findByRole("alert");
    expect(alert.querySelector(".pane-alert__message")?.textContent).toBe(
      `${changed} Press Export Video again.`,
    );
  });
});

describe("Export refusals about the request", () => {
  const CHANGE = "Change the output file or the settings, then press Export Video again.";
  const PATH = "Choose a different path, then press Export Video again.";
  const AGAIN = "Then press Export Video again.";
  const TOO_LONG = "A file or folder name is too long. Use a shorter name, then try again.";
  const not = (sentence: string, step: string) => `The export did not start. ${sentence} ${step}`;

  // The sentences of the two export routes, as they answer today.
  it.each([
    [
      "Verbal keeps your recordings in this folder. Choose another folder.",
      not("Verbal keeps your recordings in this folder. Choose another folder.", AGAIN),
    ],
    [
      'Verbal cannot save the export as "talk.mp4", because that name is a folder.',
      not('Verbal cannot save the export as "talk.mp4", because that name is a folder.', CHANGE),
    ],
    [
      // The full stop in the name does not count as a second sentence.
      'Verbal cannot save the export as "Ep. 1.mp4", because that name is a folder.',
      not('Verbal cannot save the export as "Ep. 1.mp4", because that name is a folder.', CHANGE),
    ],
    // The server names its request field. A person reads the label of the field.
    ["outputPath must not be a project document", not("Output File must not be a project document.", PATH)],
    ["outputPath must be at most 4096 characters", not("Output File must be at most 4096 characters.", PATH)],
    ["cannot check the export destination: EACCES", not("cannot check the export destination: EACCES.", CHANGE)],
    ["cannot check the export destination: ENAMETOOLONG", TOO_LONG],
    // Words that another message uses must not hide the sentence of the server.
    ["The folder of the output path does not exist.", not("The folder of the output path does not exist.", CHANGE)],
    ["project has no media", "This project has no media yet. Import a take in Ingest."],
  ])("shows one message for the 400 sentence %s", async (sentence, message) => {
    exportAnswers = [{ status: 400, body: { error: sentence } }];
    renderDeliver();
    await waitForExportEnabled();

    fireEvent.click(exportButton());

    const alert = await within(exportPanel()).findByRole("alert");
    expect(alert.querySelector(".pane-alert__message")?.textContent).toBe(message);
  });
});
