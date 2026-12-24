import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from "react";
import type { JobRecord, ProjectDocument, TranscriptDocument } from "@verbal/core/browser";
import type { PreviewGeometry, PreviewPlan, PreviewTier } from "@verbal/compose";
import {
  applyAcceptedPatches,
  parsePatchResponse,
  parseStoryboard,
  storyboardFromTranscript,
  type StoryboardPatch,
} from "@verbal/storyboard";
import {
  DEFAULT_PRESET_ID,
  EXPORT_PRESETS,
  withPresetExtension,
  type ExportPresetId,
} from "@verbal/media/presets";
import type { PaneId } from "../hooks/use-studio";
import { errorCopyFor, exportRequestErrorCopy, type ErrorCopy } from "../lib/error-copy";
import { subscribePreviewBuild, subscribePreviewReady } from "../lib/preview-ready";
import {
  animaticUrl,
  ApiRefusalError,
  cancelJob,
  getJob,
  checkPrunableAssets as checkPrunableAssetsApi,
  deletePrunableAssets as deletePrunableAssetsApi,
  estimateImage as estimateImageApi,
  estimateVideo as estimateVideoApi,
  exportStoryboard as exportStoryboardApi,
  generateImage as generateImageApi,
  generateVideo as generateVideoApi,
  getPreviewPointer,
  getStoryboard,
  previewStoryboard,
  PreviewUnresolvedError,
  requestAnimatic,
  saveStoryboard as saveStoryboardApi,
  StoryboardConflictError,
  type MediaContext,
  type PreviewPointer,
  type StoryboardBrand,
  type StoryboardSnapshot,
} from "../lib/api-client";
import { useFocusReturn } from "../hooks/use-focus-return";
import { useJob, useJobActions } from "../hooks/use-job";
import { StoryboardPreview, previewUnresolvedMessage } from "./StoryboardPreview";
import { ExportControls } from "./ExportControls";
import { ReplaceConfirm } from "./ReplaceConfirm";
import { PatchReview } from "./PatchReview";
import { EmptyState } from "./EmptyState";
import { PaneAlert } from "./PaneAlert";

const GEOMETRY = { fps: 30, width: 1280, height: 720 };

/** A sensible export destination inside the project, so a path is never typed. */
function defaultOutputPath(
  projectRoot: string,
  projectName: string,
  presetId: ExportPresetId,
): string {
  const extension = EXPORT_PRESETS.find((preset) => preset.id === presetId)?.extension ?? "mp4";
  const name = projectName.trim().replace(/[\\/]+/g, "-") || "export";
  return `${projectRoot.replace(/\/+$/, "")}/exports/${name}.${extension}`;
}

export type DeliverWorkspaceProps = {
  /** True only while Export is the active mode; hides the pane, not the state. */
  active: boolean;
  root: string;
  project: ProjectDocument | null;
  transcript: TranscriptDocument | null;
  /** The sequence and revision that the Edit view shows (spec D9a). */
  sequenceId: string | null;
  revision: number | null;
  /** The linked-source warning of the Edit view, or null when the source is fine. */
  sourceWarning: string | null;
  paneError: { pane: PaneId; copy: ErrorCopy } | null;
  onDismissPaneError: () => void;
  guard: (run: () => Promise<void>, pane?: PaneId) => Promise<void>;
  setMessage: (message: string | null) => void;
  setError: (error: ErrorCopy | null) => void;
  onGoToIngest: () => void;
  onTranscribe: () => void;
};

/** One export request as it was sent, so Replace can send it again. */
type ExportRequest = {
  body: Parameters<typeof exportStoryboardApi>[0];
  context: MediaContext | undefined;
  projectName: string;
};

/** A refused export that waits for the answer to the Replace confirm. */
type ReplaceAsk = ExportRequest & { token: string; outputPath: string };

/** Which media the preview and the export read: the recording or the preview. */
export type PreviewSourceChoice = "recording" | "preview";

/**
 * True when two brand kits name the same cards, contact, and loudness.
 *
 * The snapshot comparison reads the same fields the plan, the animatic, and
 * the export send, so no other brand field can stale the shown plan.
 */
function sameBrand(left: StoryboardBrand, right: StoryboardBrand): boolean {
  return (
    left.title.text === right.title.text &&
    (left.title.subtitle ?? null) === (right.title.subtitle ?? null) &&
    left.outro.text === right.outro.text &&
    (left.outro.subtitle ?? null) === (right.outro.subtitle ?? null) &&
    left.contact.name === right.contact.name &&
    left.lowerThird.name === right.lowerThird.name &&
    left.loudnessLufs === right.loudnessLufs &&
    (left.music?.assetPath ?? null) === (right.music?.assetPath ?? null)
  );
}

/** True when two preview contexts name the same published preview. */
function sameContext(left: MediaContext | null, right: MediaContext | null): boolean {
  if (left === null || right === null) {
    return left === right;
  }
  return (
    left.kind === right.kind &&
    left.sourceId === right.sourceId &&
    left.sequenceId === right.sequenceId &&
    left.revision === right.revision &&
    left.transcriptVersion === right.transcriptVersion &&
    left.scriptRevision === right.scriptRevision &&
    (left.storyboardVersion ?? null) === (right.storyboardVersion ?? null)
  );
}

/** Shown when a cancel arrives after the export started to save its files. */
const TOO_LATE_MESSAGE = "It is too late to cancel. Verbal is saving the files.";

/** Shown next to Export and Play animatic while the shown plan is stale. */
const STALE_MESSAGE = "The brand settings changed. Reload the preview to use them.";

/**
 * Maps a preview read failure to one sentence with a next step.
 *
 * The raw text stays in `detail` for the error panel.
 */
export function previewReadErrorCopy(cause: unknown): ErrorCopy {
  const detail = cause instanceof Error ? cause.message : String(cause);
  const text = detail.toLowerCase();

  // The sentences of the server, by their start. A path can hold any words.
  if (text.startsWith("no preview has been published")) {
    return {
      message: "There is no preview yet. Make one with your voice first.",
      detail,
    };
  }
  if (text === "the context does not name the published preview") {
    return { message: "The preview is out of date. Make a new preview.", detail };
  }
  if (/^(the )?storyboard changed/.test(text)) {
    return { message: "The storyboard changed. Reload it, then preview again.", detail };
  }
  if (/^unknown revision\b|^revision \d+ does not exist\.?$/.test(text)) {
    return { message: "The preview revision is unknown. Make a new preview.", detail };
  }
  if (/^the preview (source|sequence) [^/]* is missing/.test(text)) {
    return { message: "The preview source is missing. Make a new preview.", detail };
  }
  return errorCopyFor(cause);
}

