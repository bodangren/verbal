import { createHash, randomUUID } from "node:crypto";
import { ProjectDb } from "@verbal/core/project-db";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createCleanupApi } from "./cleanup-api";
import { createSequenceApi } from "./sequence-api";
import { makeTestProject, sampleWords, type TestProject } from "./test-project";

type EditApi = {
  post: (body: unknown) => Promise<{ status: number; body: unknown }>;
};

async function loadEditApi(): Promise<EditApi> {
  const name = "./sequence-edit";
  const mod = (await import(/* @vite-ignore */ name)) as Record<string, unknown>;
  const factory = mod.createSequenceEditApi;
  if (typeof factory !== "function") {
    throw new Error("createSequenceEditApi is not exported from ./sequence-edit");
  }
  return (factory as () => EditApi)();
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
let api: EditApi;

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
  api = await loadEditApi();
});

afterEach(() => {
  vi.unstubAllEnvs();
  project.cleanup();
  thaiProject.cleanup();
});

/**
 * The projection key of one word in the view of now. A cut puts words into new
 * items, so their keys change.
 */
function key(p: TestProject, wordIndex: number): string {
  const word = view(p).projection.find((entry) => entry.wordId === `w${wordIndex}`);
  if (word === undefined) throw new Error(`no word w${wordIndex}`);
  return word.key;
}

function view(p: TestProject) {
  const db = p.open();
  try {
    return db.view();
  } finally {
    db.close();
  }
}

/** A request id is a UUID, as on `POST /api/sequence/ops`. One label gives one UUID. */
function uuidOf(label: string): string {
  const hex = createHash("sha256").update(label).digest("hex");
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20, 32)].join("-");
}

function editBody(
  p: TestProject,
  intent: unknown,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  const v = view(p);
  const { opId, ...rest } = overrides;
  return {
    root: p.root,
    opId: typeof opId === "string" ? uuidOf(opId) : randomUUID(),
    sequenceId: v.sequenceId,
    expectedRevision: v.revision,
    transcriptVersion: v.transcriptVersion,
    intent,
    ...rest,
  };
}

function texts(p: TestProject): string[] {
  return view(p)
    .projection.filter((word) => word.state === "kept")
    .map((word) => word.text);
}

function removedTexts(p: TestProject): string[] {
  return view(p)
    .projection.filter((word) => word.state === "removed")
    .map((word) => word.text);
}

async function post(p: TestProject, intent: unknown, overrides: Record<string, unknown> = {}) {
  return api.post(editBody(p, intent, overrides));
}

async function applyCut(
  p: TestProject,
  from: number,
  to: number,
  opId = `cut-${from}-${to}`,
): Promise<void> {
  const result = await post(p, { kind: "cut", from: key(p, from), to: key(p, to) }, { opId });
  if (result.status !== 200) {
    throw new Error(`setup cut failed: ${result.status} ${JSON.stringify(result.body)}`);
  }
}

