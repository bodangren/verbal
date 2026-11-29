import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import type { BeatStatus, TakeAlignment } from "@verbal/takes";
import { alignTake, splitBeats } from "@verbal/takes";
import type { JobRecord, ProjectDocument } from "@verbal/core/browser";
import type { ProjectLanguage } from "@verbal/core/project-db";
import type { ReviewProposalView, TakeReviewLlm } from "../components/TakeReview";
import type {
  StudioCapture,
  StudioDevice,
  StudioTakeState,
  StudioTakeView,
} from "../components/StudioOverlay";
import type { WorkspaceMode } from "../components/TopBar";
import type { ErrorCopy } from "../lib/error-copy";
import type { TakeListEntry } from "../lib/api-client";
import { useDraft, type DraftOrigin } from "./use-draft";
import { CaptureRecorder, type MediaRecorderLike } from "../lib/capture-recorder";
import {
  DEFAULT_FONT,
  DEFAULT_WPM,
  advanceWords,
  clampFontSize,
  clampWpm,
} from "../components/prompter-clock";
import {
  buildCut as buildCutRequest,
  getProject,
  getTakeTranscript,
  listTakes,
  previewTakeReview,
  renderCut as renderCutRequest,
  runTakeReview,
  startTakeTranscript,
  uploadTake,
} from "../lib/api-client";

export type PaneId = "browser" | "ingest" | "edit" | "deliver";
export const MIN_ATTEMPT_SECONDS = 0.25;
export type StudioMarker = {
  kind: "start" | "next" | "retry";
  beatId: string;
  attempt: number;
  recordedSeconds: number;
};

/** The current take's job message, capitalised, or nothing for another job. */
export function jobMessageFor(
  job: JobRecord | null,
  takeJobId: string | null,
): string | undefined {
  if (job === null || job.id !== takeJobId || job.message === null || job.message === "") {
    return undefined;
  }
  return job.message.charAt(0).toUpperCase() + job.message.slice(1);
}

/** The page-level values and callbacks the Studio reads and mutates. */
export type StudioDeps = {
  /** Whether the Studio is open; Home owns the visibility switch. */
  open: boolean;
  root: string;
  script: string;
  projectName: string | null;
  hasMedia: boolean;
  language: ProjectLanguage | null | undefined;
  languageError?: string | null;
  onLanguageSave: (language: ProjectLanguage) => Promise<void | boolean>;
  words: number;
  readTime: string;
  reducedMotion: boolean;
  cameraAvailable: boolean;
  mode: WorkspaceMode;
  rootRef?: { current: string };
  paneError: { pane: PaneId; copy: ErrorCopy } | null;
  /** Assigned by the hook so Home can reset the prompter on a script change. */
  resetPrompterRef: { current: () => void };
  onClose: () => void;
  onOpenEdit: (takeId: string, root: string) => void | Promise<void>;
  onScriptChange: (text: string) => void;
  onUseTranscript: () => void;
  onDismissError: () => void;
  setMessage: (message: string | null) => void;
  setJob: (job: JobRecord) => void;
  setProject: (project: ProjectDocument) => void;
  pollJob: (id: string) => Promise<JobRecord>;
  guard: (run: () => Promise<void>, pane?: PaneId) => Promise<void>;
};

/** Everything the Studio overlay renders, plus the handlers it drives. */
export type StudioController = {
  videoRef: RefObject<HTMLVideoElement | null>;
  capture: StudioCapture;
  markers: readonly StudioMarker[];
  takeScript: string | null;
  takeLanguage: ProjectLanguage | null;
  review: { takeId: string; alignment: TakeAlignment } | null;
  reviewing: boolean;
  reviewLlm: TakeReviewLlm;
  dimmedBeatIds: string[];
  cut: { ranges: number; durationSeconds: number; building: boolean } | null;
  rendering: boolean;
  prompter: {
    offsetWords: number;
    wpm: number;
    fontSize: number;
    mirror: boolean;
    playing: boolean;
  };
  onReview: (takeId: string) => void;
  onReread: (beatId: string) => void;
  onStatusChange: (beatId: string, status: BeatStatus) => void;
  onSeek: (seconds: number) => void;
  onBuildCut: () => void;
  onRenderCut: () => void;
  onTogglePlay: () => void;
  onWpmChange: (wpm: number) => void;
  onFontSizeChange: (size: number) => void;
  onToggleMirror: () => void;
  onReset: () => void;
  close: () => void;
};

