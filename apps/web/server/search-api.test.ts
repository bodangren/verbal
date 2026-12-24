import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeTestProject, sampleWords, type TestProject } from "./test-project";

type SearchApi = {
  words: (query: {
    root: string;
    state?: "kept" | "removed" | "all";
  }) => Promise<{ status: number; body: unknown }>;
  search: (query: { root: string; q: string }) => Promise<{ status: number; body: unknown }>;
};

async function loadApi(): Promise<SearchApi> {
  const name = "./search-api";
  const mod = (await import(/* @vite-ignore */ name)) as Record<string, unknown>;
  const factory = mod.createSearchApi;
  if (typeof factory !== "function") {
    throw new Error("createSearchApi is not exported from ./search-api");
  }
  return (factory as () => SearchApi)();
}

const ENGLISH = [
  "one",
  "two",
  "three",
  "four",
  "five",
  "six",
  "seven",
  "eight",
  "nine",
  "ten",
  "eleven",
  "twelve",
];

// Real Thai words without spaces, invented for the test.
const THAI = [
  "สวัสดี",
  "วันนี้",
  "อากาศ",
  "ดีมาก",
  "เรา",
  "ไป",
  "ตลาด",
  "ซื้อ",
  "ข้าว",
  "ผลไม้",
  "กลับ",
  "บ้าน",
];

let project: TestProject;
let thaiProject: TestProject;
let api: SearchApi;

beforeEach(async () => {
  vi.stubEnv("SPEECH_PROVIDER", "fake");
  project = makeTestProject({
    media: { fileName: "clip.mp4", durationSeconds: 10 },
    words: sampleWords(ENGLISH),
  });
  thaiProject = makeTestProject({
    name: "Thai project",
    media: { fileName: "clip.mp4", durationSeconds: 10 },
    words: sampleWords(THAI),
    language: "th",
  });
  api = await loadApi();
});

afterEach(() => {
  vi.unstubAllEnvs();
  project.cleanup();
  thaiProject.cleanup();
});

function seqId(p: TestProject): string {
  if (p.sequenceId === null) throw new Error("missing sequence id");
  return p.sequenceId;
}

function clipId(p: TestProject): string {
  return `${seqId(p)}:c0`;
}

function key(p: TestProject, wordIndex: number): string {
  return `w${wordIndex}@${clipId(p)}`;
}

async function cutWord(p: TestProject, wordIndex: number, opId: string): Promise<void> {
  const db = p.open();
  try {
    const v = db.view();
    const target = v.projection.find((word) => word.key === key(p, wordIndex));
    if (!target || target.itemId === null) throw new Error("missing target word");
    const result = db.applyOperation(
      {
        opId,
        sequenceId: seqId(p),
        expectedRevision: v.revision,
        op: {
          kind: "cut",
          targets: [{ itemId: target.itemId, inSeconds: target.start, outSeconds: target.end }],
        },
      },
      "cut",
      () => new Date("2026-11-28T09:00:00.000Z"),
    );
    if (result.status !== 200) throw new Error(`cut failed: ${result.status}`);
  } finally {
    db.close();
  }
}

describe("GET /api/sequence/words", () => {
  it("returns snapshot and outputSeconds, with null for a removed word", async () => {
    await cutWord(project, 2, "cut-2");

    const result = await api.words({ root: project.root, state: "all" });

    expect(result.status).toBe(200);
    const body = result.body as {
      sequenceId: string;
      revision: number;
      transcriptVersion: number;
      words: Array<{
        key: string;
        wordId: string;
        text: string;
        start: number;
        end: number;
        state: string;
        paragraphStart: boolean;
        origin: string;
        outputSeconds: number | null;
      }>;
    };
    expect(body.sequenceId).toBe(seqId(project));
    expect(typeof body.revision).toBe("number");
    expect(body.transcriptVersion).toBe(1);
    expect(body.words).toHaveLength(12);

    // The cut puts the word into a removed item, so its key is not the one of the first clip.
    const removed = body.words.find((word) => word.wordId === "w2");
    expect(removed).toBeDefined();
    expect(removed?.state).toBe("removed");
    expect(removed?.outputSeconds).toBeNull();

    const kept = body.words.find((word) => word.key === key(project, 0));
    expect(kept).toBeDefined();
    expect(kept?.state).toBe("kept");
    expect(typeof kept?.outputSeconds).toBe("number");
    expect((kept?.outputSeconds ?? -1) >= 0).toBe(true);
  });
});