describe("POST /api/sequence/edit", () => {
  it("cuts kept keys from..to and removes exactly those keys", async () => {
    const result = await post(
      project,
      { kind: "cut", from: key(project, 1), to: key(project, 3) },
      { opId: "cut-1-3" },
    );

    expect(result.status).toBe(200);
    expect(texts(project)).toEqual([
      "one",
      "five",
      "six",
      "seven",
      "eight",
      "nine",
      "ten",
      "eleven",
      "twelve",
    ]);
    expect(removedTexts(project)).toEqual(["two", "three", "four"]);
  });

  it("cuts a range that contains a removed key by skipping it", async () => {
    await applyCut(project, 2, 2, "setup-cut-middle");

    const result = await post(
      project,
      { kind: "cut", from: key(project, 1), to: key(project, 3) },
      { opId: "cut-skip-removed" },
    );

    expect(result.status).toBe(200);
    expect(texts(project)).toEqual([
      "one",
      "five",
      "six",
      "seven",
      "eight",
      "nine",
      "ten",
      "eleven",
      "twelve",
    ]);
  });

  it("refuses a cut of only removed keys with 422 empty-edit", async () => {
    await applyCut(project, 1, 3, "setup-cut-1-3");
    const before = view(project);

    const result = await post(
      project,
      { kind: "cut", from: key(project, 1), to: key(project, 3) },
      { opId: "cut-only-removed" },
    );

    expect(result.status).toBe(422);
    expect(result.body).toMatchObject({ code: "empty-edit" });
    const after = view(project);
    expect(after.revision).toBe(before.revision);
    expect(texts(project)).toEqual([
      "one",
      "five",
      "six",
      "seven",
      "eight",
      "nine",
      "ten",
      "eleven",
      "twelve",
    ]);
  });

  it("restores removed keys in the range and brings them back in place", async () => {
    await applyCut(project, 1, 3, "setup-cut-1-3");

    const result = await post(
      project,
      { kind: "restore", from: key(project, 1), to: key(project, 3) },
      { opId: "restore-1-3" },
    );

    expect(result.status).toBe(200);
    expect(texts(project)).toEqual(ENGLISH);
  });

  it("refuses restore of kept keys with 422 empty-edit", async () => {
    const before = view(project);

    const result = await post(
      project,
      { kind: "restore", from: key(project, 1), to: key(project, 3) },
      { opId: "restore-kept" },
    );

    expect(result.status).toBe(422);
    expect(result.body).toMatchObject({ code: "empty-edit" });
    expect(view(project).revision).toBe(before.revision);
    expect(texts(project)).toEqual(ENGLISH);
  });

  it("moves kept keys before another key", async () => {
    const result = await post(
      project,
      { kind: "move", from: key(project, 1), to: key(project, 2), before: key(project, 7) },
      { opId: "move-before" },
    );

    expect(result.status).toBe(200);
    expect(texts(project)).toEqual([
      "one",
      "four",
      "five",
      "six",
      "seven",
      "two",
      "three",
      "eight",
      "nine",
      "ten",
      "eleven",
      "twelve",
    ]);
  });

  it("moves kept keys to the end with before null", async () => {
    const result = await post(
      project,
      { kind: "move", from: key(project, 1), to: key(project, 2), before: null },
      { opId: "move-end" },
    );

    expect(result.status).toBe(200);
    expect(texts(project)).toEqual([
      "one",
      "four",
      "five",
      "six",
      "seven",
      "eight",
      "nine",
      "ten",
      "eleven",
      "twelve",
      "two",
      "three",
    ]);
  });

  it("refuses move when before is inside the moved range with 400 invalid-intent", async () => {
    const before = view(project);

    const result = await post(
      project,
      { kind: "move", from: key(project, 1), to: key(project, 3), before: key(project, 2) },
      { opId: "move-inside" },
    );

    expect(result.status).toBe(400);
    expect(result.body).toMatchObject({ code: "invalid-intent" });
    expect(view(project).revision).toBe(before.revision);
    expect(texts(project)).toEqual(ENGLISH);
  });

  it("inserts a gap after a key", async () => {
    const result = await post(
      project,
      { kind: "gap", after: key(project, 4), seconds: 1.5 },
      { opId: "gap-1.5" },
    );

    expect(result.status).toBe(200);
    const v = view(project);
    const gaps = v.items.filter((item) => item.kind === "gap");
    expect(gaps).toHaveLength(1);
    expect(gaps[0]).toMatchObject({ kind: "gap", seconds: 1.5 });
    expect(texts(project)).toEqual(ENGLISH);
  });

  it("refuses gap seconds 0 with 400 invalid-intent", async () => {
    const before = view(project);
    const result = await post(
      project,
      { kind: "gap", after: key(project, 4), seconds: 0 },
      { opId: "gap-0" },
    );

    expect(result.status).toBe(400);
    expect(result.body).toMatchObject({ code: "invalid-intent" });
    expect(view(project).revision).toBe(before.revision);
  });

  it("refuses gap seconds 61 with 400 invalid-intent", async () => {
    const before = view(project);
    const result = await post(
      project,
      { kind: "gap", after: key(project, 4), seconds: 61 },
      { opId: "gap-61" },
    );

    expect(result.status).toBe(400);
    expect(result.body).toMatchObject({ code: "invalid-intent" });
    expect(view(project).revision).toBe(before.revision);
  });

  it("sets paragraph on at a kept key at the word start", async () => {
    const result = await post(
      project,
      { kind: "paragraph", at: key(project, 5), on: true },
      { opId: "para-on" },
    );

    expect(result.status).toBe(200);
    const v = view(project);
    const word = v.projection.find((entry) => entry.key === key(project, 5));
    expect(word).toBeDefined();
    // paragraph break is stored at the source start of that word
    expect(v.paragraphBreaks).toContain(word!.start);
  });

  it("sets paragraph off at a kept key", async () => {
    await post(project, { kind: "paragraph", at: key(project, 5), on: true }, { opId: "para-on-setup" });

    const result = await post(
      project,
      { kind: "paragraph", at: key(project, 5), on: false },
      { opId: "para-off" },
    );

    expect(result.status).toBe(200);
    const v = view(project);
    const word = v.projection.find((entry) => entry.key === key(project, 5));
    expect(word).toBeDefined();
    expect(v.paragraphBreaks).not.toContain(word!.start);
  });

  it("refuses paragraph at a removed key with 400 invalid-intent", async () => {
    await applyCut(project, 5, 5, "setup-cut-5");
    const before = view(project);

    const result = await post(
      project,
      { kind: "paragraph", at: key(project, 5), on: true },
      { opId: "para-removed" },
    );

    expect(result.status).toBe(400);
    expect(result.body).toMatchObject({ code: "invalid-intent" });
    expect(view(project).revision).toBe(before.revision);
  });

  it("refuses from after to with 400 invalid-range", async () => {
    const before = view(project);
    const result = await post(
      project,
      { kind: "cut", from: key(project, 4), to: key(project, 2) },
      { opId: "bad-range" },
    );

    expect(result.status).toBe(400);
    expect(result.body).toMatchObject({ code: "invalid-range" });
    expect(view(project).revision).toBe(before.revision);
  });

  it("refuses an unknown key with 404 unknown-word and key details", async () => {
    const before = view(project);
    const result = await post(
      project,
      { kind: "cut", from: "nope@missing", to: key(project, 2) },
      { opId: "unknown-key" },
    );

    expect(result.status).toBe(404);
    expect(result.body).toMatchObject({ code: "unknown-word" });
    expect((result.body as { key?: string }).key ?? (result.body as { details?: { key?: string } }).details?.key).toBe(
      "nope@missing",
    );
    expect(view(project).revision).toBe(before.revision);
  });

  it("refuses wrong sequenceId with 409 stale-sequence and current sequenceId", async () => {
    const before = view(project);
    const result = await post(
      project,
      { kind: "cut", from: key(project, 1), to: key(project, 2) },
      { opId: "wrong-seq", sequenceId: "seq_wrong" },
    );

    expect(result.status).toBe(409);
    expect(result.body).toMatchObject({ code: "stale-sequence", sequenceId: before.sequenceId });
    expect(view(project).revision).toBe(before.revision);
  });

  it("refuses stale revision with 409 stale-revision and revision", async () => {
    await applyCut(project, 0, 0, "setup-rev-bump");
    const before = view(project);

    const result = await post(
      project,
      { kind: "cut", from: key(project, 1), to: key(project, 2) },
      { opId: "stale-rev", expectedRevision: 0 },
    );

    expect(result.status).toBe(409);
    expect(result.body).toMatchObject({ code: "stale-revision", revision: before.revision });
    // State unchanged by the refused edit (still has the setup cut applied).
    expect(view(project).revision).toBe(before.revision);
  });

  it("refuses stale transcript version with 409 stale-transcript", async () => {
    const before = view(project);

    const result = await post(
      project,
      { kind: "cut", from: key(project, 1), to: key(project, 2) },
      { opId: "stale-tv", transcriptVersion: 999 },
    );

    expect(result.status).toBe(409);
    expect(result.body).toMatchObject({ code: "stale-transcript" });
    expect(view(project).revision).toBe(before.revision);
  });

  it("returns current view with replayed true for a known opId after an intervening edit", async () => {
    const first = await post(
      project,
      { kind: "cut", from: key(project, 1), to: key(project, 1) },
      { opId: "same-op" },
    );
    expect(first.status).toBe(200);
    // Intervening edit
    await applyCut(project, 2, 2, "intervening");
    const before = view(project);

    const replay = await post(
      project,
      { kind: "cut", from: key(project, 1), to: key(project, 1) },
      { opId: "same-op" },
    );

    expect(replay.status).toBe(200);
    expect((replay.body as { replayed?: boolean }).replayed).toBe(true);
    expect(view(project).revision).toBe(before.revision);
  });

  it("refuses cleanup with neither ids nor categories with 400 invalid-intent", async () => {
    const before = view(project);
    const result = await post(project, { kind: "cleanup" }, { opId: "cleanup-empty" });

    expect(result.status).toBe(400);
    expect(result.body).toMatchObject({ code: "invalid-intent" });
    expect(view(project).revision).toBe(before.revision);
  });

  it("refuses undo with nothing to undo with 422 empty-edit", async () => {
    const before = view(project);
    const result = await post(project, { kind: "undo" }, { opId: "undo-empty" });

    expect(result.status).toBe(422);
    expect(result.body).toMatchObject({ code: "empty-edit" });
    expect(view(project).revision).toBe(before.revision);
  });

  it("undo and redo match POST /api/sequence/ops behavior", async () => {
    await applyCut(project, 1, 2, "setup-for-undo");
    const afterCut = view(project);

    const undo = await post(project, { kind: "undo" }, { opId: "undo-1" });
    expect(undo.status).toBe(200);
    expect(texts(project)).toEqual(ENGLISH);

    const redo = await post(project, { kind: "redo" }, { opId: "redo-1" });
    expect(redo.status).toBe(200);
    expect(view(project).revision).toBeGreaterThan(afterCut.revision - 1);
    expect(texts(project)).toEqual([
      "one",
      "four",
      "five",
      "six",
      "seven",
      "eight",
      "nine",
      "ten",
      "eleven",
      "twelve",
    ]);
  });

  it("refuses reason on undo with 400 invalid-reason", async () => {
    await applyCut(project, 1, 1, "setup-undo-reason");
    const before = view(project);

    const result = await post(
      project,
      { kind: "undo" },
      { opId: "undo-with-reason", reason: "because" },
    );

    expect(result.status).toBe(400);
    expect(result.body).toMatchObject({ code: "invalid-reason" });
    expect(view(project).revision).toBe(before.revision);
  });

  it("refuses reasons of 0 and 201 characters and with U+0007 with 400 invalid-reason", async () => {
    const before = view(project);
    const empty = await post(
      project,
      { kind: "cut", from: key(project, 0), to: key(project, 0) },
      { opId: "reason-empty", reason: "   " },
    );
    const long = await post(
      project,
      { kind: "cut", from: key(project, 0), to: key(project, 0) },
      { opId: "reason-long", reason: "a".repeat(201) },
    );
    const control = await post(
      project,
      { kind: "cut", from: key(project, 0), to: key(project, 0) },
      { opId: "reason-control", reason: "bad\u0007reason" },
    );

    expect(empty.status).toBe(400);
    expect(empty.body).toMatchObject({ code: "invalid-reason" });
    expect(long.status).toBe(400);
    expect(long.body).toMatchObject({ code: "invalid-reason" });
    expect(control.status).toBe(400);
    expect(control.body).toMatchObject({ code: "invalid-reason" });
    expect(view(project).revision).toBe(before.revision);
    expect(texts(project)).toEqual(ENGLISH);
  });

  it("cuts Thai words with the same result as English", async () => {
    const result = await post(
      thaiProject,
      { kind: "cut", from: key(thaiProject, 1), to: key(thaiProject, 3) },
      { opId: "thai-cut" },
    );

    expect(result.status).toBe(200);
    expect(texts(thaiProject)).toEqual([
      "สวัสดี",
      "เรา",
      "ไป",
      "ตลาด",
      "ซื้อ",
      "ข้าว",
      "ผลไม้",
      "กลับ",
      "บ้าน",
    ]);
  });
});