/** FileReader avoids building a huge binary string by hand. */
function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = typeof reader.result === "string" ? reader.result : "";
      // The MIME type can contain a comma ("codecs=vp9,opus"), so split on the
      // ;base64, marker rather than the first comma.
      const marker = ";base64,";
      const index = result.indexOf(marker);
      resolve(index === -1 ? "" : result.slice(index + marker.length));
    };
    reader.onerror = () => reject(reader.error ?? new Error("could not read the recording"));
    reader.readAsDataURL(blob);
  });
}

/**
 * Owns every piece of webcam-recording and teleprompter state.
 *
 * The hook runs inside the Studio subtree (`StudioHost`), so the prompter's
 * 100 ms tick re-renders only the overlay, never `Home`. Home keeps the
 * visibility switch (`open`) and the results the page needs (script, job,
 * project, message, pane errors), which arrive here through `deps`.
 */
export function useStudio(deps: StudioDeps): StudioController {
  const {
    open,
    root,
    script,
    cameraAvailable,
    mode,
    resetPrompterRef,
    onClose,
    onOpenEdit,
    setMessage,
    setJob,
    setProject,
    pollJob,
    guard,
  } = deps;
  const ownRootRef = useRef(root);
  const rootRef = deps.rootRef ?? ownRootRef;
  rootRef.current = root;
  const draft = useDraft({ rootRef, pollJob, setJob, onOpenEdit });
  const syncDraftStatuses = draft.syncStored;
  const anyDraftPending = Object.values(draft.statuses).some((status) => status.pending);
  const scriptBeats = splitBeats(script);

  // Prompter.
  const [prompterOffset, setPrompterOffset] = useState(0);
  const [prompterWpm, setPrompterWpm] = useState(DEFAULT_WPM);
  const [prompterFontSize, setPrompterFontSize] = useState(DEFAULT_FONT);
  const [prompterMirror, setPrompterMirror] = useState(false);
  const [prompterPlaying, setPrompterPlaying] = useState(false);

  // Capture.
  const [previewing, setPreviewing] = useState(false);
  const [takeState, setTakeState] = useState<StudioTakeState>("idle");
  const [countdown, setCountdown] = useState<number | null>(null);
  const [elapsedSeconds, setElapsedSeconds] = useState(0);
  const [markers, setMarkers] = useState<StudioMarker[]>([]);
  const [takeScript, setTakeScript] = useState<string | null>(null);
  const [takeLanguage, setTakeLanguage] = useState<ProjectLanguage | null>(null);
  const [lastMarkerAnnouncement, setLastMarkerAnnouncement] = useState("");
  const markersRef = useRef<StudioMarker[]>([]);
  const markerBeatRef = useRef(0);
  const markerAttemptRef = useRef(1);
  const takeBeatsRef = useRef(scriptBeats);
  const clockBaseRef = useRef({ words: 0, at: 0 });
  const [takes, setTakes] = useState<TakeListEntry[]>([]);
  const [cameras, setCameras] = useState<StudioDevice[]>([]);
  const [microphones, setMicrophones] = useState<StudioDevice[]>([]);
  const [cameraId, setCameraId] = useState<string | null>(null);
  const [microphoneId, setMicrophoneId] = useState<string | null>(null);

  // Review and cut.
  const [review, setReview] = useState<{
    takeId: string;
    alignment: TakeAlignment;
  } | null>(null);
  const [reviewing, setReviewing] = useState(false);
  const [llmReview, setLlmReview] = useState<{
    takeId: string;
    provider: string | null;
    estimate: { tokens: number; cost: number } | null;
    proposals: ReviewProposalView[];
    running: boolean;
  } | null>(null);
  const [rereadTarget, setRereadTarget] = useState<string | null>(null);
  const [cut, setCut] = useState<{
    ranges: number;
    durationSeconds: number;
    building: boolean;
  } | null>(null);
  const [rendering, setRendering] = useState(false);
  const [panelRequest, setPanelRequest] = useState(0);
  const [takeJobId, setTakeJobId] = useState<string | null>(null);

  const recorderRef = useRef<CaptureRecorder | null>(null);
  const takeOriginRef = useRef<DraftOrigin | null>(null);
  const takeStartRef = useRef<number | null>(null);
  const takeCancelledRef = useRef(false);
  const videoRef = useRef<HTMLVideoElement>(null);
  const streamRef = useRef<MediaStream | null>(null);

  // A steady clock advances the prompter. The offset at the start of a run is
  // captured so a tick never resets the elapsed time.
  useEffect(() => {
    if (!prompterPlaying) {
      return;
    }

    clockBaseRef.current = { words: prompterOffset, at: performance.now() };
    const handle = setInterval(() => {
      const base = clockBaseRef.current;
      const elapsed = (performance.now() - base.at) / 1000;
      setPrompterOffset(advanceWords(base.words, prompterWpm, elapsed));
    }, 100);

    return () => clearInterval(handle);
    // The offset at the start of a run is captured in `start`; adding it to the
    // dependencies would restart the clock on every tick.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [prompterPlaying, prompterWpm]);

  // Show elapsed time while a take records, without polling the job.
  useEffect(() => {
    if (takeState !== "recording") {
      return;
    }
    const handle = setInterval(() => {
      if (takeStartRef.current !== null) {
        setElapsedSeconds((performance.now() - takeStartRef.current) / 1000);
      }
    }, 250);
    return () => clearInterval(handle);
  }, [takeState]);

  // Leaving Ingest unmounts the camera element; stop the stream so the light
  // does not stay on behind an invisible preview.
  useEffect(() => {
    if (mode !== "ingest") {
      // Stopping the stream is the external side effect; the preview flag
      // follows the device, so update it after the render rather than in it.
      queueMicrotask(stopPreview);
    }
    // Only a mode change should stop capture; the stream functions are stable
    // enough for this purpose and stopping twice is harmless.
  }, [mode]);

  // Opening the Studio starts the camera when one is available. The rAF defers
  // until the overlay (and its video element) is mounted.
  useEffect(() => {
    if (!open) {
      return;
    }
    requestAnimationFrame(() => {
      if (cameraAvailable && !previewing) {
        void startPreview();
      } else {
        void refreshDevices();
      }
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  // A project change reloads the take list, as loadProjectFiles did.
  useEffect(() => {
    // No project is open yet: there is nothing to list, and the API answers 400.
    if (root === "") {
      return;
    }
    let cancelled = false;
    void (async () => {
      try {
        const result = await listTakes(root);
        if (!cancelled) {
          setTakes(result.takes);
          syncDraftStatuses(result.takes);
        }
      } catch {
        if (!cancelled) {
          setTakes([]);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [root, syncDraftStatuses]);

  // A stored draft that has not finished refreshes until its step is final.
  useEffect(() => {
    if (!anyDraftPending || root === "") {
      return;
    }
    let cancelled = false;
    const refresh = async () => {
      try {
        const saved = await listTakes(root);
        if (!cancelled) {
          setTakes(saved.takes);
          syncDraftStatuses(saved.takes);
        }
      } catch {
        // Keep the last good take list; the next tick tries again.
      }
    };
    void refresh();
    const handle = setInterval(() => void refresh(), 1000);
    return () => {
      cancelled = true;
      clearInterval(handle);
    };
  }, [anyDraftPending, root, syncDraftStatuses]);

  // Home resets the prompter on a script change through this handle.
  const resetPrompter = useCallback(() => {
    if (takeState === "recording") return;
    setPrompterOffset(0);
    setPrompterPlaying(false);
  }, [takeState]);

  useEffect(() => {
    resetPrompterRef.current = resetPrompter;
    return () => {
      resetPrompterRef.current = () => undefined;
    };
  }, [resetPrompterRef, resetPrompter]);

  function stopPreview() {
    streamRef.current?.getTracks().forEach((track) => track.stop());
    streamRef.current = null;
    setPreviewing(false);
  }

  async function refreshDevices(): Promise<void> {
    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      setCameras(
        devices
          .filter((device) => device.kind === "videoinput")
          .map((device, index) => ({
            deviceId: device.deviceId,
            label: device.label || `Camera ${index + 1}`,
          })),
      );
      setMicrophones(
        devices
          .filter((device) => device.kind === "audioinput")
          .map((device, index) => ({
            deviceId: device.deviceId,
            label: device.label || `Microphone ${index + 1}`,
          })),
      );
    } catch {
      // Labels need permission; the default device still works without them.
    }
  }

  async function ensureStream(): Promise<MediaStream> {
    if (streamRef.current !== null) {
      return streamRef.current;
    }

    const stream = await navigator.mediaDevices.getUserMedia({
      video: cameraId === null ? true : { deviceId: { exact: cameraId } },
      audio: microphoneId === null ? true : { deviceId: { exact: microphoneId } },
    });
    streamRef.current = stream;

    if (videoRef.current !== null) {
      videoRef.current.srcObject = stream;
      await videoRef.current.play();
    }
    setPreviewing(true);
    await refreshDevices();
    return stream;
  }

  function startPreview() {
    return guard(async () => {
      await ensureStream();
    });
  }

  function changeCamera(id: string) {
    setCameraId(id === "" ? null : id);
    stopPreview();
  }

  function changeMicrophone(id: string) {
    setMicrophoneId(id === "" ? null : id);
    stopPreview();
  }

  function startTake() {
    return guard(async () => {
      if (takeState !== "idle") {
        return;
      }

      takeCancelledRef.current = false;
      draft.clearAnnouncement();
      takeOriginRef.current = await draft.rememberOrigin();
      const stream = await ensureStream();
      setTakeState("countdown");

      for (let remaining = 3; remaining >= 1; remaining -= 1) {
        if (takeCancelledRef.current) {
          setCountdown(null);
          setTakeState("idle");
          return;
        }
        setCountdown(remaining);
        await new Promise((resolve) => setTimeout(resolve, 1000));
      }
      setCountdown(null);

      if (takeCancelledRef.current) {
        setTakeState("idle");
        return;
      }

      const recorder = new CaptureRecorder();
      recorder.start(
        stream,
        (mediaStream, mimeType) =>
          new MediaRecorder(mediaStream, { mimeType }) as unknown as MediaRecorderLike,
        (mimeType) => MediaRecorder.isTypeSupported(mimeType),
      );
      recorderRef.current = recorder;
      takeStartRef.current = performance.now();
      setTakeScript(script);
      setTakeLanguage(deps.language ?? null);
      takeBeatsRef.current = splitBeats(script);
      const firstBeat = takeBeatsRef.current[0];
      const initial = firstBeat === undefined
        ? []
        : [{ kind: "start" as const, beatId: firstBeat.id, attempt: 1, recordedSeconds: 0 }];
      markersRef.current = initial;
      setMarkers(initial);
      markerBeatRef.current = 0;
      markerAttemptRef.current = 1;
      setLastMarkerAnnouncement("");
      setElapsedSeconds(0);
      setTakeState("recording");
      setPrompterPlaying(true);
    });
  }

  function addMarker(kind: "next" | "retry") {
    if (takeState !== "recording" || takeStartRef.current === null) return;
    const beatIndex = kind === "next" ? markerBeatRef.current + 1 : markerBeatRef.current;
    const beat = takeBeatsRef.current[beatIndex];
    if (beat === undefined) {
      // A repeated press changes the text by one invisible space, so the live region speaks it again.
      if (kind === "next") {
        setLastMarkerAnnouncement((current) => (current === "Last beat." ? "Last beat.\u00a0" : "Last beat."));
      }
      return;
    }
    const recordedSeconds = (performance.now() - takeStartRef.current) / 1000;
    const previous = markersRef.current.at(-1);
    if (previous !== undefined && recordedSeconds - previous.recordedSeconds < MIN_ATTEMPT_SECONDS) return;
    const attempt = kind === "next" ? 1 : markerAttemptRef.current + 1;
    const marker = { kind, beatId: beat.id, attempt, recordedSeconds };
    const nextMarkers = [...markersRef.current, marker];
    markersRef.current = nextMarkers;
    markerBeatRef.current = beatIndex;
    markerAttemptRef.current = attempt;
    setMarkers(nextMarkers);
    const offset = takeBeatsRef.current.slice(0, beatIndex).reduce((sum, item) => sum + item.wordCount, 0);
    resetPrompterClock(offset);
    setPrompterPlaying(true);
    setLastMarkerAnnouncement(`Beat ${beatIndex + 1}, attempt ${attempt}.`);
  }

  function resetPrompterClock(offset: number) {
    setPrompterOffset(offset);
    clockBaseRef.current = { words: offset, at: performance.now() };
  }

  function stopTake() {
    return guard(async () => {
      const recorder = recorderRef.current;
      if (recorder === null) {
        return;
      }

      const stoppedAt = performance.now();
      const recordingStartedAt = takeStartRef.current;
      const recordedSeconds =
        recordingStartedAt === null ? 0 : Math.max(0, (stoppedAt - recordingStartedAt) / 1000);
      takeStartRef.current = null;
      const startedRoot = rootRef.current;
      setTakeState("uploading");
      setPrompterPlaying(false);
      setCountdown(null);

      try {
        const blob = await recorder.stop();
        recorderRef.current = null;
        const takeId = `take-${Date.now()}`;

        const dataBase64 = await blobToBase64(blob);
        const job = await uploadTake({
          root: startedRoot,
          takeId,
          durationSeconds: recordedSeconds,
          recordedSeconds,
          script: takeScript ?? script,
          language: takeLanguage,
          markers: markersRef.current,
          dataBase64,
        });
        setJob(job);
        setTakeJobId(job.id);
        const finished = await pollJob(job.id);
        if (finished.status !== "done") {
          throw new Error(finished.error ?? `normalize ${finished.status}`);
        }
        const result = await draft.handleResult(takeId, finished, takeOriginRef.current);
        if (rootRef.current !== startedRoot) {
          return;
        }

        const saved = await listTakes(startedRoot);
        setTakes(saved.takes);
        syncDraftStatuses(saved.takes);
        setProject(await getProject(startedRoot));
        if (result !== null && result.status === "drafted") {
          setMessage("Take saved");
        } else if (result !== null && result.status === "failed") {
          setMessage("Draft failed. Open Takes to retry.");
          setPanelRequest((current) => current + 1);
        } else if (result !== null && result.status === "skipped") {
          setMessage("Draft skipped. Open Takes to see why.");
          setPanelRequest((current) => current + 1);
        } else {
          setMessage("Take saved");
        }
        setRereadTarget(null);
        setLlmReview(null);
        setCut(null);
        setRendering(false);
      } finally {
        setTakeState("idle");
        setElapsedSeconds(0);
      }
    });
  }

  function reviewTake(takeId: string) {
    return guard(async () => {
      setReviewing(true);
      const started = await startTakeTranscript(root, takeId);
      setJob(started);

      const finished = await pollJob(started.id);
      if (finished.status !== "done") {
        throw new Error(finished.error ?? `transcribe ${finished.status}`);
      }

      const saved = await getTakeTranscript(root, takeId);
      setReview({ takeId, alignment: alignTake(scriptBeats, saved.words) });
      setLlmReview(null);
      setRereadTarget(null);
      setCut(null);
      setRendering(false);
    }).finally(() => setReviewing(false));
  }

  function rereadBeat(beatId: string) {
    const beatIndex = scriptBeats.findIndex((beat) => beat.id === beatId);
    const offset = scriptBeats
      .slice(0, Math.max(0, beatIndex))
      .reduce((sum, beat) => sum + beat.wordCount, 0);
    resetPrompterClock(offset);
    setPrompterPlaying(true);
    setRereadTarget(beatId);
    setMessage(`Reread from ${beatId}`);
  }

  function overrideReviewStatus(beatId: string, status: BeatStatus) {
    setReview((current) =>
      current === null
        ? current
        : {
            ...current,
            alignment: {
              beats: current.alignment.beats.map((beat) =>
                beat.beatId === beatId ? { ...beat, status } : beat,
              ),
            },
          },
    );
  }

  function seekReview(seconds: number) {
    setMessage(`Take at ${seconds.toFixed(1)}s`);
  }

  function previewEdits(takeId: string) {
    return guard(async () => {
      const preview = await previewTakeReview(root, takeId);
      setLlmReview({
        takeId,
        provider: preview.provider,
        estimate: preview.estimate,
        proposals: [],
        running: false,
      });
    });
  }

  function runEdits(takeId: string) {
    return guard(async () => {
      setLlmReview((current) =>
        current === null ? current : { ...current, running: true },
      );
      const result = await runTakeReview(root, takeId);
      setLlmReview((current) =>
        current === null
          ? current
          : {
              ...current,
              running: false,
              provider: result.provider,
              proposals: result.proposals.map((proposal) => ({
                ...proposal,
                selected: proposal.action !== "keep",
              })),
            },
      );
    });
  }

  function toggleProposal(beatId: string) {
    setLlmReview((current) =>
      current === null
        ? current
        : {
            ...current,
            proposals: current.proposals.map((proposal) =>
              proposal.beatId === beatId
                ? { ...proposal, selected: !proposal.selected }
                : proposal,
            ),
          },
    );
  }

  function applyProposals() {
    if (llmReview === null) {
      return;
    }
    const actions = new Map(
      llmReview.proposals
        .filter((proposal) => proposal.selected)
        .map((proposal) => [proposal.beatId, proposal.action]),
    );
    setReview((current) =>
      current === null
        ? current
        : {
            ...current,
            alignment: {
              beats: current.alignment.beats.map((beat) => {
                const action = actions.get(beat.beatId);
                if (action === undefined) {
                  return beat;
                }
                const status: BeatStatus =
                  action === "cut" ? "skipped" : action === "reread" ? "bungled" : "good";
                return { ...beat, status };
              }),
            },
          },
    );
    setLlmReview(null);
  }

  function dismissProposals() {
    setLlmReview(null);
  }

  function buildCut(takeId: string) {
    return guard(async () => {
      setCut({ ranges: 0, durationSeconds: 0, building: true });
      const result = await buildCutRequest(root, takeId);
      setCut({
        ranges: result.ranges.length,
        durationSeconds: result.durationSeconds,
        building: false,
      });
      setMessage(
        `Cut: ${result.ranges.length} ${
          result.ranges.length === 1 ? "range" : "ranges"
        } · ${result.durationSeconds.toFixed(1)}s`,
      );
    }).finally(() => {
      setCut((current) =>
        current === null ? current : { ...current, building: false },
      );
    });
  }

  function renderCut(takeId: string) {
    return guard(async () => {
      setRendering(true);
      const started = await renderCutRequest(root, takeId);
      setJob(started);
      const finished = await pollJob(started.id);
      if (finished.status !== "done") {
        throw new Error(finished.error ?? `render ${finished.status}`);
      }
      setProject(await getProject(root));
      setMessage("Cut rendered");
    }).finally(() => setRendering(false));
  }

  function close() {
    takeCancelledRef.current = true;
    if (takeState === "recording") {
      void stopTake();
    }
    onClose();
    setTakeState("idle");
    setCountdown(null);
    setElapsedSeconds(0);
    setPrompterPlaying(false);
    setRereadTarget(null);
    setLlmReview(null);
    setCut(null);
    setRendering(false);
    stopPreview();
  }

  const capture: StudioCapture = {
    state: takeState,
    countdown,
    elapsedSeconds,
    markers,
    markerAnnouncement: lastMarkerAnnouncement,
    jobId: takeJobId ?? undefined,
    draftAnnouncement: draft.announcement,
    panelRequest,
    onRetryDraft: (takeId) => void guard(async () => {
      await draft.retry(takeId);
    }),
    onOpenDraft: (takeId) => void guard(async () => {
      await draft.openDraft(takeId);
    }),
    onNextBeat: () => addMarker("next"),
    onRetryBeat: () => addMarker("retry"),
    cameraAvailable,
    previewing,
    cameras,
    microphones,
    cameraId,
    microphoneId,
    takes: takes.map((take): StudioTakeView => {
      const status = draft.statuses[take.id];
      const { draft: storedDraft, ...entry } = take;
      void storedDraft;
      return status === undefined ? entry : { ...entry, draft: status };
    }),
    onStart: () => void startTake(),
    onStop: () => void stopTake(),
    onStartPreview: () => void startPreview(),
    onCameraChange: changeCamera,
    onMicrophoneChange: changeMicrophone,
  };

  const reviewLlm: TakeReviewLlm = {
    provider: llmReview?.provider ?? null,
    estimate: llmReview?.estimate ?? null,
    proposals: llmReview?.proposals ?? [],
    running: llmReview?.running ?? false,
    onPreview: () => {
      if (review !== null) {
        void previewEdits(review.takeId);
      }
    },
    onRun: () => {
      if (review !== null) {
        void runEdits(review.takeId);
      }
    },
    onToggle: toggleProposal,
    onApply: applyProposals,
    onDismiss: dismissProposals,
  };

  const dimmedBeatIds =
    rereadTarget === null
      ? []
      : scriptBeats
          .filter((beat) => beat.id !== rereadTarget)
          .filter(
            (beat) =>
              review?.alignment.beats.find((item) => item.beatId === beat.id)?.status ===
              "good",
          )
          .map((beat) => beat.id);

  return {
    videoRef,
    capture,
    markers,
    takeScript,
    takeLanguage,
    review,
    reviewing,
    reviewLlm,
    dimmedBeatIds,
    cut,
    rendering,
    prompter: {
      offsetWords: prompterOffset,
      wpm: prompterWpm,
      fontSize: prompterFontSize,
      mirror: prompterMirror,
      playing: prompterPlaying,
    },
    onReview: (takeId) => void reviewTake(takeId),
    onReread: rereadBeat,
    onStatusChange: overrideReviewStatus,
    onSeek: seekReview,
    onBuildCut: () => {
      if (review !== null) {
        void buildCut(review.takeId);
      }
    },
    onRenderCut: () => {
      if (review !== null) {
        void renderCut(review.takeId);
      }
    },
    onTogglePlay: () => setPrompterPlaying((value) => !value),
    onWpmChange: (value) => setPrompterWpm(clampWpm(value)),
    onFontSizeChange: (value) => setPrompterFontSize(clampFontSize(value)),
    onToggleMirror: () => setPrompterMirror((value) => !value),
    onReset: resetPrompter,
    close,
  };
}
