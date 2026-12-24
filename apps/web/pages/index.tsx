import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { ProjectDocument } from "@verbal/core/browser";
import { countWords, formatReadTime, readTimeSeconds } from "@verbal/takes";
import type { FsEntry } from "../server/fs-api";
import { errorCopyFor, type ErrorCopy } from "../lib/error-copy";
import { TopBar, type SaveState, type WorkspaceMode } from "../components/TopBar";
import { ProjectBrowser } from "../components/ProjectBrowser";
import { MediaPicker } from "../components/MediaPicker";
import { BatchDialog } from "../components/BatchDialog";
import { PaneAlert } from "../components/PaneAlert";
import { StatusBar } from "../components/StatusBar";
import { StudioHost } from "../components/StudioHost";
import { IngestWorkspace } from "../components/IngestWorkspace";
import { EditWorkspace } from "../components/EditWorkspace";
import { DeliverWorkspace } from "../components/DeliverWorkspace";
import type { WordSelection } from "../components/TranscriptEditor";
import { JobProvider, useJob, useJobActions } from "../hooks/use-job";
import { clearFinishedJob, jobStatusText } from "../components/job-status";
import { clearSession, loadSession, saveSession } from "../lib/session";
import { NOT_SAVED_RETRY_MESSAGE, useSequence } from "../hooks/use-sequence";
import { useCleanupReview } from "../hooks/use-cleanup-review";
import type { PaneId } from "../hooks/use-studio";
import {
  createProject as createProjectApi,
  getProject,
  getScript,
  importMedia as importMediaApi,
  listFolder,
  saveScript,
  transcribe,
  transcribeBatch,
} from "../lib/api-client";
import type { ProjectWithLanguage } from "../lib/api-client";
import { useProjectLanguage } from "../hooks/use-project-language";

/** Remembers the folder you were browsing, so launch lands on your work. */
const BROWSER_PATH_KEY = "verbal.browser.path";

/** Counts Home renders for the render-isolation test; no-op outside tests. */
let homeRenderCount = 0;

function recordHomeRender(): void {
  if (process.env.NODE_ENV === "test") {
    homeRenderCount += 1;
  }
}

/** The camera capability never changes at runtime, so there is nothing to subscribe to. */
function subscribeNever(): () => void {
  return () => undefined;
}

function canUseCamera(): boolean {
  return (
    typeof navigator !== "undefined" &&
    navigator.mediaDevices !== undefined &&
    typeof navigator.mediaDevices.getUserMedia === "function"
  );
}

/** Reduced motion is a media query; subscribe so the prompter can step by line. */
function subscribeReducedMotion(callback: () => void): () => void {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return () => undefined;
  }
  const query = window.matchMedia("(prefers-reduced-motion: reduce)");
  query.addEventListener("change", callback);
  return () => query.removeEventListener("change", callback);
}

function readReducedMotion(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

/**
 * `Home` is a thin shell around `HomePage` and the `JobProvider`. The job
 * lives in the provider, so a poll tick re-renders only its consumers, never
 * this shell — the render-counter test counts exactly this component.
 */
export default function Home() {
  recordHomeRender();
  return (
    <JobProvider>
      <HomePage />
    </JobProvider>
  );
}

/** Warns before leaving while an edit is unsaved or a job is running. */
function BeforeUnloadGuard({ dirty }: { dirty: boolean }) {
  const { runningJob } = useJob();

  useEffect(() => {
    if (!dirty && !runningJob) {
      return;
    }

    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };

    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty, runningJob]);

  return null;
}

/** The status line, which is the one place a poll tick updates the job text. */
function JobStatusBar({
  mediaLabel,
  message,
  error,
  onDismissError,
  announce,
}: {
  mediaLabel: string;
  message: string | null;
  error: ErrorCopy | null;
  onDismissError?: () => void;
  announce?: boolean;
}) {
  const { job } = useJob();
  return (
    <StatusBar
      jobText={jobStatusText(job) ?? "Ready"}
      mediaLabel={mediaLabel}
      message={message}
      error={error}
      onDismissError={onDismissError}
      announce={announce}
    />
  );
}