describe("POST /api/sequence/edit cleanup with the proposals of the project", () => {
  // Two fillers and one stutter: the detector finds three proposals.
  const SPOKEN = ["um", "one", "two", "two", "three", "uh", "four"];
  let spoken: TestProject;

  beforeEach(() => {
    spoken = makeTestProject({
      media: { fileName: "clip.mp4", durationSeconds: 10 },
      words: sampleWords(SPOKEN),
    });
  });

  afterEach(() => spoken.cleanup());

  async function proposalIds(category: string): Promise<string[]> {
    const { proposals } = await createCleanupApi().proposals(spoken.root);
    return proposals.filter((proposal) => proposal.category === category).map(({ id }) => id);
  }

  it("removes exactly the words of two proposal ids", async () => {
    const ids = await proposalIds("filler");
    expect(ids).toHaveLength(2);

    const result = await post(spoken, { kind: "cleanup", proposalIds: ids });

    expect(result.status).toBe(200);
    expect(removedTexts(spoken)).toEqual(["um", "uh"]);
    expect(view(spoken).history[0]?.label).toBe("Removed 2 Cleanup Words");
  });

  it("removes only the fillers for the category filler", async () => {
    const result = await post(spoken, { kind: "cleanup", categories: ["filler"] });

    expect(result.status).toBe(200);
    expect(texts(spoken)).toEqual(["one", "two", "two", "three", "four"]);
  });

  it("takes the intersection of ids and categories", async () => {
    const ids = [...(await proposalIds("filler")).slice(0, 1), ...(await proposalIds("stutter"))];

    const result = await post(spoken, { kind: "cleanup", proposalIds: ids, categories: ["filler"] });

    expect(result.status).toBe(200);
    expect(removedTexts(spoken)).toEqual(["um"]);
  });

  it("refuses an empty intersection with 422 empty-edit", async () => {
    const ids = await proposalIds("stutter");

    const result = await post(spoken, { kind: "cleanup", proposalIds: ids, categories: ["filler"] });

    expect(result.status).toBe(422);
    expect(result.body).toMatchObject({ code: "empty-edit" });
    expect(view(spoken).revision).toBe(0);
  });

  it.each([
    ["id", { proposalIds: ["p1", "p99"] }, { proposalIds: ["p99"] }],
    ["category", { categories: ["filler", "pause"] }, { categories: ["pause"] }],
  ])("refuses an unknown %s, names it and writes nothing", async (_name, lists, named) => {
    const result = await post(spoken, { kind: "cleanup", ...lists });

    expect(result.status).toBe(400);
    expect(result.body).toMatchObject({ code: "invalid-intent", ...named });
    expect(view(spoken).revision).toBe(0);
  });
});

