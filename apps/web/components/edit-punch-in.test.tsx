// @vitest-environment jsdom
import type { Dispatch, SetStateAction } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ProjectDocument, TranscriptDocument } from "@verbal/core/browser";
import type { Target } from "@verbal/sequence";
import type { WordSelection } from "./TranscriptEditor";
import { EditWorkspace } from "./EditWorkspace";
import { JobProvider } from "../hooks/use-job";
import type { SequenceController } from "../hooks/use-sequence";

const api = vi.hoisted(() => ({
  freezeMaster: vi.fn(),
  getCleanup: vi.fn(async () => ({ proposals: [] })),
  getSequence: vi.fn(async () => ({ sequenceId: "seq_1", revision: 2, sourceWarning: null })),
  listTakes: vi.fn(async () => ({ takes: [] })),
  getTakeCards: vi.fn(),
  keepCard: vi.fn(),
  postSequenceOperation: vi.fn(),
  startPlayback: vi.fn(),
  getJob: vi.fn(),
  playbackFileUrl: (root: string, id: string) => `/api/media/playback?root=${root}&id=${id}`,
  quoteSpeech: vi.fn(),
  confirmSpeech: vi.fn(),
  hearSpeech: vi.fn(),
  getRecordedSpeechCost: vi.fn(async () => ({ recordedPriceCents: 55 })),
  speechAssetUrl: (root: string, assetId: string) => `/api/media/speech/${assetId}?root=${root}`,
}));

vi.mock("../lib/api-client", () => api);

afterEach(cleanup);

beforeEach(() => {
  for (const fn of Object.values(api)) {
    if (typeof (fn as { mockReset?: unknown }).mockReset === "function") {
      (fn as unknown as { mockReset: () => void }).mockReset();
    }
  }
});

const project: ProjectDocument = {
  schemaVersion: 1,
  id: "p1",
  name: "Demo",
  createdAt: "2026-11-28T00:00:00.000Z",
  media: { assetPath: "take.mp4" },
};

const transcript: TranscriptDocument = {
  schemaVersion: 1,
  words: [
    { id: "w0", text: "alpha", start: 0, end: 0.4 },
    { id: "w1", text: "bravo", start: 0.5, end: 0.9 },
  ],
  segments: [{ id: "s0", wordIds: ["w0", "w1"] }],
  removedWordIds: [],
};

function editingOf(overrides: Partial<SequenceController> = {}): SequenceController {
  return {
    document: null,
    loading: false,
    projection: [],
    editSummary: null,
    sequenceId: "seq_1",
    revision: 2,
    dirty: false,
    saveState: "saved",
    saveMessage: null,
    canUndo: false,
    canRedo: false,
    undoLabel: null,
    redoLabel: null,
    history: [],
    jumpTo: () => undefined,
    sourceWarning: null,
    keysAt: () => [],
    indexRangeOf: () => null,
    selectionTargets: () => null,
    transcriptVersion: 1,
    removeKeys: () => undefined,
    restoreKeys: () => undefined,
    moveKeys: () => undefined,
    insertSilenceAt: () => undefined,
    splitAt: () => undefined,
    removeRange: () => undefined,
    removeRanges: () => undefined,
    applyPrepared: () => undefined,
    restore: () => undefined,
    insertSilence: () => undefined,
    splitSegment: () => undefined,
    moveRange: () => undefined,
    undo: () => undefined,
    redo: () => undefined,
    dismissSaveMessage: () => undefined,
    reload: () => Promise.resolve(),
    cleanupInput: null,
    reloadForCleanup: () => Promise.resolve("superseded"),
    ...overrides,
  };
}

type WorkspaceProps = {
  editing?: SequenceController;
  selection?: { fromIndex: number; toIndex: number } | null;
  setSelection?: Dispatch<SetStateAction<WordSelection | null>>;
  setMessage?: (message: string | null) => void;
  projectLanguage?: "th" | "en" | "auto" | null;
};