function HomePage() {
  const { setJob, pollJob } = useJobActions();

  const [root, setRoot] = useState("");
  const projectLanguage = useProjectLanguage();
  const openRequestRef = useRef(0);
  const rootRef = useRef(root);
  useEffect(() => {
    rootRef.current = root;
  }, [root]);
  const [project, setProject] = useState<ProjectDocument | null>(null);
  const editing = useSequence(root === "" ? null : root);
  const { undo: undoEdit, redo: redoEdit } = editing;
  const transcript = editing.document;
  const revision = editing.revision;
  const [selection, setSelection] = useState<WordSelection | null>(null);
  const [batchOpen, setBatchOpen] = useState(false);
  const [batchSelected, setBatchSelected] = useState<string[]>([]);
  const [batchRunning, setBatchRunning] = useState(false);
  const [script, setScript] = useState("");
  const [scriptSaved, setScriptSaved] = useState("");

  const [browserPath, setBrowserPath] = useState("");
  const [browserParent, setBrowserParent] = useState<string | null>(null);
  const [browserEntries, setBrowserEntries] = useState<FsEntry[]>([]);
  const [browserError, setBrowserError] = useState<string | null>(null);
  const [browserLoading, setBrowserLoading] = useState(false);
  const browserPathRef = useRef("");
  const [pickerOpen, setPickerOpen] = useState(false);
  const [pickerPath, setPickerPath] = useState("");
  const [pickerParent, setPickerParent] = useState<string | null>(null);
  const [pickerEntries, setPickerEntries] = useState<FsEntry[]>([]);
  const [pickerLoading, setPickerLoading] = useState(false);
  const [pickerError, setPickerError] = useState<string | null>(null);
  const [batchOutcomes, setBatchOutcomes] = useState<
    { root: string; status: string; detail?: string }[]
  >([]);
  const [transcribeFailure, setTranscribeFailure] = useState<string | null>(null);
  const [studioOpen, setStudioOpen] = useState(false);
  const [mode, setMode] = useState<WorkspaceMode>("ingest");
  const [error, setError] = useState<ErrorCopy | null>(null);
  const [paneError, setPaneError] = useState<{
    pane: PaneId;
    copy: ErrorCopy;
  } | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const cleanup = useCleanupReview(root === "" ? null : root, editing, setMessage);

  /** Reset handle the Studio assigns, so a script change stops the prompter. */
  const resetPrompterRef = useRef<() => void>(() => {});

  // Server snapshot is false, so the first render is hydration-safe.
  const cameraAvailable = useSyncExternalStore(subscribeNever, canUseCamera, () => false);
  const reducedMotion = useSyncExternalStore(
    subscribeReducedMotion,
    readReducedMotion,
    () => false,
  );

  async function guard(
    run: () => Promise<void>,
    pane: PaneId = mode,
  ) {
    setError(null);
    setJob(clearFinishedJob);
    try {
      await run();
      setPaneError(null);
    } catch (cause) {
      const copy = errorCopyFor(cause);
      setError(copy);
      setPaneError({ pane, copy });
    }
  }

  /** Reloads the saved sequence. The bound review fetches its own proposals. */
  async function loadTranscriptState(cleanupRoot: string) {
    await editing.reload(cleanupRoot);
    setSelection(null);
  }

  // The root is passed in, not read from state: a caller that just set it would
  // otherwise fetch transcripts for the previous (or empty) project.
  function selectRoot(nextRoot: string) {
    projectLanguage.selectRoot(nextRoot);
    setRoot(nextRoot);
  }

  async function loadProjectFiles(
    next: ProjectWithLanguage,
    projectRoot: string = root,
  ) {
    if (!projectLanguage.isCurrent(projectRoot)) return;
    setProject(next);
    projectLanguage.load(projectRoot, next.language ?? null);
    await loadTranscriptState(projectRoot);

    try {
      const stored = await getScript(projectRoot);
      setScript(stored.script);
      setScriptSaved(stored.script);
    } catch {
      setScript("");
      setScriptSaved("");
    }

    resetPrompterRef.current();
    void refreshBrowser();
    setMessage(`Opened ${next.name}`);
  }

  /** Opens a project by path, for callers that already know which one. */
  // The open project stays until the new one loads; only the latest open wins.
  function openProjectAt(target: string) {
    const request = ++openRequestRef.current;
    return guard(async () => {
      const opened = await getProject(target);
      if (request !== openRequestRef.current) return;
      selectRoot(target);
      await loadProjectFiles(opened, target);
      changeMode(opened.media === undefined ? "ingest" : "edit");
      setTranscribeFailure(null);
      setBrowserError(null);
    }, "browser");
  }

  async function fetchBrowserListing(target?: string): Promise<void> {
    const listing = await listFolder(target);

    setBrowserPath(listing.path);
    setBrowserParent(listing.parent);
    setBrowserEntries(listing.entries);
    setBrowserError(null);
    browserPathRef.current = listing.path;

    // Remember where you were, so the next launch opens your work, not home.
    try {
      window.localStorage.setItem(BROWSER_PATH_KEY, listing.path);
    } catch {
      // Storage can be unavailable; browsing still works without it.
    }
  }

  function loadFolder(target?: string) {
    return guard(async () => {
      try {
        await fetchBrowserListing(target);
      } catch (cause) {
        setBrowserError(cause instanceof Error ? cause.message : String(cause));
      }
    }, "browser");
  }

  /** Reloads the browsed folder so project rows carry current summaries. */
  async function refreshBrowser(): Promise<void> {
    try {
      const current = browserPathRef.current;
      await fetchBrowserListing(current === "" ? undefined : current);
    } catch {
      // The listing is advisory; keep the last good rows.
    }
  }

  useEffect(() => {
    let remembered: string | undefined;
    try {
      remembered = window.localStorage.getItem(BROWSER_PATH_KEY) ?? undefined;
    } catch {
      remembered = undefined;
    }
    void (async () => {
      await loadFolder(remembered);
    })();
    // The browser loads once on mount; later navigation goes through loadFolder.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Reopen the last project and mode; a missing project falls back to the browser.
  useEffect(() => {
    const session = loadSession();
    if (session === null) {
      return;
    }

    void (async () => {
      try {
        const opened = await getProject(session.root);
        if (!projectLanguage.isCurrent("") && !projectLanguage.isCurrent(session.root)) return;
        selectRoot(session.root);
        await loadProjectFiles(opened, session.root);
        setMode(session.mode);
      } catch {
        clearSession();
        setMode("ingest");
        setMessage("That project could not be reopened. Choose another in the browser.");
      }
    })();
    // Restore once, before any user action.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Remember the open project and mode across reloads.
  useEffect(() => {
    if (project !== null && root !== "") {
      saveSession({ root, mode });
    }
  }, [project, root, mode]);

  // Acknowledged edits change the browser counts. The listing refreshes when
  // the queue empties, not after each edit; opening already refreshes revision 0.
  useEffect(() => {
    if (revision === null || revision <= 0 || editing.dirty) {
      return;
    }
    void refreshBrowser();
    // The listing only reads the browser path; the revision and the queue are the trigger.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [revision, editing.dirty]);

  /** A mode switch ends the previous workspace's status text. */
  function changeMode(next: WorkspaceMode) {
    setJob(clearFinishedJob);
    setMode(next);
  }

  /** Loads a folder for the media picker, with media files included. */
  async function loadPickerFolder(target?: string) {
    setPickerLoading(true);
    setPickerError(null);
    try {
      const listing = await listFolder(target, { includeFiles: true });

      setPickerPath(listing.path);
      setPickerParent(listing.parent);
      setPickerEntries(listing.entries);
    } catch (cause) {
      setPickerError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setPickerLoading(false);
    }
  }

  function openMediaPicker() {
    setPickerOpen(true);
    // Start where the project browser is, so the last place is reused.
    void loadPickerFolder(browserPath.trim() === "" ? undefined : browserPath);
  }

  /** Opens the full-screen Studio; the camera start lives in the Studio subtree. */
  function openStudio() {
    setStudioOpen(true);
  }

  /** A script change resets the prompter, exactly as the page did before. */
  function handleScriptChange(text: string) {
    setScript(text);
    resetPrompterRef.current();
  }

  function chooseMedia(filePath: string) {
    setPickerOpen(false);
    // Import starts at once; there is no second Import button.
    void importMedia(filePath);
  }

  /**
   * Copies a chosen file into the open project.
   *
   * The page stays in Ingest so the new media row and its Transcribe action
   * are visible without a mode change.
   */
  function importMedia(sourcePath: string) {
    return guard(async () => {
      const result = await importMediaApi(root, sourcePath);
      setProject(result.project);
      setTranscribeFailure(null);
      setMessage("Media imported");
      void refreshBrowser();
    }, "ingest");
  }

  // Save the script after a pause; the prompter keeps the text in memory meanwhile.
  useEffect(() => {
    if (project === null || root === "" || script === scriptSaved) {
      return;
    }

    const handle = setTimeout(() => {
      void (async () => {
        try {
          await saveScript(root, script);
          setScriptSaved(script);
        } catch (cause) {
          setError(errorCopyFor(cause));
        }
      })();
    }, 600);

    return () => clearTimeout(handle);
  }, [script, scriptSaved, project, root]);

  function createProject(projectName: string) {
    return guard(async () => {
      // A project is a folder of its own, created inside the folder being
      // browsed. Slashes would nest it somewhere the user did not choose.
      const folder = projectName.trim().replace(/[\\/]+/g, "-");
      const createdRoot = `${browserPath.replace(/\/+$/, "")}/${folder}`;

      const created = await createProjectApi(createdRoot, projectName.trim());

      selectRoot(createdRoot);
      await loadProjectFiles(created, createdRoot);
      changeMode("ingest");
      setTranscribeFailure(null);
      setMessage(`Created ${created.name}`);
      void loadFolder(browserPath);
    }, "browser");
  }

  function transcribeMedia() {
    return guard(async () => {
      setTranscribeFailure(null);
      const started = await transcribe(root);
      setJob(started);

      const finished = await pollJob(started.id);
      setJob(finished);
      if (finished.status !== "done") {
        const detail = finished.error ?? `transcription ${finished.status}`;
        setTranscribeFailure(detail);
        throw new Error(detail);
      }

      void refreshBrowser();
      // A switch keeps the new project's transcript and mode.
      if (rootRef.current === root) await loadTranscriptState(root);
      if (rootRef.current !== root) {
        setMessage("Transcription finished");
        return;
      }

      const result = finished.result as { words?: number } | null;
      setMessage(
        result?.words === undefined
          ? "Transcription finished"
          : `Transcribed ${result.words} words`,
      );
      // The transcript is the point of transcription; show it in Edit.
      changeMode("edit");
    });
  }

  function startBatch() {
    return guard(async () => {
      const roots = [...batchSelected];
      if (roots.length === 0) {
        return;
      }

      setBatchRunning(true);
      try {
        const started = await transcribeBatch(roots);

        setJob(started.job);
        setBatchOutcomes([]);
        setMessage(`${started.plan.items.length} projects planned`);

        const finished = await pollJob(started.job.id);
        const result = finished.result as {
          outcomes?: { root: string; status: string; detail?: string }[];
        } | null;
        const outcomes = result?.outcomes ?? [];
        setBatchOutcomes(outcomes);

        const currentRoot = rootRef.current;
        if (currentRoot !== "") await loadTranscriptState(currentRoot);

        setMessage(
          `Batch ${finished.status}: ${
            outcomes.filter((outcome) => outcome.status === "transcribed").length
          } transcribed, ${outcomes.filter((outcome) => outcome.status === "failed").length} failed`,
        );
      } finally {
        setBatchRunning(false);
      }
    }, "ingest");
  }

  /** Fills the script from the current transcript, for a rehearse-and-reread pass. */
  function useTranscriptAsScript() {
    if (transcript === null) {
      setScript("");
      return;
    }

    const removed = new Set(transcript.removedWordIds);
    setScript(
      transcript.words
        .filter((word) => !removed.has(word.id))
        .map((word) => word.text)
        .join(" "),
    );
    resetPrompterRef.current();
  }

  function toggleBatch(target: string) {
    setBatchSelected((current) =>
      current.includes(target)
        ? current.filter((root) => root !== target)
        : [...current, target],
    );
  }

  // Undo/redo shortcuts are global, so they are ignored while a text field has
  // focus — otherwise typing in the storyboard editor would undo transcript cuts.
  useEffect(() => {
    function handleShortcut(event: KeyboardEvent) {
      if (!event.ctrlKey && !event.metaKey) {
        return;
      }

      const target = event.target instanceof HTMLElement ? event.target : null;
      if (
        target !== null &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT" ||
          target.isContentEditable)
      ) {
        return;
      }

      const key = event.key.toLowerCase();
      const redo = (key === "z" && event.shiftKey) || key === "y";

      if (redo || key === "z") {
        event.preventDefault();
        setMessage(null);
        (redo ? redoEdit : undoEdit)();
      }
    }

    window.addEventListener("keydown", handleShortcut);
    return () => window.removeEventListener("keydown", handleShortcut);
  }, [undoEdit, redoEdit]);

  /** Export is always one click away: open Deliver and focus its panel. */
  function openExport() {
    changeMode("deliver");
    requestAnimationFrame(() => document.getElementById("export-panel")?.focus());
  }

  // A retry and a failure both show as an error until the user acts again.
  // The same words reach the live status line, which announces them.
  const saveNotice =
    editing.saveState === "retrying"
      ? { message: NOT_SAVED_RETRY_MESSAGE, detail: "" }
      : editing.saveMessage !== null
        ? { message: editing.saveMessage, detail: "" }
        : null;
  const saveState: SaveState =
    transcript === null
      ? "none"
      : saveNotice !== null
        ? "error"
        : editing.saveState === "idle"
          ? "saved"
          : editing.saveState === "retrying"
            ? "error"
            : editing.saveState;

  const hasMedia = project?.media !== undefined;
  const scriptWords = countWords(script);

  // The batch dialog lists the projects in the folder the browser is showing,
  // so a batch never needs a typed path.
  const batchProjects = browserEntries
    .filter((entry) => entry.isProject)
    .map((entry) => ({ name: entry.summary?.name ?? entry.name, root: entry.path }));

  return (
    <>
      <BeforeUnloadGuard dirty={editing.dirty} />
      <main className="app" data-mode={mode}>
        <h1 className="sr-only">{project === null ? "Verbal" : project.name}</h1>
        <a
          className="skip-link"
          href="#project-browser"
          onClick={(event) => {
            event.preventDefault();
            document.getElementById("project-browser")?.focus();
          }}
        >
          Skip to project browser
        </a>
        <TopBar
          projectName={project?.name ?? null}
          projectRoot={root}
          mode={mode}
          saveState={saveState}
          saveMessage={saveNotice?.message ?? null}
          onMode={changeMode}
          onExport={openExport}
        />
        <div className="workspace">
          <IngestWorkspace
            active={mode === "ingest"}
            announcementsEnabled={!studioOpen}
            project={project}
            language={projectLanguage.language}
            languageError={projectLanguage.error}
            onLanguageSave={projectLanguage.save}
            root={root}
            transcript={transcript}
            transcribeFailure={transcribeFailure}
            hasEdits={
              transcript !== null &&
              (transcript.removedWordIds.length > 0 ||
                (transcript.silences?.length ?? 0) > 0 ||
                editing.canUndo)
            }
            script={script}
            paneError={paneError}
            onDismissPaneError={() => setPaneError(null)}
            onOpenMediaPicker={openMediaPicker}
            onOpenStudio={openStudio}
            onTranscribe={() => void transcribeMedia()}
            onOpenBatch={() => {
              setBatchSelected([]);
              setBatchOpen(true);
            }}
            onScriptChange={handleScriptChange}
            onUseTranscript={useTranscriptAsScript}
            onOpenInEdit={() => changeMode("edit")}
            onNewProject={() => void createProject("Untitled Project")}
          />

          <EditWorkspace
            active={mode === "edit"}
            root={root}
            project={project}
            transcript={transcript}
            projectLanguage={projectLanguage.language}
            selection={selection}
            setSelection={setSelection}
            editing={editing}
            proposals={cleanup.proposals}
            acceptance={cleanup.acceptance}
            setProposals={() => undefined}
            setAcceptance={cleanup.setAcceptance}
            cleanup={cleanup}
            setMessage={setMessage}
            guard={guard}
            paneError={paneError}
            onDismissPaneError={() => setPaneError(null)}
            onTranscribe={() => void transcribeMedia()}
            onGoToIngest={() => changeMode("ingest")}
          />

          <DeliverWorkspace
            active={mode === "deliver"}
            root={root}
            project={project}
            transcript={transcript}
            sequenceId={editing.sequenceId}
            revision={revision}
            sourceWarning={editing.sourceWarning}
            paneError={paneError}
            onDismissPaneError={() => setPaneError(null)}
            guard={guard}
            setMessage={setMessage}
            setError={setError}
            onGoToIngest={() => changeMode("ingest")}
            onTranscribe={() => void transcribeMedia()}
          />

          <aside
            id="project-browser"
            className="sidebar"
            aria-label="Project browser"
            tabIndex={-1}
          >
            {paneError?.pane === "browser" && (
              <PaneAlert
                message={paneError.copy.message}
                detail={paneError.copy.detail}
                onDismiss={() => setPaneError(null)}
              />
            )}
            <ProjectBrowser
              path={browserPath}
              parent={browserParent}
              entries={browserEntries}
              loading={browserLoading}
              error={browserError}
              onCreate={(projectName) => void createProject(projectName)}
              onHome={() => void loadFolder()}
              onUp={() => {
                if (browserParent !== null) {
                  void loadFolder(browserParent);
                }
              }}
              onNavigate={(target) => {
                setBrowserLoading(true);
                void loadFolder(target).finally(() => setBrowserLoading(false));
              }}
              onOpen={(target) => {
                void openProjectAt(target);
              }}
              currentRoot={root}
            />
          </aside>
        </div>

        <StudioHost
          deps={{
            open: studioOpen,
            root,
            script,
            projectName: project?.name ?? null,
            language: projectLanguage.language,
            languageError: projectLanguage.error,
            onLanguageSave: projectLanguage.save,
            words: scriptWords,
            readTime: formatReadTime(readTimeSeconds(scriptWords)),
            reducedMotion,
            cameraAvailable,
            mode,
            paneError,
            resetPrompterRef,
            onClose: () => setStudioOpen(false),
            onOpenEdit: async (_takeId, jobRoot) => {
              if (jobRoot !== root) return;
              setStudioOpen(false);
              changeMode("edit");
              await loadTranscriptState(jobRoot);
            },
            onScriptChange: handleScriptChange,
            onUseTranscript: useTranscriptAsScript,
            onDismissError: () => setPaneError(null),
            setMessage,
            setJob,
            setProject,
            pollJob,
            guard,
          }}
        />

        {pickerOpen && (
          <MediaPicker
            path={pickerPath}
            parent={pickerParent}
            entries={pickerEntries}
            loading={pickerLoading}
            error={pickerError}
            onChoose={chooseMedia}
            onClose={() => setPickerOpen(false)}
            onHome={() => void loadPickerFolder()}
            onUp={() => {
              if (pickerParent !== null) {
                void loadPickerFolder(pickerParent);
              }
            }}
            onNavigate={(target) => void loadPickerFolder(target)}
          />
        )}

        {batchOpen && (
          <BatchDialog
            projects={batchProjects}
            selected={batchSelected}
            running={batchRunning}
            outcomes={batchOutcomes}
            onToggle={toggleBatch}
            onStart={() => void startBatch()}
            onClose={() => setBatchOpen(false)}
          />
        )}

        <JobStatusBar
          mediaLabel={hasMedia ? "Media loaded" : "No media"}
          message={message}
          error={error ?? saveNotice}
          onDismissError={error === null && editing.saveMessage !== null ? editing.dismissSaveMessage : undefined}
          announce={!studioOpen}
        />
      </main>
    </>
  );
}

/** Test-only render counter; undefined outside the test environment. */
export const __homeRenderCounter =
  process.env.NODE_ENV === "test"
    ? {
        get count(): number {
          return homeRenderCount;
        },
        reset(): void {
          homeRenderCount = 0;
        },
      }
    : undefined;