describe("POST /api/sequence/edit further rules", () => {
  it.each([
    ["no transcriptVersion", { transcriptVersion: undefined }],
    ["a negative revision", { expectedRevision: -1 }],
    ["a revision that is a text", { expectedRevision: "0" }],
  ])("refuses a body with %s with 400 invalid-request", async (_name, fields) => {
    const result = await post(project, { kind: "cut", from: key(project, 1), to: key(project, 1) }, fields);

    expect(result.status).toBe(400);
    expect(result.body).toMatchObject({ code: "invalid-request" });
  });

  it("refuses an unknown kind with 400 invalid-intent", async () => {
    const result = await post(project, { kind: "delete" });

    expect(result.status).toBe(400);
    expect(result.body).toMatchObject({ code: "invalid-intent" });
  });

  it("answers a known opId before the snapshot checks", async () => {
    const intent = { kind: "cut", from: key(project, 1), to: key(project, 1) };
    await post(project, intent, { opId: "first" });

    const replay = await post(project, intent, {
      opId: "first",
      sequenceId: "seq_gone",
      expectedRevision: 0,
      transcriptVersion: 999,
    });

    expect(replay.status).toBe(200);
    expect(replay.body).toMatchObject({ replayed: true, revision: 1 });
  });

  it("refuses a move before the word that follows with 422 empty-edit", async () => {
    const result = await post(project, {
      kind: "move",
      from: key(project, 1),
      to: key(project, 2),
      before: key(project, 3),
    });

    expect(result.status).toBe(422);
    expect(result.body).toMatchObject({ code: "empty-edit" });
    expect(view(project).revision).toBe(0);
  });

  it("refuses a move of the last words to the end with 422 empty-edit", async () => {
    // The recording ends with the handle of the last word, so nothing follows.
    const short = makeTestProject({
      media: { fileName: "clip.mp4", durationSeconds: 1.95 },
      words: sampleWords(ENGLISH.slice(0, 4)),
    });
    try {
      const result = await post(short, {
        kind: "move",
        from: key(short, 2),
        to: key(short, 3),
        before: null,
      });

      expect(result.status).toBe(422);
      expect(result.body).toMatchObject({ code: "empty-edit" });
    } finally {
      short.cleanup();
    }
  });

  it("refuses a paragraph state that the word has already with 422 empty-edit", async () => {
    const result = await post(project, { kind: "paragraph", at: key(project, 5), on: false });

    expect(result.status).toBe(422);
    expect(result.body).toMatchObject({ code: "empty-edit" });
  });

  it("stores the trimmed reason of an edit and keeps it after a reopen", async () => {
    const result = await post(
      project,
      { kind: "cut", from: key(project, 1), to: key(project, 1) },
      { reason: "  tighten the start  " },
    );

    expect(result.status).toBe(200);
    expect(view(project).history[0]).toMatchObject({ reason: "tighten the start" });
  });

  it("takes a reason of 200 characters", async () => {
    const result = await post(
      project,
      { kind: "gap", after: key(project, 1), seconds: 1 },
      { reason: "ก".repeat(200) },
    );

    expect(result.status).toBe(200);
  });
});

