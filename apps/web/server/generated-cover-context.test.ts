import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { compileSequence, type Generated, type SequenceState } from "@verbal/sequence";
import type { TimelineItem } from "@verbal/media";
import {
  STORYBOARD_SCHEMA_VERSION,
  serializeStoryboard,
  type StoryboardDocument,
} from "@verbal/storyboard";
import { chooseCover } from "./cover";
import {
  resolveGeneratedCoverContext,
  resolveStoryboardPropsWithCues,
} from "./generated-cover-context";
import { buildRecordingContext } from "./anchor-resolve";
import { sceneAtGeneratedItemStart, computeSceneSlices } from "./talk-ranges";
import { planPlainGeneratedSteps } from "./plain-generated-export";
import { makeTestProject } from "./test-project";

const WORDS = [
  { id: "w0", text: "one", start: 0, end: 1 },
  { id: "w1", text: "two", start: 1, end: 2 },
  { id: "w2", text: "three", start: 2, end: 3 },
];

describe("generated cover context", () => {
  it("selects the same slide cover for plain, storyboard and Play edit paths", async () => {
    const parent = mkdtempSync(path.join(os.tmpdir(), "verbal-cover-context-"));
    const project = makeTestProject({
      parent,
      media: { fileName: "source.mp4", durationSeconds: 10 },
      words: WORDS,
    });
    try {
      const db = project.open();
      const source = db.activeSource();
      if (source === null) throw new Error("no source");
      const view = db.view();
      const sequenceId = view.sequenceId!;
      const clip = view.items.find((item) => item.kind === "clip");
      if (clip?.kind !== "clip") throw new Error("no clip");
      const edit = db.applyOperation(
        {
          opId: randomUUID(),
          sequenceId,
          expectedRevision: view.revision,
          op: {
            kind: "punchIn",
            targets: [{ itemId: clip.id, inSeconds: 1, outSeconds: 2 }],
            assetId: "a".repeat(64),
            heardId: "heard",
            transcriptVersion: 1,
            heardSettingsHash: "settings",
            text: "fixed words",
            cover: "auto",
            assetDurationSeconds: 1,
            words: [{ id: "generated-word", text: "fixed", start: 0.1, end: 0.9 }],
            coverSourceSeconds: 1,
            providerAssetId: "p".repeat(64),
          },
        },
        "punch in",
      );
      expect(edit.status).toBe(200);
      const revision = db.view().revision;
      const state: SequenceState | null = db.stateAt(sequenceId, revision);
      db.close();
      if (state === null) throw new Error("no state");

      const slideDocument: StoryboardDocument = {
        schemaVersion: STORYBOARD_SCHEMA_VERSION,
        scenes: [
          {
            id: "slide-scene",
            anchor: {
              kind: "words",
              sourceId: source.id,
              transcriptVersion: 1,
              startWordId: "w0",
              endWordId: "w2",
            },
            visual: "slide",
            layer: "full-frame",
            template: "title",
            props: {
              title: "Scene slide",
              callout: { cueWordId: "w2", label: "resolve me" },
              evidence: { cueWordId: "missing-word", label: "drop me" },
            },
          },
        ],
      };
      writeFileSync(path.join(project.root, "storyboard.json"), serializeStoryboard(slideDocument));

      const plainAndPlayback = await resolveGeneratedCoverContext({
        root: project.root,
        state,
        sourceId: source.id,
        transcriptVersion: 1,
        words: WORDS,
        sequenceId,
        revision,
        fps: 30,
        sourceDurationSeconds: 10,
      });
      const baseStoryboardSlices = computeSceneSlices({
        state,
        words: WORDS,
        scenes: [{ id: "slide-scene", startWordId: "w0", endWordId: "w2" }],
        fps: 30,
      });
      const storyboardCued = resolveStoryboardPropsWithCues(
        slideDocument,
        state,
        WORDS,
        baseStoryboardSlices,
        buildRecordingContext(project.root, source.id, {
          sequenceId,
          revision,
          transcriptVersion: 1,
        }),
      );
      const cuedScene = storyboardCued.document.scenes[0];
      if (cuedScene === undefined || cuedScene.props === undefined) {
        throw new Error("no cued slide scene");
      }
      const storyboardSlices = computeSceneSlices({
        state,
        words: WORDS,
        scenes: [{ id: "slide-scene", startWordId: "w0", endWordId: "w2" }],
        fps: 30,
        resolveCover: (request, sceneId) =>
          chooseCover({
            cover: request.cover,
            coverSourceSeconds: request.coverSourceSeconds,
            visualOffsetSeconds: request.visualOffsetSeconds,
            sourceDurationSeconds: 10,
            scene: sceneId === "slide-scene"
              ? { visual: "slide", template: "title", props: cuedScene.props }
              : null,
            hasSceneAsset: false,
            punchedText: request.punchedText,
          }).cover,
      });
      const generated = compileSequence(state).find((item) => item.kind === "generated");
      if (generated?.kind !== "generated") throw new Error("no generated item");
      const generatedFact = state.items.find(
        (item): item is Generated => item.kind === "generated" && item.id === generated.itemId,
      );
      if (generatedFact === undefined) throw new Error("no generated punch-in facts");
      const sceneId = sceneAtGeneratedItemStart(storyboardSlices, generated.itemId);
      const storyboardCover = chooseCover({
        cover: generatedFact.cover,
        coverSourceSeconds: generatedFact.coverSourceSeconds,
        visualOffsetSeconds: generated.visualOffsetSeconds,
        sourceDurationSeconds: 10,
        scene: {
          visual: "slide",
          template: "title",
          props: cuedScene.props,
        },
        hasSceneAsset: false,
        punchedText: generatedFact.text,
      }).cover;
      const playbackTimeline: TimelineItem[] = compileSequence(state, {
        coverFor: (item) =>
          plainAndPlayback.get(item.id)?.cover ??
          chooseCover({
            cover: item.cover,
            coverSourceSeconds: item.coverSourceSeconds,
            visualOffsetSeconds: item.inSeconds,
            sourceDurationSeconds: 10,
            scene: null,
            hasSceneAsset: false,
            punchedText: item.text,
          }).cover,
      }).map((item) =>
        item.kind === "generated"
          ? {
              kind: "generated",
              itemId: item.itemId,
              assetId: item.assetId,
              inSeconds: item.inSeconds,
              durationSeconds: item.durationSeconds,
              cover: item.cover,
              visualOffsetSeconds: item.visualOffsetSeconds,
            }
          : item,
      );
      const plainPlan = planPlainGeneratedSteps(
        playbackTimeline,
        { [generated.assetId]: "/media/matched.wav" },
        "/media/source.mp4",
        10,
      );
      const plainGenerated = plainPlan.steps.find((step) => step.kind === "generated");
      const storyboardGenerated = storyboardSlices
        .flatMap((slice) => slice.items)
        .find((item) => item.kind === "generated");

      expect(sceneId).toBe("slide-scene");
      expect(plainAndPlayback.get(generated.itemId)?.cover).toEqual(storyboardCover);
      expect(plainGenerated?.kind === "generated" ? plainGenerated.media.cover : null)
        .toEqual(storyboardCover);
      expect(storyboardGenerated?.kind === "generated" ? storyboardGenerated.cover : null)
        .toEqual(storyboardCover);
      expect(plainAndPlayback.get(generated.itemId)?.cover).toEqual({
          kind: "slide",
          template: "title",
          props: {
            title: "Scene slide",
            callout: { cueWordId: "w2", label: "resolve me", cueSeconds: 0 },
            evidenceSuppressed: true,
          },
      });

      const keepPictureState: SequenceState = {
        ...state,
        items: state.items.map((item) =>
          item.kind === "generated" ? { ...item, cover: "keep-picture" } : item,
        ),
      };
      writeFileSync(path.join(project.root, "storyboard.json"), "{ invalid");
      const keepPictureContext = await resolveGeneratedCoverContext({
        root: project.root,
        state: keepPictureState,
        sourceId: source.id,
        transcriptVersion: 1,
        words: WORDS,
        sequenceId,
        revision,
        fps: 30,
        sourceDurationSeconds: 10,
      });
      expect(keepPictureContext.get(generated.itemId)?.cover).toEqual({
        kind: "source-video",
        sourceSeconds: 1 + generated.inSeconds,
        mute: true,
        freezeLastFrame: true,
      });

      writeFileSync(
        path.join(project.root, "storyboard.json"),
        serializeStoryboard({
          ...slideDocument,
          scenes: slideDocument.scenes.map((scene) => ({ ...scene, disabled: true })),
        }),
      );
      const textCardContext = await resolveGeneratedCoverContext({
        root: project.root,
        state,
        sourceId: source.id,
        transcriptVersion: 1,
        words: WORDS,
        sequenceId,
        revision,
        fps: 30,
        sourceDurationSeconds: 10,
      });
      expect(textCardContext.get(generated.itemId)?.cover).toEqual({
        kind: "text-card",
        text: "fixed words",
      });

      const missingPictureId = "c".repeat(64);
      writeFileSync(
        path.join(project.root, "storyboard.json"),
        serializeStoryboard({
          ...slideDocument,
          scenes: slideDocument.scenes.map((scene) => ({
            ...scene,
            visual: "generated-image",
            assetId: missingPictureId,
            props: undefined,
          })),
        }),
      );
      const missingPictureContext = await resolveGeneratedCoverContext({
        root: project.root,
        state,
        sourceId: source.id,
        transcriptVersion: 1,
        words: WORDS,
        sequenceId,
        revision,
        fps: 30,
        sourceDurationSeconds: 10,
      });
      expect(missingPictureContext.get(generated.itemId)?.warning).toBe(
        `The scene picture ${missingPictureId} is missing. A text card is shown instead.`,
      );
    } finally {
      project.cleanup();
      rmSync(parent, { recursive: true, force: true });
    }
  });

  it("does not read a storyboard when no generated item needs an automatic cover", async () => {
    const parent = mkdtempSync(path.join(os.tmpdir(), "verbal-cover-skip-"));
    const project = makeTestProject({
      parent,
      media: { fileName: "source.mp4", durationSeconds: 10 },
      words: WORDS,
    });
    try {
      writeFileSync(path.join(project.root, "storyboard.json"), "{ invalid");
      const db = project.open();
      const source = db.activeSource();
      const view = db.view();
      const state = db.stateAt(view.sequenceId!, view.revision);
      db.close();
      if (source === null || state === null) throw new Error("missing fixture state");
      const covers = await resolveGeneratedCoverContext({
        root: project.root,
        state,
        sourceId: source.id,
        transcriptVersion: 1,
        words: WORDS,
        sequenceId: view.sequenceId!,
        revision: view.revision,
        fps: 30,
        sourceDurationSeconds: 10,
      });
      expect(covers).toEqual(new Map());
      expect(readFileSync(path.join(project.root, "storyboard.json"), "utf8")).toBe("{ invalid");
    } finally {
      project.cleanup();
      rmSync(parent, { recursive: true, force: true });
    }
  });
});