/**
 * The Export workspace: the storyboard preview, the advanced editors, and the
 * export panel. It owns every piece of storyboard and export state, so the
 * page only keeps project and session state.
 */
export function DeliverWorkspace({
  active,
  root,
  project,
  transcript,
  sequenceId,
  revision,
  sourceWarning,
  paneError,
  onDismissPaneError,
  guard,
  setMessage,
  setError,
  onGoToIngest,
  onTranscribe,
}: DeliverWorkspaceProps) {
  const { job, noAnswer } = useJob();
  const { setJob, pollJob } = useJobActions();
  const [dismissedWarning, setDismissedWarning] = useState<string | null>(null);
  const [storyboardText, setStoryboardText] = useState("");
  const [storyboardVersion, setStoryboardVersion] = useState<string | null>(null);
  const [conflict, setConflict] = useState<StoryboardSnapshot | null>(null);
  const [tier, setTier] = useState<PreviewTier>("fast");
  const [plan, setPlan] = useState<PreviewPlan | null>(null);
  /** Which source the shown plan was read with. */
  const [planChoice, setPlanChoice] = useState<PreviewSourceChoice | null>(null);
  /**
   * The exact inputs the shown plan was read with. The animatic and the
   * export of that plan use this snapshot, never the live settings.
   */
  const [planSnapshot, setPlanSnapshot] = useState<{
    brand: StoryboardBrand;
    includeBrand: boolean;
    geometry: PreviewGeometry;
    context: MediaContext | null;
  } | null>(null);
  /** The source the preview and the export read. */
  const [previewChoice, setPreviewChoice] = useState<PreviewSourceChoice>("recording");
  const [pointer, setPointer] = useState<PreviewPointer | null>(null);
  /** Set once the choice auto-switches to a fresh pointer; a manual pick wins after that. */
  const autoPreviewRef = useRef(false);
  /** The transcript the last render saw, for the pointer read's auto-switch. */
  const transcriptRef = useRef(transcript);
  useEffect(() => {
    transcriptRef.current = transcript;
  }, [transcript]);

  // A project without a transcript has no recording to preview, so a fresh
  // pointer selects the synthetic preview. A manual pick is never overridden.
  useEffect(() => {
    if (pointer === null || transcript !== null) {
      autoPreviewRef.current = false;
      return;
    }
    if (!autoPreviewRef.current) {
      autoPreviewRef.current = true;
      setPreviewChoice("preview");
    }
  }, [pointer, transcript]);
  /** The rendered animatic id of the shown preview, or null when none played yet. */
  const [animaticId, setAnimaticId] = useState<string | null>(null);
  const [animaticRoot, setAnimaticRoot] = useState<string | null>(null);
  const [animaticBusy, setAnimaticBusy] = useState(false);
  const [animaticJobId, setAnimaticJobId] = useState<string | null>(null);
  /** Unresolved scenes of the last preview read, by scene id to reason. */
  const [unresolved, setUnresolved] = useState<Readonly<Record<string, string>> | null>(null);
  const [previewChoiceError, setPreviewChoiceError] = useState<ErrorCopy | null>(null);
  const [patchText, setPatchText] = useState("");
  const [patches, setPatches] = useState<StoryboardPatch[]>([]);
  const [accepted, setAccepted] = useState<boolean[]>([]);
  const [outputPath, setOutputPath] = useState("");
  const [presetId, setPresetId] = useState<ExportPresetId>(DEFAULT_PRESET_ID);
  const [prunable, setPrunable] = useState<string[] | null>(null);
  const [brand, setBrand] = useState({
    title: "",
    outro: "",
    contact: "",
    loudness: -16,
  });
  const [includeBrand, setIncludeBrand] = useState(true);
  const [imageSceneId, setImageSceneId] = useState("");
  const [imagePrompt, setImagePrompt] = useState("");
  const [imageCost, setImageCost] = useState<number | null>(null);
  const [videoSceneId, setVideoSceneId] = useState("");
  const [videoPrompt, setVideoPrompt] = useState("");
  const [videoSeconds, setVideoSeconds] = useState(4);
  const [videoCost, setVideoCost] = useState<number | null>(null);
  const [requestError, setRequestError] = useState<ErrorCopy | null>(null);
  const [replaceAsk, setReplaceAsk] = useState<ReplaceAsk | null>(null);
  // A confirm belongs to the project that asked. It leaves in the same draw
  // that shows another project, so no click can reach it there.
  if (replaceAsk !== null && replaceAsk.body.root !== root) {
    setReplaceAsk(null);
  }
  /** The confirm that already has its answer. State is too late for a second click. */
  const answeredRef = useRef<ReplaceAsk | null>(null);
  /** The confirm whose Replace request and job are still on their way. */
  const [replacing, setReplacing] = useState<ReplaceAsk | null>(null);
  /** The project of the last export that this panel started. */
  const [exportOwner, setExportOwner] = useState<{
    jobId: string;
    root: string;
    name: string;
  } | null>(null);
  /** The running export that refused a cancel, because it saves its files. */
  const [publishingJobId, setPublishingJobId] = useState<string | null>(null);
  const exportButtonRef = useRef<HTMLButtonElement>(null);
  const exportPanelRef = useRef<HTMLElement>(null);
  const returnFocusToExport = useFocusReturn({
    asking: replaceAsk !== null,
    waiting: replacing !== null && replacing.body.root === root,
    button: exportButtonRef,
    holder: exportPanelRef,
  });

  // What the export reads belongs to one project. Another project sets it in the
  // draw that shows it, so no click on Export can pair it with the earlier one.
  const [shownRoot, setShownRoot] = useState(root);
  if (shownRoot !== root) {
    setShownRoot(root);
    setPlanSnapshot(null);
    setPointer(null);
    setPreviewChoice("recording");
  }
  // A new project resets the title card to the project name, keeping the other
  // card fields. Reopening the same project keeps any edited title.
  const [titleRoot, setTitleRoot] = useState<string | null>(null);
  if (project !== null && titleRoot !== root) {
    setTitleRoot(root);
    setBrand((current) => ({ ...current, title: project.name }));
  }
  // A new project resets the export destination to its default path. A preset
  // change swaps the extension instead, so the typed path is kept.
  const [destinationRoot, setDestinationRoot] = useState<string | null>(null);
  if (project === null || root === "") {
    if (destinationRoot !== null) {
      setDestinationRoot(null);
    }
  } else if (destinationRoot !== root) {
    setDestinationRoot(root);
    setOutputPath(defaultOutputPath(root, project.name, presetId));
  }
  const rootRef = useRef(root);
  /** One id per pointer read; a newer pointer read or project retires older ones. */
  const pointerGen = useRef(0);
  /** One id per plan request; a newer plan or project retires older ones. */
  const planGen = useRef(0);
  /** One id per animatic render; a newer render, plan, or project retires older ones. */
  const animaticGen = useRef(0);
  /** One id per export; a newer export or project retires older ones. */
  const exportGen = useRef(0);

  /** A reply must be dropped once its own family moves on or the project changes. */
  function isStaleFamily(counter: RefObject<number>, gen: number, targetRoot: string): boolean {
    return counter.current !== gen || rootRef.current !== targetRoot;
  }

  /** Starts one async request in a family; older completions of that family drop. */
  function beginFamily(counter: RefObject<number>): number {
    counter.current += 1;
    return counter.current;
  }

  /** A reply for this root must be dropped once another project is open. */
  function isStaleRoot(targetRoot: string): boolean {
    return rootRef.current !== targetRoot;
  }

  // A layout effect: a click that follows the draw reads these refs.
  useLayoutEffect(() => {
    rootRef.current = root;
    // A new project retires every in-flight reply: later completions carry
    // the older generation and are dropped where they land.
    pointerGen.current += 1;
    planGen.current += 1;
    animaticGen.current += 1;
    exportGen.current += 1;
  }, [root]);

  /** Loads the published preview pointer, or clears it when there is none. */
  const loadPointer = useCallback(async (targetRoot: string): Promise<void> => {
    const gen = beginFamily(pointerGen);
    try {
      const next = await getPreviewPointer(targetRoot);
      if (isStaleFamily(pointerGen, gen, targetRoot)) {
        return;
      }
      setPointer(next);
      // Switch in the same update as the pointer, so a project without a
      // transcript never shows "No Transcript Yet" next to the choice.
      if (next !== null && transcriptRef.current === null && !autoPreviewRef.current) {
        autoPreviewRef.current = true;
        setPreviewChoice("preview");
      }
    } catch {
      if (isStaleFamily(pointerGen, gen, targetRoot)) {
        return;
      }
      setPointer(null);
    }
  }, []);

  // Refetch the pointer when Deliver opens, when the project changes, and when
  // a preview build finishes. A failed read clears the choice, never an error.
  useEffect(() => {
    if (!active || root === "") {
      return;
    }
    // Each read takes its own pointer generation, so only a newer read or a
    // project change retires it; plan, animatic, and export requests never do.
    const refresh = () => {
      void loadPointer(root);
    };
    refresh();
    const unsubscribe = subscribePreviewReady(root, refresh);
    return unsubscribe;
  }, [active, root, loadPointer]);

  // Watches preview builds across workspaces: the panel unmounts when the
  // creator leaves Edit, but Deliver stays mounted and refetches the pointer
  // when a tracked build finishes. Failures stay with the panel.
  const pollJobRef = useRef(pollJob);
  pollJobRef.current = pollJob;
  useEffect(() => {
    if (root === "") {
      return;
    }
    return subscribePreviewBuild(root, (jobId) => {
      const targetRoot = root;
      void (async () => {
        try {
          const finished = await pollJobRef.current(jobId);
          // Pointer reads made while the build ran do not retire it: a done
          // build always starts a fresh read for the project still open.
          if (finished.status !== "done" || isStaleRoot(targetRoot)) {
            return;
          }
          await loadPointer(targetRoot);
        } catch {
          // The preview panel owns the failure copy.
        }
      })();
    });
  }, [root, loadPointer]);

  // A new preview pointer renders a new animatic; the old player is stale.
  // A new plan snapshot retires the animatic rendered for the old one: after
  // a reload nothing plays until a new Play finishes for the new snapshot.
  const pointerIdentity = pointer?.previewIdentity ?? "";
  useEffect(() => {
    queueMicrotask(() => setAnimaticId(null));
  }, [pointerIdentity, planSnapshot]);

  // Load the storyboard for the open project, and restore the fast preview so
  // Deliver is not empty after a reload. The fast tier never starts a render.
  // A new root drops the old plan and preview choice before anything below
  // reads them for a request. Without a transcript there is no recording to
  // restore; the synthetic preview renders on demand through the preview
  // choice instead.
  const loadedRootRef = useRef<string | null>(null);
  useEffect(() => {
    if (root === "") {
      return;
    }
    if (loadedRootRef.current === root && plan !== null) {
      return;
    }
    // A new project starts empty: every project-bound value resets, and the
    // root bump above already retired every family for the old root. A
    // same-root reload retires the in-flight plan and animatic instead.
    const isNewRoot = loadedRootRef.current !== root;
    loadedRootRef.current = root;
    if (!isNewRoot) {
      beginFamily(planGen);
      beginFamily(animaticGen);
    }
    const gen = planGen.current;
    setPlan(null);
    setPlanChoice(null);
    setPlanSnapshot(null);
    setUnresolved(null);
    setPointer(null);
    setPreviewChoice("recording");
    setAnimaticId(null);
    setAnimaticBusy(false);
    setAnimaticJobId(null);
    setPreviewChoiceError(null);
    setRequestError(null);

    let cancelled = false;
    void (async () => {
      setStoryboardVersion(null);
      setConflict(null);
      try {
        const snapshot = await getStoryboard(root);
        if (cancelled || isStaleFamily(planGen, gen, root)) {
          return;
        }
        setStoryboardText(JSON.stringify(snapshot.document, null, 2));
        setStoryboardVersion(snapshot.version);
        if (snapshot.document.scenes.length === 0 || transcript === null) {
          return;
        }
        setTier("fast");
        try {
          const next = await previewStoryboard({
            root,
            tier: "fast",
            version: 1,
            geometry: GEOMETRY,
          });
          if (cancelled || isStaleFamily(planGen, gen, root)) {
            return;
          }
          setPlan(next);
          setPlanChoice("recording");
          setPlanSnapshot({
            brand: exportBrand(),
            includeBrand,
            geometry: GEOMETRY,
            context: null,
          });
        } catch {
          // The Render Preview button stays as the way to try again.
        }
      } catch {
        // The storyboard is optional; Deliver shows its empty state.
      }
    })();

    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [root, transcript, plan]);

  const exportJob = job !== null && job.kind === "export" ? job : null;
  const exportRunning =
    exportJob !== null && (exportJob.status === "queued" || exportJob.status === "running");
  const transcribing =
    job !== null &&
    job.kind === "transcribe" &&
    (job.status === "queued" || job.status === "running");

  /** A parsed, empty storyboard is the first-run Deliver state. */
  const storyboardEmpty = useMemo(() => {
    try {
      return parseStoryboard(storyboardText).scenes.length === 0;
    } catch {
      return false;
    }
  }, [storyboardText]);

  /**
   * Saves the local document with the version the user loaded.
   *
   * A conflict keeps the local text and the old version, so a later save still
   * conflicts until the user reloads or tells us what to do.
   */
  async function persistStoryboard(
    document: ReturnType<typeof parseStoryboard>,
    successMessage: string,
  ): Promise<boolean> {
    if (storyboardVersion === null) {
      throw new Error("The storyboard is still loading. Try again in a moment.");
    }
    const targetRoot = root;
    const sentText = storyboardText;

    try {
      const saved = await saveStoryboardApi(targetRoot, document, storyboardVersion);
      if (isStaleRoot(targetRoot)) {
        return false;
      }
      setStoryboardText((current) =>
        current === sentText ? JSON.stringify(saved.document, null, 2) : current,
      );
      setStoryboardVersion(saved.version);
      setConflict(null);
      setMessage(successMessage);
      return true;
    } catch (cause) {
      if (isStaleRoot(targetRoot)) {
        return false;
      }
      if (cause instanceof StoryboardConflictError) {
        setConflict(cause.current);
        setMessage(null);
        return false;
      }
      throw cause;
    }
  }

  function reloadStoryboard() {
    return guard(async () => {
      const targetRoot = root;
      const snapshot = await getStoryboard(targetRoot);
      if (isStaleRoot(targetRoot)) {
        return;
      }
      setStoryboardText(JSON.stringify(snapshot.document, null, 2));
      setStoryboardVersion(snapshot.version);
      setConflict(null);
      setMessage("Storyboard reloaded");
    });
  }

  /** The creator's brand kit, shared by the plan, the animatic, and the export. */
  function exportBrand(): StoryboardBrand {
    return {
      title: { text: includeBrand ? brand.title : project?.name ?? "Export" },
      outro: { text: brand.outro },
      contact: { name: brand.contact },
      lowerThird: { name: brand.contact },
      loudnessLufs: brand.loudness,
    };
  }

  /**
   * The brand that the shown plan stands for. The first plan of a project can be
   * read before the form holds the title, so its snapshot holds none. That is
   * not a creator edit: while the form shows the project name, an empty snapshot
   * title means that name.
   */
  function snapshotBrand(snapshot: { brand: StoryboardBrand }): StoryboardBrand {
    const liveTitle = exportBrand().title.text;
    return snapshot.brand.title.text === "" && project !== null && liveTitle === project.name
      ? { ...snapshot.brand, title: { text: liveTitle } }
      : snapshot.brand;
  }

  function preview(nextTier: PreviewTier, choice: PreviewSourceChoice = previewChoice) {
    return guard(async () => {
      const targetRoot = root;
      const gen = beginFamily(planGen);
      // A new plan supersedes any animatic render of the old one.
      beginFamily(animaticGen);
      setTier(nextTier);
      setPreviewChoiceError(null);
      // The player and its busy state belong to the old plan.
      setAnimaticId(null);
      setAnimaticBusy(false);
      setAnimaticJobId(null);
      if (choice === "preview") {
        if (pointer === null || storyboardVersion === null) {
          setPreviewChoiceError({
            message: "The preview is still loading. Try again in a moment.",
            detail: "",
          });
          return;
        }
        const context: MediaContext = {
          kind: "preview",
          sourceId: pointer.sourceId,
          sequenceId: pointer.sequenceId,
          revision: pointer.revision,
          transcriptVersion: pointer.transcriptVersion,
          scriptRevision: pointer.scriptRevision,
          storyboardVersion,
        };
        const brand = exportBrand();
        try {
          const next = await previewStoryboard(
            {
              root: targetRoot,
              tier: nextTier,
              version: (plan?.version ?? 0) + 1,
              geometry: GEOMETRY,
              brand,
              includeBrand,
            },
            context,
          );
          if (isStaleFamily(planGen, gen, targetRoot)) {
            return;
          }
          setPlan(next);
          setPlanChoice("preview");
          setPlanSnapshot({ brand, includeBrand, geometry: GEOMETRY, context });
          setUnresolved(null);
        } catch (cause) {
          if (isStaleFamily(planGen, gen, targetRoot)) {
            return;
          }
          if (cause instanceof PreviewUnresolvedError) {
            // The old plan stays on screen, marked with the unresolved scenes.
            setUnresolved(cause.reasons);
            setPreviewChoiceError({
              message: "Some scenes cannot be previewed with the synthetic voice.",
              detail: cause.message,
            });
            return;
          }
          const copy = previewReadErrorCopy(cause);
          setPreviewChoiceError(copy);
          if (copy.message.startsWith("There is no preview yet")) {
            setPointer(null);
          }
          if (copy.message.startsWith("The preview is out of date")) {
            void loadPointer(targetRoot);
          }
        }
        return;
      }
      const next = await previewStoryboard({
        root: targetRoot,
        tier: nextTier,
        version: (plan?.version ?? 0) + 1,
        geometry: GEOMETRY,
      });
      if (isStaleFamily(planGen, gen, targetRoot)) {
        return;
      }
      setPlan(next);
      setPlanChoice("recording");
      setPlanSnapshot({ brand: exportBrand(), includeBrand, geometry: GEOMETRY, context: null });
      setUnresolved(null);
    });
  }

  /** Switches the preview and the export between the recording and the preview. */
  function choosePreviewSource(choice: PreviewSourceChoice) {
    setPreviewChoice(choice);
    setAnimaticId(null);
    void preview(tier, choice);
  }

  /** Renders the synthetic preview into a cached animatic and plays it. */
  function playAnimatic() {
    return guard(async () => {
      const targetRoot = root;
      const gen = beginFamily(animaticGen);
      setPreviewChoiceError(null);
      // The animatic renders the shown plan, so it reads the snapshot the
      // plan was read with, never the live settings.
      const snapshot = planSnapshot !== null && planSnapshot.context !== null ? planSnapshot : null;
      const context = snapshot?.context ?? previewExportContext();
      if (context === undefined) {
        setPreviewChoiceError({
          message: "The preview is still loading. Try again in a moment.",
          detail: "",
        });
        return;
      }
      const brand = snapshot === null ? exportBrand() : snapshotBrand(snapshot);
      const include = snapshot?.includeBrand ?? includeBrand;
      setAnimaticId(null);
      setAnimaticJobId(null);
      setAnimaticBusy(true);
      try {
        const res = await requestAnimatic({
          root: targetRoot,
          context,
          brand,
          includeBrand: include,
          geometry: GEOMETRY,
        });
        if (isStaleFamily(animaticGen, gen, targetRoot)) {
          return;
        }
        // The player mounts only once the file is on disk: a <video> element
        // never retries a src that 404s while the job was still running.
        if ("jobId" in res) {
          setAnimaticJobId(res.jobId);
          const finished = await pollJob(res.jobId);
          if (isStaleFamily(animaticGen, gen, targetRoot)) {
            return;
          }
          if (finished.status !== "done") {
            setPreviewChoiceError({
              message: "The animatic could not be rendered. Try again.",
              detail: finished.error ?? "",
            });
            return;
          }
        }
        setAnimaticRoot(targetRoot);
        setAnimaticId(res.animaticId);
      } catch (cause) {
        if (isStaleFamily(animaticGen, gen, targetRoot)) {
          return;
        }
        setAnimaticId(null);
        setPreviewChoiceError({
          message: "The animatic could not be rendered. Try again.",
          detail: cause instanceof Error ? cause.message : String(cause),
        });
      } finally {
        // A superseded render never clears the busy state: the newer plan
        // request or project already owns it.
        if (!isStaleFamily(animaticGen, gen, targetRoot)) {
          setAnimaticBusy(false);
          setAnimaticJobId(null);
        }
      }
    });
  }

  /** Builds the first storyboard from the transcript, then previews it. */
  function createStoryboard() {
    return guard(async () => {
      if (transcript === null) {
        return;
      }

      const document = storyboardFromTranscript(transcript);
      const created =
        `Created ${document.scenes.length} ${
          document.scenes.length === 1 ? "scene" : "scenes"
        } from the transcript`;
      if (await persistStoryboard(document, created)) {
        await preview("full");
      }
    });
  }

  function saveStoryboard() {
    return guard(async () => {
      const document = parseStoryboard(storyboardText);
      await persistStoryboard(document, "Storyboard saved");
    });
  }

  function checkPrunableAssets() {
    return guard(async () => {
      const result = await checkPrunableAssetsApi(root);
      setPrunable(result.plan.prune);
      setMessage(
        result.plan.prune.length === 0
          ? "No generated assets are prunable"
          : `${result.plan.prune.length} generated assets are prunable`,
      );
    });
  }

  function deletePrunableAssets() {
    return guard(async () => {
      const result = await deletePrunableAssetsApi(root);
      setPrunable(null);
      setMessage(`Deleted ${result.deleted.length} generated assets`);
    });
  }

  function parsePatches() {
    try {
      const parsed = parsePatchResponse(patchText);
      setPatches(parsed);
      setAccepted(parsed.map(() => true));
      setError(null);
      setMessage(`${parsed.length} hunks parsed`);
    } catch (cause) {
      setError(errorCopyFor(cause));
    }
  }

  function applyPatches() {
    return guard(async () => {
      const document = parseStoryboard(storyboardText);
      const next = applyAcceptedPatches(document, patches, accepted);
      if (await persistStoryboard(next, "Patches applied")) {
        setPatches([]);
        setAccepted([]);
      }
    });
  }

  /** The preview context of the chosen source, or undefined for a recording export. */
  function previewExportContext(): MediaContext | undefined {
    if (previewChoice !== "preview" || pointer === null || storyboardVersion === null) {
      return undefined;
    }
    return {
      kind: "preview",
      sourceId: pointer.sourceId,
      sequenceId: pointer.sequenceId,
      revision: pointer.revision,
      transcriptVersion: pointer.transcriptVersion,
      scriptRevision: pointer.scriptRevision,
      storyboardVersion,
    };
  }

  /** True while the export must read the preview instead of the recording. */
  const previewExport = previewChoice === "preview" && pointer !== null;
  const previewExportBlocked = previewChoice === "preview" && previewExportContext() === undefined;

  /**
   * True while the brand or the context changed after the shown plan was
   * read. The player hides and the animatic and export actions stay
   * disabled until the preview is reloaded; changing the settings back
   * clears the mark at once.
   */
  const planStale =
    planSnapshot !== null &&
    (planSnapshot.includeBrand !== includeBrand ||
      !sameBrand(snapshotBrand(planSnapshot), exportBrand()) ||
      !sameContext(planSnapshot.context, previewExportContext() ?? null));

  function exportStoryboard() {
    return guard(async () => {
      const targetRoot = root;
      const gen = beginFamily(exportGen);
      setRequestError(null);
      setMessage(null);
      // The export renders the shown plan, so it reads the snapshot the plan
      // was read with, never the live settings.
      const snapshot = planSnapshot;
      const context = snapshot?.context ?? previewExportContext();
      if (previewChoice === "preview" && context === undefined) {
        setRequestError({
          message: "The preview is still loading. Try again in a moment.",
          detail: "",
        });
        setMessage("Export failed");
        return;
      }
      const exportSequenceId = context?.sequenceId ?? sequenceId;
      const exportRevision = context?.revision ?? revision;
      if (exportSequenceId === null || exportRevision === null) {
        setRequestError({
          message: "Open a transcript before exporting",
          detail: "The export needs the sequence that the Edit view shows.",
        });
        setMessage("Export failed");
        return;
      }
      await sendExport(
        {
          body: {
            root: targetRoot,
            sequenceId: exportSequenceId,
            revision: exportRevision,
            outputPath,
            preset: presetId,
            includeBrand: snapshot?.includeBrand ?? includeBrand,
            brand: snapshot === null ? exportBrand() : snapshotBrand(snapshot),
            geometry: GEOMETRY,
          },
          context,
          projectName: project?.name ?? "",
        },
        gen,
      );
    });
  }

  /**
   * Sends one export request and follows its job. An answer for an older export
   * or for another project changes nothing.
   */
  async function sendExport(request: ExportRequest, gen: number) {
    const targetRoot = request.body.root;
    let record: JobRecord;
    try {
      record = await exportStoryboardApi(request.body, request.context);
    } catch (cause) {
      if (isStaleFamily(exportGen, gen, targetRoot)) {
        return;
      }
      if (
        cause instanceof ApiRefusalError &&
        cause.code === "destination-exists" &&
        cause.token !== undefined &&
        cause.outputPath !== undefined
      ) {
        setReplaceAsk({ ...request, token: cause.token, outputPath: cause.outputPath });
        return;
      }
      setRequestError(exportRequestErrorCopy(cause));
      setMessage("Export failed");
      return;
    }
    if (isStaleFamily(exportGen, gen, targetRoot)) {
      return;
    }
    setExportOwner({ jobId: record.id, root: targetRoot, name: request.projectName });
    setJob(record);
    // The export panel shows this job, and says when Verbal does not answer.
    const finished = await pollJob(record.id, { keepWaiting: true });
    if (isStaleFamily(exportGen, gen, targetRoot)) {
      return;
    }
    const result = finished.result as { outputPath?: string } | null;
    if (result?.outputPath !== undefined) {
      setOutputPath(result.outputPath);
    }
  }

  /** Closes the confirm. False when it already had its answer. */
  function answerReplace(ask: ReplaceAsk): boolean {
    if (answeredRef.current === ask) {
      return false;
    }
    answeredRef.current = ask;
    setReplaceAsk(null);
    return true;
  }

  /** Sends the refused request again, with the consent. */
  function replaceExisting(ask: ReplaceAsk) {
    if (!answerReplace(ask)) {
      return;
    }
    setReplacing(ask);
    void guard(async () => {
      setRequestError(null);
      setMessage(null);
      try {
        await sendExport(
          {
            body: { ...ask.body, replaceToken: ask.token },
            context: ask.context,
            projectName: ask.projectName,
          },
          beginFamily(exportGen),
        );
      } finally {
        setReplacing((current) => (current === ask ? null : current));
      }
    });
  }

  /** Cancels the running export; the focus goes back to Export when it ends. */
  function cancelExport(jobId: string) {
    returnFocusToExport();
    void guard(async () => {
      const show = (record: JobRecord) =>
        setJob((current) => (current?.id === record.id ? record : current));
      try {
        show(await cancelJob(jobId));
        return;
      } catch (cause) {
        const status = (cause as { status?: unknown }).status;
        // The server does not know the job, so it cannot be running.
        if (status === 404) setJob((current) => (current?.id === jobId ? null : current));
        if (status !== 409) throw cause;
      }
      // Refused: the job ended already, or it saves its files now.
      const record = await getJob(jobId);
      show(record);
      if (record.status === "queued" || record.status === "running") {
        setPublishingJobId(jobId);
        // The panel shows the sentence, so the status line only reads it out.
        setMessage(`\n${TOO_LATE_MESSAGE}`);
        // The earlier watch can have ended with an error.
        await pollJob(jobId, { keepWaiting: true });
      }
    });
  }

  function estimateImage() {
    return guard(async () => {
      const targetRoot = root;
      const result = await estimateImageApi(targetRoot, imageSceneId, imagePrompt);
      if (isStaleRoot(targetRoot)) {
        return;
      }
      setImageCost(result.estimate);
      setMessage(`Estimated cost: $${result.estimate.toFixed(2)} (${result.provider})`);
    });
  }

  function generateImage() {
    return guard(async () => {
      const targetRoot = root;
      const result = await generateImageApi(targetRoot, imageSceneId, imagePrompt);
      const snapshot = await getStoryboard(targetRoot);
      if (isStaleRoot(targetRoot)) {
        return;
      }
      setStoryboardText(JSON.stringify(snapshot.document, null, 2));
      setStoryboardVersion(snapshot.version);
      setConflict(null);
      setImageCost(result.cost);
      setMessage(
        `Generated image ${result.assetId.slice(0, 8)} for $${result.cost.toFixed(2)}`,
      );
    });
  }

  function estimateVideo() {
    return guard(async () => {
      const targetRoot = root;
      const result = await estimateVideoApi(
        targetRoot,
        videoSceneId,
        videoPrompt,
        videoSeconds,
      );
      if (isStaleRoot(targetRoot)) {
        return;
      }
      setVideoCost(result.estimate);
      setMessage(`Estimated clip cost: $${result.estimate.toFixed(2)} (${result.provider})`);
    });
  }

  function generateVideo() {
    return guard(async () => {
      const targetRoot = root;
      const record = await generateVideoApi(targetRoot, videoSceneId, videoPrompt, videoSeconds);
      if (isStaleRoot(targetRoot)) {
        return;
      }
      setJob(record);
      await pollJob(record.id);
      if (isStaleRoot(targetRoot)) {
        return;
      }

      const snapshot = await getStoryboard(targetRoot);
      if (isStaleRoot(targetRoot)) {
        return;
      }
      setStoryboardText(JSON.stringify(snapshot.document, null, 2));
      setStoryboardVersion(snapshot.version);
      setConflict(null);
      setMessage("Clip generated");
    });
  }

  if (!active) {
    return null;
  }

  return (
    <>
      <section className="stage" aria-label="deliver workspace">
        <div className="stage__scroll">
          <header className="stage__head">
            <div>
              <h2>Export</h2>
              <p className="stage__sub">Preview the cut, then export it.</p>
            </div>
          </header>

          {paneError?.pane === "deliver" && (
            <PaneAlert
              message={paneError.copy.message}
              detail={paneError.copy.detail}
              onDismiss={onDismissPaneError}
            />
          )}

          {sourceWarning !== null && sourceWarning !== dismissedWarning && (
            <PaneAlert
              message={sourceWarning}
              onDismiss={() => setDismissedWarning(sourceWarning)}
            />
          )}

          {conflict !== null && (
            <PaneAlert
              message="The storyboard changed since it was loaded. Your draft is still here."
              detail="Save again would conflict. Reload the saved storyboard to continue from it."
              action={{
                label: "Reload Storyboard",
                onClick: () => void reloadStoryboard(),
              }}
              onDismiss={() => setConflict(null)}
            />
          )}

          {pointer !== null && project !== null && (
            <div className="preview__tiers" role="group" aria-label="Preview source">
              <button
                type="button"
                className="preview__tier"
                aria-pressed={previewChoice === "recording"}
                onClick={() => choosePreviewSource("recording")}
              >
                Recording
              </button>
              <button
                type="button"
                className="preview__tier"
                aria-pressed={previewChoice === "preview"}
                onClick={() => choosePreviewSource("preview")}
              >
                Preview (synthetic voice)
              </button>
            </div>
          )}

          {previewChoiceError !== null && (
            <PaneAlert
              message={previewChoiceError.message}
              detail={previewChoiceError.detail}
              onDismiss={() => setPreviewChoiceError(null)}
            />
          )}

          {unresolved !== null && (
            <div className="pane-alert" role="alert">
              <p className="pane-alert__message">
                Some scenes name unresolved anchors. Resolve each scene before the preview.
              </p>
              <ul className="pane-alert__detail">
                {Object.entries(unresolved).map(([sceneId, reason]) => (
                  <li key={sceneId}>
                    <span>{sceneId}: </span>
                    <span>{previewUnresolvedMessage(reason)}</span>
                  </li>
                ))}
              </ul>
              <div className="toolbar">
                <button
                  type="button"
                  className="button button--ghost"
                  onClick={() => setUnresolved(null)}
                >
                  Dismiss
                </button>
              </div>
            </div>
          )}

          {project === null ? (
            <EmptyState
              title="No Project Open"
              body="Open a project in Ingest to build its storyboard."
              action={{ label: "Go to Ingest", onClick: onGoToIngest }}
            />
          ) : transcript === null && previewChoice !== "preview" ? (
            <EmptyState
              title="No Transcript Yet"
              body="Transcribe the take here to build a storyboard."
              action={{
                label: transcribing ? "Transcribing…" : "Transcribe",
                onClick: () => {
                  if (!transcribing) {
                    onTranscribe();
                  }
                },
              }}
            />
          ) : plan === null ? (
            <EmptyState
              title={storyboardEmpty ? "No Scenes Yet" : "No Preview Yet"}
              body={
                storyboardEmpty
                  ? "Build one scene per transcript segment, then preview the cut."
                  : "Render a preview to see the storyboard scenes."
              }
              action={
                storyboardEmpty && transcript !== null
                  ? { label: "Create Storyboard", onClick: () => void createStoryboard() }
                  : { label: "Render Preview", onClick: () => void preview("full") }
              }
            />
          ) : (
            <div className="card card--flush">
              <StoryboardPreview
                plan={plan}
                tier={tier}
                onTierChange={preview}
                synthetic={planChoice === "preview"}
                output={plan.output}
                unresolved={unresolved ?? undefined}
                onPlayAnimatic={planChoice === "preview" ? playAnimatic : null}
                animaticBusy={animaticBusy}
                animaticDisabled={planStale}
                animaticNote={planStale ? STALE_MESSAGE : null}
                animaticProgress={
                  animaticJobId !== null && job !== null && job.id === animaticJobId
                    ? Math.round(job.progress * 100)
                    : null
                }
                animaticUrl={
                  animaticId === null || animaticRoot !== root || planStale
                    ? null
                    : animaticUrl(root, animaticId)
                }
              />
            </div>
          )}

          <details className="disclosure">
            <summary>Advanced: Storyboard Document</summary>
            <p className="muted">Edit the storyboard JSON directly.</p>
            <textarea
              className="editor"
              aria-label="Storyboard JSON"
              value={storyboardText}
              onChange={(event) => setStoryboardText(event.target.value)}
              spellCheck={false}
            />
            <div className="toolbar">
              <button
                type="button"
                className="button button--primary"
                onClick={saveStoryboard}
                disabled={project === null}
              >
                Save Storyboard
              </button>
              <button
                type="button"
                className="button button--ghost"
                onClick={checkPrunableAssets}
                disabled={project === null}
              >
                Check Prunable Assets
              </button>
              {prunable !== null && prunable.length > 0 && (
                <button
                  type="button"
                  className="button button--ghost"
                  onClick={deletePrunableAssets}
                >
                  Delete {prunable.length} assets
                </button>
              )}
            </div>
          </details>

          <details className="disclosure">
            <summary>Generate Assets</summary>
            <div className="form-grid">
              <fieldset className="fieldset">
                <legend>Image</legend>
                <label className="field">
                  Image Scene
                  <input
                    autoComplete="off"
                    value={imageSceneId}
                    onChange={(event) => setImageSceneId(event.target.value)}
                    placeholder="g1"
                  />
                </label>
                <label className="field">
                  Image Prompt
                  <input
                    autoComplete="off"
                    value={imagePrompt}
                    onChange={(event) => setImagePrompt(event.target.value)}
                    placeholder="A diagram of the pipeline…"
                  />
                </label>
                <div className="toolbar">
                  <button
                    type="button"
                    className="button button--ghost"
                    onClick={estimateImage}
                    disabled={project === null}
                  >
                    Estimate Image
                  </button>
                  <button
                    type="button"
                    className="button button--primary"
                    onClick={generateImage}
                    disabled={project === null || imageCost === null}
                  >
                    Generate Image
                  </button>
                </div>
                {imageCost !== null && (
                  <p className="muted">Cost per image: ${imageCost.toFixed(2)}</p>
                )}
              </fieldset>

              <fieldset className="fieldset">
                <legend>Video</legend>
                <label className="field">
                  Video Scene
                  <input
                    autoComplete="off"
                    value={videoSceneId}
                    onChange={(event) => setVideoSceneId(event.target.value)}
                    placeholder="v1"
                  />
                </label>
                <label className="field">
                  Video Prompt
                  <input
                    autoComplete="off"
                    value={videoPrompt}
                    onChange={(event) => setVideoPrompt(event.target.value)}
                    placeholder="A rotating 3D diagram…"
                  />
                </label>
                <label className="field">
                  Clip Seconds
                  <input
                    autoComplete="off"
                    type="number"
                    min={1}
                    max={60}
                    value={videoSeconds}
                    onChange={(event) => setVideoSeconds(Number(event.target.value))}
                  />
                </label>
                <div className="toolbar">
                  <button
                    type="button"
                    className="button button--ghost"
                    onClick={estimateVideo}
                    disabled={project === null}
                  >
                    Estimate Video
                  </button>
                  <button
                    type="button"
                    className="button button--primary"
                    onClick={generateVideo}
                    disabled={project === null || videoCost === null}
                  >
                    Generate Video
                  </button>
                </div>
                {videoCost !== null && (
                  <p className="muted">Clip cost: ${videoCost.toFixed(2)}</p>
                )}
              </fieldset>
            </div>
          </details>

          <details className="disclosure">
            <summary>Review Feedback</summary>
            <textarea
              className="editor"
              aria-label="Patch JSON"
              value={patchText}
              onChange={(event) => setPatchText(event.target.value)}
              placeholder='{"patches":[{"type":"remove","sceneId":"s1"}]}'
              spellCheck={false}
            />
            <div className="toolbar">
              <button type="button" className="button button--ghost" onClick={parsePatches}>
                Parse Patches
              </button>
            </div>
            {patches.length > 0 && (
              <PatchReview
                patches={patches}
                accepted={accepted}
                onToggle={(index) =>
                  setAccepted((current) =>
                    current.map((value, position) => (position === index ? !value : value)),
                  )
                }
                onApply={applyPatches}
                onReject={() => {
                  setPatches([]);
                  setAccepted([]);
                }}
              />
            )}
          </details>
        </div>
      </section>

      <aside className="inspector" aria-label="Inspector">
        <section
          ref={exportPanelRef}
          id="export-panel"
          tabIndex={-1}
          className="inspector__section"
          aria-label="Export"
        >
          <h3>Export</h3>
          <label className="field">
            Output File
            <input
              autoComplete="off"
              title={outputPath}
              value={outputPath}
              onChange={(event) => setOutputPath(event.target.value)}
              placeholder="/home/you/Verbal/demo/exports/final.mp4…"
            />
            {outputPath.trim() !== "" && (
              <span className="field__hint" title={outputPath}>
                {outputPath.split(/[\\/]/).filter(Boolean).slice(-1)[0]}
              </span>
            )}
          </label>
          <label className="field">
            Preset
            <select
              value={presetId}
              onChange={(event) => {
                const next = event.target.value as ExportPresetId;
                setPresetId(next);

                const preset = EXPORT_PRESETS.find((entry) => entry.id === next);
                if (preset !== undefined && outputPath.trim() !== "") {
                  setOutputPath(withPresetExtension(outputPath, preset));
                }
              }}
            >
              {EXPORT_PRESETS.filter((preset) => preset.id !== "podcast-audio").map((preset) => (
                <option key={preset.id} value={preset.id}>
                  {preset.label}
                </option>
              ))}
            </select>
          </label>
          <label className="field field--check">
            <input
              type="checkbox"
              checked={includeBrand}
              onChange={(event) => setIncludeBrand(event.target.checked)}
            />
            Add Title And Outro Cards
          </label>
          {includeBrand && (
            <>
              <label className="field">
                Title
                <input
                  autoComplete="off"
                  value={brand.title}
                  onChange={(event) => setBrand({ ...brand, title: event.target.value })}
                />
              </label>
              <label className="field">
                Outro
                <input
                  autoComplete="off"
                  value={brand.outro}
                  onChange={(event) => setBrand({ ...brand, outro: event.target.value })}
                />
              </label>
              <label className="field">
                Contact
                <input
                  autoComplete="off"
                  value={brand.contact}
                  onChange={(event) => setBrand({ ...brand, contact: event.target.value })}
                />
              </label>
            </>
          )}
          {previewExport && (
            <p className="muted">Preview (synthetic voice)</p>
          )}
          <ExportControls
            buttonRef={exportButtonRef}
            onCancel={exportJob === null ? null : () => cancelExport(exportJob.id)}
            runningProject={
              exportOwner !== null && exportOwner.jobId === exportJob?.id && exportOwner.root !== root
                ? exportOwner.name
                : null
            }
            cancelRefusal={
              exportJob !== null && exportJob.id === publishingJobId ? TOO_LATE_MESSAGE : null
            }
            disabled={
              planStale ||
              project === null ||
              storyboardEmpty ||
              previewExportBlocked ||
              (!previewExport && (sequenceId === null || revision === null)) ||
              (includeBrand && brand.title.trim() === "")
            }
            reason={
              storyboardEmpty
                ? "Create a storyboard first."
                : previewExportBlocked
                  ? "The preview is still loading. Try again in a moment."
                  : !previewExport && (sequenceId === null || revision === null)
                    ? "Open a transcript before exporting."
                    : includeBrand && brand.title.trim() === ""
                      ? "Enter a title for the title card."
                      : planStale
                        ? STALE_MESSAGE
                        : null
            }
            job={exportJob}
            requestError={requestError}
            onExport={exportStoryboard}
            running={exportRunning}
            progressPercent={exportJob === null ? 0 : Math.round(exportJob.progress * 100)}
            onPreview={storyboardEmpty ? null : () => void preview(tier)}
            previewDisabled={project === null}
            onAnnounce={setMessage}
            noAnswer={noAnswer}
          />
        </section>
      </aside>

      {replaceAsk !== null && (
        <ReplaceConfirm
          outputPath={replaceAsk.outputPath}
          onReplace={() => replaceExisting(replaceAsk)}
          onKeep={() => answerReplace(replaceAsk)}
        />
      )}
    </>
  );
}