describe("POST /api/sequence/ops with a reason and a transcript version", () => {
  function opsBody(op: unknown, fields: Record<string, unknown>) {
    const current = view(project);
    return {
      root: project.root,
      opId: randomUUID(),
      sequenceId: current.sequenceId,
      expectedRevision: current.revision,
      op,
      ...fields,
    };
  }

  const gap = { kind: "insertGap", at: null, seconds: 1 };

  it("stores the reason", async () => {
    const result = await createSequenceApi().post(opsBody(gap, { reason: "room to breathe" }));

    expect(result.status).toBe(200);
    expect(view(project).history[0]).toMatchObject({ reason: "room to breathe" });
  });

  it.each([
    ["an empty reason", gap, " "],
    ["a reason that is not a text", gap, 7],
    ["a reason on undo", { kind: "undo" }, "because"],
    ["a reason on jump", { kind: "jump", targetSeq: 1 }, "because"],
  ])("refuses %s with 400 invalid-reason", async (_name, op, reason) => {
    const result = await createSequenceApi().post(opsBody(op, { reason }));

    expect(result.status).toBe(400);
    expect(result.body).toMatchObject({ code: "invalid-reason" });
    expect(view(project).revision).toBe(0);
  });

  it("refuses a stale transcriptVersion with 409 stale-transcript", async () => {
    const result = await createSequenceApi().post(opsBody(gap, { transcriptVersion: 999 }));

    expect(result.status).toBe(409);
    expect(result.body).toMatchObject({ code: "stale-transcript" });
    expect(view(project).revision).toBe(0);
  });
});