function renderWorkspace({
  editing = editingOf(),
  selection = null,
  setSelection = () => undefined,
  setMessage = () => undefined,
  projectLanguage = "en",
}: WorkspaceProps = {}) {
  return render(
    <JobProvider>
      <EditWorkspace
        active
        root="/projects/demo"
        project={project}
        projectLanguage={projectLanguage}
        transcript={transcript}
        selection={selection}
        setSelection={setSelection}
        editing={editing}
        proposals={[]}
        acceptance={{ categories: [], ids: [], aggressiveness: 0.5 }}
        setProposals={() => undefined}
        setAcceptance={() => undefined}
        setMessage={setMessage}
        guard={async (run) => run()}
        paneError={null}
        onDismissPaneError={() => undefined}
        onTranscribe={() => undefined}
        onGoToIngest={() => undefined}
      />
    </JobProvider>,
  );
}

const selectedTargets: Target[] = [{ itemId: "c0", inSeconds: 0, outSeconds: 0.4 }];

function quote() {
  return {
    quoteId: "quote-1",
    state: "quoted",
    parts: [
      {
        ordinal: 0,
        requestKey: "key-1",
        characters: 5,
        priceCents: 60,
        cached: false,
        assetId: null,
        durationSeconds: null,
      },
    ],
    characters: 5,
    priceCents: 60,
    priceUsd: 0.6,
    currency: "USD",
    pricingRevision: 0,
    model: "speech-2.8-hd",
    voiceId: "voice-1",
    voiceConsentAt: "2026-11-30T00:00:00.000Z",
    expiresAt: "2026-12-01T00:00:00.000Z",
    cached: false,
    liveEnabled: false,
    liveNotice: null,
    breakdown: null,
    scriptRevision: null,
    beats: null,
  };
}

function doneJob(id: string, result: unknown = null) {
  return {
    id,
    kind: "speech",
    status: "done",
    createdAt: "2026-11-30T00:00:00.000Z",
    updatedAt: "2026-11-30T00:00:00.000Z",
    progress: 1,
    message: null,
    result,
    error: null,
  };
}

