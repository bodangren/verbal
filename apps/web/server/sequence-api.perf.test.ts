import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import { expect, it } from "vitest";
import type { SequenceView } from "@verbal/core/project-db";
import {
  gapPointAfterWord,
  isNormalized,
  resolveCut,
  resolveRestoreKeys,
  type Operation,
  type ProjectedWord,
  type SequenceState,
} from "@verbal/sequence";
import { longTranscript } from "../../../packages/sequence/src/fixtures/long-transcript";
import { createSequenceApi } from "./sequence-api";
import { makeTestProject } from "./test-project";

function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

function stateOf(view: SequenceView, sequenceId: string): SequenceState {
  return {
    sequenceId,
    sourceId: view.sourceId ?? "",
    sourceDurationSeconds: 1800,
    items: view.items,
    paragraphBreaks: view.paragraphBreaks,
  };
}

function pickKeys(
  entries: readonly ProjectedWord[],
  count: number,
  random: () => number,
): string[] {
  const keys: string[] = [];
  while (keys.length < count && entries.length > 0) {
    const entry = entries[Math.floor(random() * entries.length)];
    if (entry !== undefined && !keys.includes(entry.key)) keys.push(entry.key);
  }
  return keys;
}

async function send(
  api: ReturnType<typeof createSequenceApi>,
  root: string,
  sequenceId: string,
  current: SequenceView,
  op: Operation,
): Promise<{ view: SequenceView; ms: number }> {
  const start = performance.now();
  const result = await api.post({
    root,
    opId: randomUUID(),
    sequenceId,
    expectedRevision: current.revision,
    op,
  });
  const ms = performance.now() - start;
  if (result.status !== 200) {
    throw new Error(`${op.kind} failed: ${JSON.stringify(result.body)}`);
  }
  return { view: result.body as SequenceView, ms };
}

it(
  "keeps 50 operation requests inside the time budget",
  async () => {
    const words = longTranscript();
    expect(isNormalized(words)).toBe(true);
    expect(words.length).toBe(4500);
    const project = makeTestProject({ media: { durationSeconds: 1800 }, words });

    try {
      const api = createSequenceApi();
      const sequenceId = project.sequenceId;
      if (sequenceId === null) throw new Error("no sequence");

      const first = await api.get({ root: project.root });
      if (first.status !== 200) throw new Error(`GET failed: ${JSON.stringify(first.body)}`);
      let view = first.body as SequenceView;
      const random = seededRandom(7);

      for (let index = 0; index < 200; index += 1) {
        const kept = view.projection.filter((word) => word.state === "kept");
        const keys = pickKeys(kept, 1 + Math.floor(random() * 3), random);
        const targets = resolveCut(stateOf(view, sequenceId), view.projection, words, keys);
        if (!Array.isArray(targets)) throw new Error(targets.message);
        view = (await send(api, project.root, sequenceId, view, { kind: "cut", targets })).view;
      }

      const kinds: Operation["kind"][] = [];
      for (let index = 0; index < 30; index += 1) kinds.push("cut");
      for (let index = 0; index < 10; index += 1) kinds.push("restore");
      for (let index = 0; index < 5; index += 1) kinds.push("insertGap");
      for (let index = 0; index < 5; index += 1) kinds.push("undo");
      for (let index = kinds.length - 1; index > 0; index -= 1) {
        const other = Math.floor(random() * (index + 1));
        [kinds[index], kinds[other]] = [kinds[other]!, kinds[index]!];
      }

      const samples: number[] = [];
      for (const kind of kinds) {
        const state = stateOf(view, sequenceId);
        let op: Operation;
        switch (kind) {
          case "cut": {
            const kept = view.projection.filter((word) => word.state === "kept");
            const keys = pickKeys(kept, 1 + Math.floor(random() * 3), random);
            const targets = resolveCut(state, view.projection, words, keys);
            if (!Array.isArray(targets)) throw new Error(targets.message);
            op = { kind: "cut", targets };
            break;
          }
          case "restore": {
            const removed = view.projection.filter((word) => word.state === "removed");
            const keys = pickKeys(removed, 1 + Math.floor(random() * 3), random);
            const resolved = resolveRestoreKeys(state, view.projection, words, keys);
            if (!("targets" in resolved)) throw new Error(resolved.message);
            op = { kind: "restore", targets: resolved.targets };
            break;
          }
          case "insertGap": {
            const kept = view.projection.filter((word) => word.state === "kept");
            const key = pickKeys(kept, 1, random)[0];
            if (key === undefined) throw new Error("no kept word for a gap");
            const resolved = gapPointAfterWord(state, view.projection, key);
            if (!resolved.ok) throw new Error(resolved.message);
            op = { kind: "insertGap", at: resolved.point, seconds: 0.5 };
            break;
          }
          case "undo":
            op = { kind: "undo" };
            break;
          default:
            throw new Error(`unexpected operation kind ${kind}`);
        }
        const result = await send(api, project.root, sequenceId, view, op);
        samples.push(result.ms);
        view = result.view;
      }

      expect(samples).toHaveLength(50);
      const sorted = [...samples].sort((a, b) => a - b);
      const median = (sorted[24]! + sorted[25]!) / 2;
      const p95 = sorted[Math.ceil(sorted.length * 0.95) - 1]!;
      console.log(`operation times: median ${median.toFixed(1)} ms, p95 ${p95.toFixed(1)} ms`);
      expect(median).toBeLessThanOrEqual(100);
      expect(p95).toBeLessThanOrEqual(150);
    } finally {
      project.cleanup();
    }
  },
  120_000,
);