describe("POST /api/sequence/edit snapshot values", () => {
  const INTENTS = [
    ["cut", () => ({ kind: "cut", from: key(project, 1), to: key(project, 1) })],
    ["restore", () => ({ kind: "restore", from: key(project, 1), to: key(project, 1) })],
    ["move", () => ({ kind: "move", from: key(project, 1), to: key(project, 1), before: null })],
    ["gap", () => ({ kind: "gap", after: key(project, 1), seconds: 1 })],
    ["paragraph", () => ({ kind: "paragraph", at: key(project, 1), on: true })],
    ["cleanup", () => ({ kind: "cleanup", proposalIds: ["p1"] })],
  ] as const;

  it.each(INTENTS)("refuses %s without one of the three values with 400", async (_name, intent) => {
    for (const field of ["sequenceId", "expectedRevision", "transcriptVersion"]) {
      const result = await post(project, intent(), { [field]: undefined });

      expect(result.status, field).toBe(400);
      expect(result.body, field).toMatchObject({ code: "invalid-request" });
    }
    expect(view(project).revision).toBe(0);
  });

  it("refuses an opId that is not a UUID with 400 invalid-request", async () => {
    const body = editBody(project, { kind: "cut", from: key(project, 1), to: key(project, 1) });

    const result = await api.post({ ...body, opId: "op-1" });

    expect(result.status).toBe(400);
    expect(result.body).toMatchObject({ code: "invalid-request" });
    expect(view(project).revision).toBe(0);
  });

  it.each(["undo", "redo"])("refuses %s with a stale transcriptVersion", async (kind) => {
    await applyCut(project, 1, 1, "setup-1");
    await applyCut(project, 2, 2, "setup-2");
    await post(project, { kind: "undo" });
    const before = view(project);

    const result = await post(project, { kind }, { transcriptVersion: 999 });

    expect(result.status).toBe(409);
    expect(result.body).toMatchObject({ code: "stale-transcript", transcriptVersion: 1 });
    expect(view(project).revision).toBe(before.revision);
  });
});