describe("GET /api/search", () => {
  it("finds an English phrase across two words with both keys and output seconds", async () => {
    const result = await api.search({ root: project.root, q: "three four" });

    expect(result.status).toBe(200);
    const body = result.body as {
      sequenceId: string;
      revision: number;
      transcriptVersion: number;
      matches: Array<{
        fromKey: string;
        toKey: string;
        startSeconds: number;
        endSeconds: number;
      }>;
    };
    expect(body.sequenceId).toBe(seqId(project));
    expect(typeof body.revision).toBe("number");
    expect(body.transcriptVersion).toBe(1);
    expect(body.matches).toHaveLength(1);
    expect(body.matches[0]?.fromKey).toBe(key(project, 2));
    expect(body.matches[0]?.toKey).toBe(key(project, 3));
    expect(typeof body.matches[0]?.startSeconds).toBe("number");
    expect(typeof body.matches[0]?.endSeconds).toBe("number");
    expect((body.matches[0]?.endSeconds ?? 0) > (body.matches[0]?.startSeconds ?? 0)).toBe(true);
  });

  it("matches a Thai phrase without spaces", async () => {
    const result = await api.search({ root: thaiProject.root, q: "ตลาดซื้อ" });

    expect(result.status).toBe(200);
    const body = result.body as {
      matches: Array<{ fromKey: string; toKey: string }>;
    };
    expect(body.matches).toHaveLength(1);
    expect(body.matches[0]?.fromKey).toBe(key(thaiProject, 6));
    expect(body.matches[0]?.toKey).toBe(key(thaiProject, 7));
  });

  it("does not match across a removed word", async () => {
    await cutWord(project, 2, "cut-2");

    const result = await api.search({ root: project.root, q: "two four" });

    expect(result.status).toBe(200);
    const body = result.body as { matches: unknown[] };
    expect(body.matches).toHaveLength(0);
  });

  it("returns two matches with different keys for a repeated word", async () => {
    const repeated = makeTestProject({
      name: "Repeated",
      media: { fileName: "clip.mp4", durationSeconds: 10 },
      words: sampleWords(["alpha", "beta", "alpha", "gamma"]),
    });
    try {
      const repeatedApi = await loadApi();
      const result = await repeatedApi.search({ root: repeated.root, q: "alpha" });
      expect(result.status).toBe(200);
      const body = result.body as { matches: Array<{ fromKey: string; toKey: string }> };
      expect(body.matches).toHaveLength(2);
      expect(body.matches[0]?.fromKey).not.toBe(body.matches[1]?.fromKey);
    } finally {
      repeated.cleanup();
    }
  });

  it("refuses a blank query with 400 invalid-query", async () => {
    const result = await api.search({ root: project.root, q: "   " });

    expect(result.status).toBe(400);
    expect(result.body).toMatchObject({ code: "invalid-query" });
  });
});

describe("GET /api/sequence/words and /api/search further rules", () => {
  it.each([
    ["kept", 11],
    ["removed", 1],
  ] as const)("returns only the %s words for that state", async (state, count) => {
    await cutWord(project, 2, "cut-2");

    const result = await api.words({ root: project.root, state });

    const body = result.body as { words: Array<{ state: string }> };
    expect(body.words).toHaveLength(count);
    expect(body.words.every((word) => word.state === state)).toBe(true);
  });

  it("refuses an unknown state with 400 invalid-query", async () => {
    const result = await api.words({ root: project.root, state: "gone" as never });

    expect(result.status).toBe(400);
    expect(result.body).toMatchObject({ code: "invalid-query" });
  });

  it("gives an empty list for a project without a transcript", async () => {
    const bare = makeTestProject({ media: { fileName: "clip.mp4", durationSeconds: 10 } });
    try {
      const result = await api.words({ root: bare.root });

      expect(result.status).toBe(200);
      expect(result.body).toMatchObject({ transcriptVersion: null, words: [] });
    } finally {
      bare.cleanup();
    }
  });

  it("gives output seconds after a cut and ends a match at the end of its last word", async () => {
    await cutWord(project, 0, "cut-0");

    const result = await api.search({ root: project.root, q: "THREE Four" });

    const body = result.body as { matches: Array<{ startSeconds: number; endSeconds: number }> };
    // The cut removes the source from 0 s to 0.4 s. "three" starts at 1 s and "four" at 1.5 s.
    expect(body.matches[0]?.startSeconds).toBeCloseTo(0.6, 5);
    expect(body.matches[0]?.endSeconds).toBeCloseTo(1.5, 5);
  });

  it("opens a project without a reason row and lists its history as before", async () => {
    await cutWord(project, 2, "cut-2");

    const db = project.open();
    try {
      const entry = db.view().history[0];
      expect(entry).toBeDefined();
      expect(entry !== undefined && "reason" in entry).toBe(false);
    } finally {
      db.close();
    }
  });
});
