// The hour case: one hour of speech is about 10,000 words. The word and search
// reads must stay far below a second of their own work per thousand words.
import { performance } from "node:perf_hooks";
import { expect, it } from "vitest";
import { createSearchApi } from "./search-api";
import { makeTestProject, sampleWords } from "./test-project";

const WORDS = 10_000;
const CUTS = 500;

it(`reads and searches ${WORDS} words of an edited hour`, async () => {
  const words = sampleWords(Array.from({ length: WORDS }, (_, index) => `word${index}`));
  const project = makeTestProject({
    media: { fileName: "clip.mp4", durationSeconds: WORDS / 2 },
    words,
  });
  try {
    const db = project.open();
    try {
      // One operation that removes every 20th word gives about 1,000 items.
      const clip = `${project.sequenceId}:c0`;
      const result = db.applyOperation(
        {
          opId: "cut-many",
          sequenceId: project.sequenceId!,
          expectedRevision: 0,
          op: {
            kind: "cut",
            targets: Array.from({ length: CUTS }, (_, index) => {
              const word = words[index * 20 + 10]!;
              return { itemId: clip, inSeconds: word.start, outSeconds: word.end };
            }),
          },
        },
        "cut",
      );
      expect(result.status).toBe(200);
    } finally {
      db.close();
    }
    const api = createSearchApi();

    let started = performance.now();
    const read = await api.words({ root: project.root });
    const wordsMs = performance.now() - started;
    started = performance.now();
    const found = await api.search({ root: project.root, q: "word9998 word9999" });
    const searchMs = performance.now() - started;

    console.info(
      `hour case: ${WORDS} words, ${CUTS} cuts, words ${wordsMs.toFixed(0)} ms, search ${searchMs.toFixed(0)} ms`,
    );
    expect((read.body as { words: unknown[] }).words).toHaveLength(WORDS);
    expect((found.body as { matches: unknown[] }).matches).toHaveLength(1);
    expect(wordsMs).toBeLessThan(2000);
    expect(searchMs).toBeLessThan(2000);
  } finally {
    project.cleanup();
  }
}, 60_000);