describe("punch in from a transcript selection", () => {
  it("shows the action for a recorded-word selection and opens the panel with the selected text", async () => {
    api.quoteSpeech.mockResolvedValue(quote());
    const editing = editingOf({
      selectionTargets: () => ({ targets: selectedTargets, text: "alpha", hasGenerated: false }),
    });
    renderWorkspace({ editing, selection: { fromIndex: 0, toIndex: 0 } });

    const action = screen.getByRole("button", { name: "Punch in" });
    expect((action as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(action);

    expect(await screen.findByRole("heading", { name: "Punch in" })).toBeTruthy();
    expect(await screen.findByText("Selected text: alpha")).toBeTruthy();
    expect((screen.getByRole("textbox", { name: "Correct text" }) as HTMLInputElement).value).toBe(
      "alpha",
    );
    await waitFor(() => expect(api.quoteSpeech).toHaveBeenCalledTimes(1));
    const quoted = api.quoteSpeech.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(quoted).toMatchObject({ language: "en", text: "alpha" });
    expect("card" in quoted).toBe(false);
  });

  it("refuses a selection that touches a generated word with the D9 sentence", async () => {
    const setMessage = vi.fn();
    const editing = editingOf({
      selectionTargets: () => ({ targets: selectedTargets, text: "alpha", hasGenerated: true }),
    });
    renderWorkspace({ editing, selection: { fromIndex: 0, toIndex: 1 }, setMessage });

    fireEvent.click(screen.getByRole("button", { name: "Punch in" }));

    expect(setMessage).toHaveBeenCalledWith(
      "Punch in recorded speech only. Undo the earlier punch-in instead.",
    );
    expect(screen.queryByRole("heading", { name: "Punch in" })).toBeNull();
    expect(api.quoteSpeech).not.toHaveBeenCalled();
  });

  it("asks Thai or English first when the language is unknown", async () => {
    const editing = editingOf({
      selectionTargets: () => ({ targets: selectedTargets, text: "alpha", hasGenerated: false }),
    });
    renderWorkspace({ editing, selection: { fromIndex: 0, toIndex: 0 }, projectLanguage: null });

    fireEvent.click(screen.getByRole("button", { name: "Punch in" }));

    expect(await screen.findByText(/Choose Thai or English/)).toBeTruthy();
    expect(api.quoteSpeech).not.toHaveBeenCalled();

    api.quoteSpeech.mockResolvedValue(quote());
    fireEvent.click(screen.getByRole("button", { name: "Thai" }));
    await waitFor(() => expect(api.quoteSpeech).toHaveBeenCalledTimes(1));
    expect(api.quoteSpeech).toHaveBeenCalledWith(expect.objectContaining({ language: "th" }));
  });

  it("waits for a queued edit before it posts the insert", async () => {
    api.quoteSpeech.mockResolvedValue(quote());
    api.confirmSpeech.mockResolvedValue({ jobId: "speech-1", requestKeys: ["key-1"], confirmedPriceCents: 60 });
    api.getJob.mockImplementation(async (id: string) =>
      id === "speech-1"
        ? doneJob(id)
        : doneJob(id, { heardId: id, assetId: "matched-1", durationSeconds: 1.2 }),
    );
    api.hearSpeech.mockResolvedValue({ jobId: "hear-1", heardId: "hear-1", heardSettingsHash: "hash-1" });
    api.postSequenceOperation.mockResolvedValue({ ok: true, view: {} });
    const editing = editingOf({
      selectionTargets: () => ({ targets: selectedTargets, text: "alpha", hasGenerated: false }),
      dirty: true,
    });
    const { rerender } = renderWorkspace({ editing, selection: { fromIndex: 0, toIndex: 0 } });

    fireEvent.click(screen.getByRole("button", { name: "Punch in" }));
    fireEvent.click(await screen.findByRole("button", { name: /Confirm/ }));
    fireEvent.click(await screen.findByRole("button", { name: "Hear it" }));
    fireEvent.click(await screen.findByRole("button", { name: "Insert the fix" }));

    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 60));
    });
    expect(api.postSequenceOperation).not.toHaveBeenCalled();

    rerender(
      <JobProvider>
        <EditWorkspace
          active
          root="/projects/demo"
          project={project}
          transcript={transcript}
          selection={{ fromIndex: 0, toIndex: 0 }}
          setSelection={() => undefined}
          editing={editingOf({
            selectionTargets: () => ({ targets: selectedTargets, text: "alpha", hasGenerated: false }),
          })}
          proposals={[]}
          acceptance={{ categories: [], ids: [], aggressiveness: 0.5 }}
          setProposals={() => undefined}
          setAcceptance={() => undefined}
          setMessage={() => undefined}
          guard={async (run) => run()}
          paneError={null}
          onDismissPaneError={() => undefined}
          onTranscribe={() => undefined}
          onGoToIngest={() => undefined}
        />
      </JobProvider>,
    );

    await waitFor(() => expect(api.postSequenceOperation).toHaveBeenCalledTimes(1));
  });

  it("keeps the typed text on a revision change and shows the stale message on Insert", async () => {
    api.quoteSpeech.mockResolvedValue(quote());
    api.confirmSpeech.mockResolvedValue({ jobId: "speech-1", requestKeys: ["key-1"], confirmedPriceCents: 60 });
    api.getJob.mockImplementation(async (id: string) =>
      id === "speech-1"
        ? doneJob(id)
        : doneJob(id, { heardId: id, assetId: "matched-1", durationSeconds: 1.2 }),
    );
    api.hearSpeech.mockResolvedValue({ jobId: "hear-1", heardId: "hear-1", heardSettingsHash: "hash-1" });
    const editing = editingOf({
      selectionTargets: () => ({ targets: selectedTargets, text: "alpha", hasGenerated: false }),
    });
    const { rerender } = renderWorkspace({ editing, selection: { fromIndex: 0, toIndex: 0 } });

    fireEvent.click(screen.getByRole("button", { name: "Punch in" }));
    const box = (await screen.findByRole("textbox", { name: "Correct text" })) as HTMLInputElement;
    fireEvent.change(box, { target: { value: "alpha beta extra" } });

    rerender(
      <JobProvider>
        <EditWorkspace
          active
          root="/projects/demo"
          project={project}
          projectLanguage="en"
          transcript={transcript}
          selection={{ fromIndex: 0, toIndex: 0 }}
          setSelection={() => undefined}
          editing={editingOf({
            selectionTargets: () => ({ targets: selectedTargets, text: "alpha", hasGenerated: false }),
            revision: 4,
          })}
          proposals={[]}
          acceptance={{ categories: [], ids: [], aggressiveness: 0.5 }}
          setProposals={() => undefined}
          setAcceptance={() => undefined}
          setMessage={() => undefined}
          guard={async (run) => run()}
          paneError={null}
          onDismissPaneError={() => undefined}
          onTranscribe={() => undefined}
          onGoToIngest={() => undefined}
        />
      </JobProvider>,
    );

    expect(
      (await screen.findByRole("textbox", { name: "Correct text" }) as HTMLInputElement).value,
    ).toBe("alpha beta extra");
    fireEvent.click(await screen.findByRole("button", { name: /Confirm/ }));
    await waitFor(() => expect(api.quoteSpeech).toHaveBeenCalledTimes(3));
    fireEvent.click(await screen.findByRole("button", { name: /Confirm/ }));
    fireEvent.click(await screen.findByRole("button", { name: "Hear it" }));
    await screen.findByRole("button", { name: "Insert the fix" });

    api.postSequenceOperation.mockResolvedValue({
      ok: false,
      status: 409,
      code: "stale-revision",
      revision: 4,
      message: "stale",
    });
    fireEvent.click(screen.getByRole("button", { name: "Insert the fix" }));
    await waitFor(() =>
      expect(screen.getByText("The sequence changed. Close and start again.")).toBeTruthy(),
    );
  });

  it("inserts, closes the panel and clears the selection", async () => {
    api.quoteSpeech.mockResolvedValue(quote());
    api.confirmSpeech.mockResolvedValue({ jobId: "speech-1", requestKeys: ["key-1"], confirmedPriceCents: 60 });
    api.getJob.mockImplementation(async (id: string) =>
      id === "speech-1"
        ? doneJob(id)
        : doneJob(id, { heardId: id, assetId: "matched-1", durationSeconds: 1.2 }),
    );
    api.hearSpeech.mockResolvedValue({ jobId: "hear-1", heardId: "hear-1", heardSettingsHash: "hash-1" });
    api.postSequenceOperation.mockResolvedValue({ ok: true, view: {} });
    const setSelection = vi.fn();
    const reload = vi.fn(async () => undefined);
    const editing = editingOf({
      selectionTargets: () => ({ targets: selectedTargets, text: "alpha", hasGenerated: false }),
      reload,
    });
    renderWorkspace({ editing, selection: { fromIndex: 0, toIndex: 0 }, setSelection });

    fireEvent.click(screen.getByRole("button", { name: "Punch in" }));
    fireEvent.click(await screen.findByRole("button", { name: /Confirm/ }));
    fireEvent.click(await screen.findByRole("button", { name: "Hear it" }));
    fireEvent.click(await screen.findByRole("button", { name: "Insert the fix" }));

    await waitFor(() => expect(api.postSequenceOperation).toHaveBeenCalledTimes(1));
    const posted = api.postSequenceOperation.mock.calls[0]?.[0] as {
      op: Record<string, unknown>;
    };
    expect(posted.op).toMatchObject({
      kind: "punchIn",
      targets: selectedTargets,
      assetId: "matched-1",
      text: "alpha",
    });
    expect("card" in posted.op).toBe(false);
    await waitFor(() => expect(screen.queryByRole("heading", { name: "Punch in" })).toBeNull());
    expect(setSelection).toHaveBeenCalledWith(null);
    expect(reload).toHaveBeenCalled();
  });
});