describe("POST /api/sequence/edit when the project changes between the read and the write", () => {
  afterEach(() => vi.restoreAllMocks());

  /** Runs `change` once, after the route read the view and before its transaction. */
  function changeBeforeWrite(change: () => void): void {
    const write = ProjectDb.prototype.applyOperation;
    vi.spyOn(ProjectDb.prototype, "applyOperation").mockImplementationOnce(function (
      this: ProjectDb,
      ...args
    ) {
      change();
      return write.apply(this, args);
    });
  }

  function withDb(change: (db: ProjectDb) => void): void {
    const db = project.open();
    try {
      change(db);
    } finally {
      db.close();
    }
  }

  const cutOne = () => post(project, { kind: "cut", from: key(project, 1), to: key(project, 1) });

  it("answers stale-transcript with the version that the write read", async () => {
    changeBeforeWrite(() =>
      withDb((db) =>
        db.addTranscriptVersion(project.sourceId!, {
          engine: "test",
          language: "en",
          words: sampleWords(ENGLISH),
        }),
      ),
    );

    const result = await cutOne();

    expect(result.status).toBe(409);
    expect(result.body).toMatchObject({ code: "stale-transcript", transcriptVersion: 2 });
    expect(view(project).revision).toBe(0);
  });

  it("answers stale-revision with the revision that the write read", async () => {
    changeBeforeWrite(() =>
      withDb((db) => {
        const outcome = db.applyOperation(
          {
            opId: randomUUID(),
            sequenceId: project.sequenceId!,
            expectedRevision: 0,
            op: { kind: "insertGap", at: null, seconds: 1 },
          },
          "gap",
        );
        expect(outcome.status).toBe(200);
      }),
    );

    const result = await cutOne();

    expect(result.status).toBe(409);
    expect(result.body).toMatchObject({ code: "stale-revision", revision: 1 });
    expect(view(project).revision).toBe(1);
  });

  it("answers stale-sequence with the sequence that the write read", async () => {
    let other = "";
    changeBeforeWrite(() =>
      withDb((db) => {
        other = db.addSource({
          contentHash: "c".repeat(64),
          path: "assets/sources/other.mp4",
          mode: "copy",
          sizeBytes: 1,
          mtimeMs: 0,
          durationSeconds: 10,
          hasVideo: true,
          hasAudio: true,
        }).sequenceId;
      }),
    );

    const result = await cutOne();

    expect(result.status).toBe(409);
    expect(result.body).toMatchObject({ code: "stale-sequence", sequenceId: other });
  });
});

