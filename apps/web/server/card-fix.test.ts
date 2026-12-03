import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { TakeWord } from "@verbal/takes";
import {
  attemptCutStep,
  mapMarkerTimes,
  attemptIntervals,
  pauseCutStep,
  planDraft,
  splitBeats,
} from "@verbal/takes";
import { canonicalJson } from "@verbal/storyboard/hash";
import { openSpeechDatabase } from "./speech-db";
import { checkCardFix } from "./card-fix";
import { makeTestProject, type TestProject } from "./test-project";

const projects: TestProject[] = [];

afterEach(() => {
  while (projects.length > 0) projects.pop()!.cleanup();
});

type TakeSpec = { beatId: string; words: string[] };

function seed(script: string, takes: TakeSpec[]) {
  const beats = splitBeats(script, "en");
  const words: TakeWord[] = [];
  takes.forEach((take, index) => {
    const base = index * 10;
    take.words.forEach((text, position) => {
      words.push({ text, start: base + position * 0.5, end: base + position * 0.5 + 0.4 });
    });
  });
  const project = makeTestProject({
    media: { fileName: "clip.mp4", durationSeconds: takes.length * 10 },
    words: words.map((word, index) => ({ id: `w${index}`, ...word })),
  });
  projects.push(project);
  const takeId = "take-1";
  const db = project.open();
  try {
    const markers: { seq: number; kind: "start" | "next"; beatId: string; attempt: number; recordedSeconds: number }[] = [];
    takes.forEach((take, index) => {
      const base = index * 10;
      markers.push(index === 0
        ? { seq: 0, kind: "start", beatId: take.beatId, attempt: 1, recordedSeconds: base }
        : { seq: index, kind: "next", beatId: take.beatId, attempt: 1, recordedSeconds: base });
    });
    db.recordTakeUpload({
      take: {
        id: takeId,
        uploadPath: "takes/take-1.webm",
        scriptJson: JSON.stringify(beats.map((beat) => ({ beatId: beat.id, text: beat.text }))),
        language: "en",
        recordedSeconds: takes.length * 10,
      },
      markers,
    });
    db.completeStep(takeId, { step: "normalized", normalizedPath: "takes/take-1.mp4" });
    db.completeStep(takeId, { step: "registered", sourceId: project.sourceId! });
    db.completeStep(takeId, { step: "transcribed", transcriptVersion: 1 });
    const stored = db.markers(takeId);
    const mapped = mapMarkerTimes(
      stored.map((marker) => ({
        kind: marker.kind,
        beatId: marker.beatId,
        attempt: marker.attempt,
        recordedSeconds: marker.recordedSeconds,
      })),
      takes.length * 10,
      takes.length * 10,
    );
    const checked = attemptIntervals(mapped, takes.length * 10);
    if (!checked.ok) throw new Error(checked.reason);
    const base = { beats, words, sourceSeconds: takes.length * 10, language: "en" as const };
    const input = checked.unmarked
      ? { ...base, unmarked: true as const }
      : {
          ...base,
          intervals: checked.intervals.map((interval, index) => ({
            beatId: mapped[index]!.beatId,
            attempt: mapped[index]!.attempt,
            start: interval.start,
            end: interval.end,
          })),
        };
    const plan = planDraft(input);
    const applied = db.applyDraft({
      takeId,
      sequenceId: project.sequenceId!,
      expectedRevision: 0,
      transcriptVersion: 1,
      steps: [attemptCutStep(takeId, plan.attemptRanges), pauseCutStep(takeId, plan.pauseRanges)],
    });
    expect(applied.status).toBe(200);
  } finally {
    db.close();
  }
  return { project, takeId, beats };
}