describe("POST /api/sequence/edit keeps to the named words", () => {
  type Spoken = { id: string; text: string; start: number; end: number };
  const APART: Spoken[] = [
    { id: "a", text: "say", start: 0.1, end: 0.4 },
    { id: "b", text: "this", start: 0.5, end: 0.8 },
  ];
  // Speech providers can give times that overlap.
  const OVERLAPPING: Spoken[] = [
    { id: "a", text: "say", start: 0.1, end: 0.8 },
    { id: "b", text: "this", start: 0.45, end: 0.85 },
  ];

  /** Replaces "six" with a generated clip of one second that says `words`. */
  function punch(words: Spoken[]): void {
    const db = project.open();
    try {
      const op = {
        kind: "punchIn" as const,
        targets: [{ itemId: `${project.sequenceId}:c0`, inSeconds: 2.5, outSeconds: 2.9 }],
        assetId: "a".repeat(64),
        heardId: "heard-1",
        transcriptVersion: 1,
        heardSettingsHash: "settings",
        text: "say this",
        cover: "auto" as const,
        assetDurationSeconds: 1,
        words,
        coverSourceSeconds: 2.5,
        providerAssetId: "provider",
      };
      const outcome = db.applyOperation(
        { opId: randomUUID(), sequenceId: project.sequenceId!, expectedRevision: 0, op },
        "punch in",
      );
      expect(outcome.status).toBe(200);
    } finally {
      db.close();
    }
  }

  function keyOf(text: string): string {
    const word = view(project).projection.find((entry) => entry.text === text);
    if (word === undefined) throw new Error(`no word ${text}`);
    return word.key;
  }

  async function expectInexact(intent: unknown): Promise<void> {
    const before = view(project);

    const result = await post(project, intent);

    expect(result.status).toBe(422);
    expect(result.body).toMatchObject({ code: "inexact-edit" });
    expect(view(project).revision).toBe(before.revision);
  }

  const AFTER_PUNCH = ["one", "two", "three", "four", "five", "say", "this", "seven"];

  it("refuses a move of one word of a generated clip", async () => {
    punch(APART);
    expect(texts(project).slice(0, 8)).toEqual(AFTER_PUNCH);

    await expectInexact({ kind: "move", from: keyOf("say"), to: keyOf("say"), before: null });
    await expectInexact({ kind: "move", from: keyOf("say"), to: keyOf("say"), before: keyOf("two") });
    await expectInexact({ kind: "move", from: keyOf("this"), to: keyOf("this"), before: keyOf("say") });
  });

  it("refuses a move of another word before the second word of a generated clip", async () => {
    punch(APART);

    await expectInexact({ kind: "move", from: keyOf("two"), to: keyOf("two"), before: keyOf("this") });
  });

  it("refuses a gap after the first word of a generated clip", async () => {
    punch(APART);

    await expectInexact({ kind: "gap", after: keyOf("say"), seconds: 1 });
  });

  it("refuses a cut that overlapping times would widen", async () => {
    punch(OVERLAPPING);

    await expectInexact({ kind: "cut", from: keyOf("say"), to: keyOf("say") });
  });

  it("moves a whole generated clip", async () => {
    punch(APART);

    const result = await post(project, {
      kind: "move",
      from: keyOf("say"),
      to: keyOf("this"),
      before: keyOf("two"),
    });

    expect(result.status).toBe(200);
    expect(texts(project).slice(0, 6)).toEqual(["one", "say", "this", "two", "three", "four"]);
  });

  it.each([
    ["all its words", "say", "this", APART, ["one", "two", "three", "four", "five", "seven"]],
    ["one word that stands alone", "say", "say", APART, ["one", "two", "three", "four", "five", "this"]],
    ["all words with overlapping times", "say", "this", OVERLAPPING, ["one", "two", "three", "four", "five", "seven"]],
  ])("cuts a generated clip: %s", async (_name, from, to, words, kept) => {
    punch(words);

    const result = await post(project, { kind: "cut", from: keyOf(from), to: keyOf(to) });

    expect(result.status).toBe(200);
    expect(texts(project).slice(0, kept.length)).toEqual(kept);
  });

  it("inserts a gap after the last word of a generated clip", async () => {
    punch(APART);

    const result = await post(project, { kind: "gap", after: keyOf("this"), seconds: 1 });

    expect(result.status).toBe(200);
  });

  it("refuses a gap that overlapping recorded times would put one word later", async () => {
    project.cleanup();
    project = makeTestProject({
      media: { fileName: "clip.mp4", durationSeconds: 10 },
      words: [
        { id: "w0", text: "say", start: 1, end: 2 },
        { id: "w1", text: "this", start: 1.5, end: 2.1 },
        { id: "w2", text: "now", start: 3, end: 3.4 },
      ],
    });

    await expectInexact({ kind: "gap", after: keyOf("say"), seconds: 1 });
  });
});

describe("POST /api/sequence/edit paragraph at a shared start", () => {
  // A zero-length word starts at the same time as the word after it.
  const WORDS = [
    { id: "w0", text: "one", start: 0, end: 1 },
    { id: "w1", text: "zero", start: 1, end: 1 },
    { id: "w2", text: "two", start: 1, end: 2 },
  ];

  beforeEach(() => {
    project.cleanup();
    project = makeTestProject({ media: { fileName: "clip.mp4", durationSeconds: 10 }, words: WORDS });
  });

  it("sets and removes the break at the start of the named word", async () => {
    const on = await post(project, { kind: "paragraph", at: key(project, 2), on: true });

    expect(on.status).toBe(200);
    expect(view(project).paragraphBreaks).toEqual([1]);

    const off = await post(project, { kind: "paragraph", at: key(project, 2), on: false });

    expect(off.status).toBe(200);
    expect(view(project).paragraphBreaks).toEqual([]);
  });
});