function writeHearRow(
  root: string,
  input: {
    heardId: string;
    targets: unknown;
    textHash: string;
    settingsHash?: string;
    transcriptVersion?: number;
    revision?: number;
  },
): void {
  const db = openSpeechDatabase(root);
  try {
    const project = db.prepare("SELECT id FROM project").get() as { id: string };
    const sequence = db.prepare("SELECT id, source_id, revision FROM sequences LIMIT 1").get() as {
      id: string;
      source_id: string;
      revision: number;
    };
    const assetBytes = Buffer.from(`matched ${input.heardId}`);
    const assetId = createHash("sha256").update(assetBytes).digest("hex");
    const relative = `assets/speech/${assetId}.wav`;
    mkdirSync(path.join(root, "assets", "speech"), { recursive: true });
    writeFileSync(path.join(root, relative), assetBytes);
    db.prepare(
      `INSERT INTO speech_assets
         (asset_id, provider, kind, path, media_type, duration_seconds, sample_rate,
          channels, created_at)
       VALUES (?, 'fake', 'matched', ?, 'audio/wav', 1.2, 48000, 2, ?)`,
    ).run(assetId, relative, new Date().toISOString());
    db.prepare(
      `INSERT INTO hear_records
         (heard_id, project_id, source_id, sequence_id, transcript_version, revision,
          targets_json, card_json, text_hash, settings_hash, asset_id, provider_asset_id,
          duration_seconds, words_json, cover_source_seconds, created_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      input.heardId,
      project.id,
      sequence.source_id,
      sequence.id,
      input.transcriptVersion ?? 1,
      input.revision ?? sequence.revision,
      typeof input.targets === "string" ? input.targets : canonicalJson(input.targets),
      input.textHash,
      input.settingsHash ?? "settings-hash",
      assetId,
      `provider-${assetId}`,
      1.2,
      JSON.stringify([{ id: "heard:w1", text: "fixed", start: 0, end: 0.5 }]),
      0,
      new Date().toISOString(),
      new Date(Date.now() + 30 * 60 * 1000).toISOString(),
    );
  } finally {
    db.close();
  }
}

describe("checkCardFix", () => {
  it("accepts the exact span and returns its targets", () => {
    const { project, takeId } = seed("Call 1999 now.", [
      { beatId: "b0", words: ["Call", "2000", "now"] },
    ]);
    const db = project.open();
    try {
      const view = db.view();
      const clip = view.items.find((item) => item.kind === "clip")!;
      if (clip.kind !== "clip") throw new Error("no clip");
      const targets = [{ itemId: clip.id, inSeconds: 0.5, outSeconds: 0.9 }];
      const heardId = randomUUID();
      writeHearRow(project.root, {
        heardId,
        targets,
        textHash: "text-hash-for-fixed",
      });
      const take = db.take(takeId)!;
      const result = checkCardFix(db, project.root, {
        card: { takeId, scriptRevision: take.scriptRevision, beatId: "b0" },
        sequenceId: view.sequenceId!,
        expectedRevision: view.revision,
        transcriptVersion: 1,
        heardId,
      });
      expect(result).toEqual({
        ok: true,
        targets,
        text: "1999",
      });
    } finally {
      db.close();
    }
  });

  it("refuses a changed script revision", () => {
    const { project, takeId } = seed("Call 1999 now.", [
      { beatId: "b0", words: ["Call", "2000", "now"] },
    ]);
    const db = project.open();
    try {
      const view = db.view();
      const clip = view.items.find((item) => item.kind === "clip")!;
      if (clip.kind !== "clip") throw new Error("no clip");
      const heardId = randomUUID();
      writeHearRow(project.root, {
        heardId,
        targets: [{ itemId: clip.id, inSeconds: 0.5, outSeconds: 0.9 }],
        textHash: "text-hash-for-fixed",
      });
      const result = checkCardFix(db, project.root, {
        card: { takeId, scriptRevision: "changed-revision", beatId: "b0" },
        sequenceId: view.sequenceId!,
        expectedRevision: view.revision,
        transcriptVersion: 1,
        heardId,
      });
      expect(result).toEqual({
        ok: false,
        code: "card-changed",
        message: expect.stringContaining("script"),
      });
    } finally {
      db.close();
    }
  });

  it("refuses a retranscribed take", () => {
    const { project, takeId } = seed("Call 1999 now.", [
      { beatId: "b0", words: ["Call", "2000", "now"] },
    ]);
    const db = project.open();
    const view = db.view();
    const clip = view.items.find((item) => item.kind === "clip")!;
    if (clip.kind !== "clip") throw new Error("no clip");
    const heardId = randomUUID();
    writeHearRow(project.root, {
      heardId,
      targets: [{ itemId: clip.id, inSeconds: 0.5, outSeconds: 0.9 }],
      textHash: "text-hash-for-fixed",
    });
    const take = db.take(takeId)!;
    db.close();
    const reopened = project.open();
    try {
      reopened.addTranscriptVersion(view.sourceId!, {
        engine: "test",
        language: "en",
        words: [
          { id: "w0", text: "Call", start: 0, end: 0.4 },
          { id: "w1", text: "2000", start: 0.5, end: 0.9 },
          { id: "w2", text: "now", start: 1, end: 1.4 },
        ],
      });
    } finally {
      reopened.close();
    }
    const retry = project.open();
    try {
      const result = checkCardFix(retry, project.root, {
        card: { takeId, scriptRevision: take.scriptRevision, beatId: "b0" },
        sequenceId: view.sequenceId!,
        expectedRevision: view.revision,
        transcriptVersion: 1,
        heardId,
      });
      expect(result).toEqual({
        ok: false,
        code: "card-changed",
        message: expect.stringContaining("transcript"),
      });
    } finally {
      retry.close();
    }
  });

  it("refuses a span list change", () => {
    const { project, takeId } = seed("Call 1999 now.", [
      { beatId: "b0", words: ["Call", "2000", "now"] },
    ]);
    const db = project.open();
    const view = db.view();
    const clip = view.items.find((item) => item.kind === "clip")!;
    if (clip.kind !== "clip") throw new Error("no clip");
    const heardId = randomUUID();
    writeHearRow(project.root, {
      heardId,
      targets: [{ itemId: clip.id, inSeconds: 0, outSeconds: 0.4 }],
      textHash: "text-hash-for-fixed",
    });
    const take = db.take(takeId)!;
    const result = checkCardFix(db, project.root, {
      card: { takeId, scriptRevision: take.scriptRevision, beatId: "b0" },
      sequenceId: view.sequenceId!,
      expectedRevision: view.revision,
      transcriptVersion: 1,
      heardId,
    });
    expect(result).toEqual({
      ok: false,
      code: "card-changed",
      message: expect.stringContaining("span"),
    });
    db.close();
  });

  it("refuses a closed card", () => {
    const { project, takeId } = seed("Call 1999 now.", [
      { beatId: "b0", words: ["Call", "2000", "now"] },
    ]);
    const db = project.open();
    try {
      const view = db.view();
      const clip = view.items.find((item) => item.kind === "clip")!;
      if (clip.kind !== "clip") throw new Error("no clip");
      const heardId = randomUUID();
      writeHearRow(project.root, {
        heardId,
        targets: [{ itemId: clip.id, inSeconds: 0.5, outSeconds: 0.9 }],
        textHash: "text-hash-for-fixed",
      });
      const take = db.take(takeId)!;
      const kept = db.applyOperation(
        {
          opId: randomUUID(),
          sequenceId: view.sequenceId!,
          expectedRevision: view.revision,
          op: {
            kind: "swap",
            restore: [],
            cut: [{ itemId: clip.id, inSeconds: 0, outSeconds: 0.4 }],
            card: { takeId, scriptRevision: take.scriptRevision, beatId: "b0", attemptIndex: 1 },
          },
        },
        "Swap beat 1",
      );
      expect(kept.status).toBe(200);
      const current = db.view();
      const result = checkCardFix(db, project.root, {
        card: { takeId, scriptRevision: take.scriptRevision, beatId: "b0" },
        sequenceId: current.sequenceId!,
        expectedRevision: current.revision,
        transcriptVersion: 1,
        heardId,
      });
      expect(result).toEqual({
        ok: false,
        code: "card-changed",
        message: expect.stringContaining("not open"),
      });
    } finally {
      db.close();
    }
  });

  it("refuses a partially cut error span even when the Hear names the kept fragment", () => {
    const { project, takeId } = seed("Call 1999 now.", [
      { beatId: "b0", words: ["Call", "2000", "now"] },
    ]);
    const db = project.open();
    try {
      const view = db.view();
      const clip = view.items.find((item) => item.kind === "clip")!;
      if (clip.kind !== "clip") throw new Error("no clip");
      const cut = db.applyOperation(
        {
          opId: randomUUID(),
          sequenceId: view.sequenceId!,
          expectedRevision: view.revision,
          op: {
            kind: "cut",
            targets: [{ itemId: clip.id, inSeconds: 0.5, outSeconds: 0.7 }],
          },
        },
        "Cut half the wrong number",
      );
      expect(cut.status).toBe(200);
      const current = db.view();
      const kept = current.items.find(
        (item) => item.kind === "clip" && item.inSeconds === 0.7,
      )!;
      const heardId = randomUUID();
      writeHearRow(project.root, {
        heardId,
        targets: [{ itemId: kept.id, inSeconds: 0.7, outSeconds: 0.9 }],
        textHash: "text-hash-for-fixed",
      });
      const take = db.take(takeId)!;
      const result = checkCardFix(db, project.root, {
        card: { takeId, scriptRevision: take.scriptRevision, beatId: "b0" },
        sequenceId: current.sequenceId!,
        expectedRevision: current.revision,
        transcriptVersion: 1,
        heardId,
      });
      expect(result).toEqual({
        ok: false,
        code: "card-changed",
        message: expect.stringContaining("span"),
      });
    } finally {
      db.close();
    }
  });
});
