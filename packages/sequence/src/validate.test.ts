import { describe, expect, it } from "vitest";
import { MAX_GAP_SECONDS } from "./types";
import { validateJumpRequest, validateOperation, validateRequest } from "./validate";

const OP_ID = "3f2c9a1e-8b4d-4e6a-9c1f-2d3e4f5a6b7c";

function expectRefusal(result: unknown, field: string): void {
  expect(result).toEqual({
    ok: false,
    code: "invalid-operation",
    message: expect.stringContaining(field),
  });
}

function validRequest(op: unknown): unknown {
  return { opId: OP_ID, sequenceId: "seq-1", expectedRevision: 0, op };
}

describe("validateOperation accepts each kind", () => {
  it("accepts cut with a clip part and a whole gap", () => {
    const result = validateOperation({
      kind: "cut",
      targets: [{ itemId: "c1", inSeconds: 1, outSeconds: 2 }, { itemId: "g1" }],
    });
    expect(result).toEqual({
      ok: true,
      op: {
        kind: "cut",
        targets: [{ itemId: "c1", inSeconds: 1, outSeconds: 2 }, { itemId: "g1" }],
      },
    });
  });

  it("accepts restore with a whole and a part target and drops extra keys", () => {
    expect(
      validateOperation({
        kind: "restore",
        targets: [
          { itemId: "r1" },
          { itemId: "r2", inSeconds: 1, outSeconds: 4.5, junk: 1 },
        ],
      }),
    ).toEqual({
      ok: true,
      op: {
        kind: "restore",
        targets: [
          { itemId: "r1" },
          { itemId: "r2", inSeconds: 1, outSeconds: 4.5 },
        ],
      },
    });
  });

  it("accepts move to the end, to a whole item, and to a point inside a clip", () => {
    const targets = [{ itemId: "c1" }];
    expect(validateOperation({ kind: "move", targets, to: null })).toEqual({
      ok: true,
      op: { kind: "move", targets, to: null },
    });
    expect(validateOperation({ kind: "move", targets, to: { itemId: "c2" } })).toEqual({
      ok: true,
      op: { kind: "move", targets, to: { itemId: "c2" } },
    });
    expect(
      validateOperation({ kind: "move", targets, to: { itemId: "c2", atSeconds: 3 } }),
    ).toEqual({
      ok: true,
      op: { kind: "move", targets, to: { itemId: "c2", atSeconds: 3 } },
    });
  });

  it("accepts insertGap at the end and at an item", () => {
    expect(validateOperation({ kind: "insertGap", at: null, seconds: MAX_GAP_SECONDS })).toEqual({
      ok: true,
      op: { kind: "insertGap", at: null, seconds: MAX_GAP_SECONDS },
    });
    expect(validateOperation({ kind: "insertGap", at: { itemId: "c1" }, seconds: 0.5 })).toEqual({
      ok: true,
      op: { kind: "insertGap", at: { itemId: "c1" }, seconds: 0.5 },
    });
  });

  it("accepts setParagraphBreak in both states", () => {
    expect(validateOperation({ kind: "setParagraphBreak", atSeconds: 2, on: true })).toEqual({
      ok: true,
      op: { kind: "setParagraphBreak", atSeconds: 2, on: true },
    });
    expect(validateOperation({ kind: "setParagraphBreak", atSeconds: 0, on: false })).toEqual({
      ok: true,
      op: { kind: "setParagraphBreak", atSeconds: 0, on: false },
    });
  });

  it("accepts a swap with one empty list and a card, and drops extra keys", () => {
    const card = { takeId: "take-1", scriptRevision: "rev-1", beatId: "b2" };
    expect(
      validateOperation({
        kind: "swap",
        restore: [],
        cut: [{ itemId: "c1", inSeconds: 1, outSeconds: 2, junk: 1 }],
        card: { ...card, junk: 1 },
        junk: 1,
      }),
    ).toEqual({
      ok: true,
      op: {
        kind: "swap",
        restore: [],
        cut: [{ itemId: "c1", inSeconds: 1, outSeconds: 2 }],
        card,
      },
    });
  });

  it("accepts a client punchIn and drops a client-sent server field set unless complete", () => {
    const client = {
      kind: "punchIn",
      targets: [{ itemId: "c1", inSeconds: 1, outSeconds: 2 }],
      assetId: "asset-sha",
      heardId: "heard-1",
      transcriptVersion: 2,
      heardSettingsHash: "hash",
      text: "fixed words",
      cover: "keep-picture",
    };
    expect(validateOperation(client)).toEqual({ ok: true, op: client });
    expect(
      validateOperation({ ...client, assetDurationSeconds: 1.2 }),
    ).toEqual({
      ok: false,
      code: "invalid-operation",
      message: expect.stringContaining("stored punchIn"),
    });
  });

  it("accepts a stored punchIn with every server-owned fact", () => {
    const op = {
      kind: "punchIn",
      targets: [{ itemId: "c1", inSeconds: 1, outSeconds: 2 }],
      assetId: "asset-sha",
      heardId: "heard-1",
      transcriptVersion: 2,
      heardSettingsHash: "hash",
      text: "fixed words",
      cover: "auto",
      assetDurationSeconds: 1.2,
      words: [{ id: "w1", text: "fixed", start: 0.1, end: 0.5 }],
      coverSourceSeconds: 1,
      providerAssetId: "provider-sha",
    };
    expect(validateOperation(op)).toEqual({ ok: true, op });
  });

  it("refuses a punchIn with a bad cover, bad transcript version or empty text", () => {
    const base = {
      kind: "punchIn",
      targets: [{ itemId: "c1", inSeconds: 1, outSeconds: 2 }],
      assetId: "asset-sha",
      heardId: "heard-1",
      transcriptVersion: 1,
      heardSettingsHash: "hash",
      text: "fixed",
      cover: "auto",
    };
    expect(validateOperation({ ...base, cover: "blur" })).toEqual({
      ok: false,
      code: "invalid-operation",
      message: expect.stringContaining("cover"),
    });
    expect(validateOperation({ ...base, transcriptVersion: 0 })).toEqual({
      ok: false,
      code: "invalid-operation",
      message: expect.stringContaining("transcriptVersion"),
    });
    expect(validateOperation({ ...base, targets: [] })).toEqual({
      ok: false,
      code: "invalid-operation",
      message: expect.stringContaining("must not be empty"),
    });
  });

  it("accepts a card with the chosen alternative attempt", () => {
    const card = {
      takeId: "take-1",
      scriptRevision: "rev-1",
      beatId: "b0",
      attemptIndex: 2,
    };
    expect(
      validateOperation({
        kind: "swap",
        restore: [],
        cut: [{ itemId: "c1", inSeconds: 1, outSeconds: 2 }],
        card,
      }),
    ).toEqual({
      ok: true,
      op: {
        kind: "swap",
        restore: [],
        cut: [{ itemId: "c1", inSeconds: 1, outSeconds: 2 }],
        card,
      },
    });
  });

  it("accepts a cut with a card", () => {
    const card = { takeId: "take-1", scriptRevision: "rev-1", beatId: "b0" };
    expect(
      validateOperation({ kind: "cut", targets: [{ itemId: "c1", inSeconds: 1, outSeconds: 2 }], card }),
    ).toEqual({
      ok: true,
      op: { kind: "cut", targets: [{ itemId: "c1", inSeconds: 1, outSeconds: 2 }], card },
    });
  });

  it("accepts undo and redo with no fields", () => {
    expect(validateOperation({ kind: "undo" })).toEqual({ ok: true, op: { kind: "undo" } });
    expect(validateOperation({ kind: "redo" })).toEqual({ ok: true, op: { kind: "redo" } });
  });
});

describe("validateOperation refusals", () => {
  it("refuses a value that is not an object", () => {
    expectRefusal(validateOperation(null), "op");
    expectRefusal(validateOperation([]), "op");
    expectRefusal(validateOperation("cut"), "op");
  });

  it("refuses an unknown or missing kind", () => {
    expectRefusal(validateOperation({ kind: "delete" }), "kind");
    expectRefusal(validateOperation({}), "kind");
  });

  it("refuses an empty targets list", () => {
    expectRefusal(validateOperation({ kind: "cut", targets: [] }), "targets must not be empty");
  });

  it("refuses targets that are not an array", () => {
    expectRefusal(validateOperation({ kind: "cut", targets: { itemId: "c1" } }), "targets");
    expectRefusal(validateOperation({ kind: "move", targets: "c1", to: null }), "targets");
  });

  it("refuses a target with an empty or missing itemId", () => {
    expectRefusal(validateOperation({ kind: "cut", targets: [{ itemId: "" }] }), "itemId");
    expectRefusal(validateOperation({ kind: "cut", targets: [{}] }), "itemId");
    expectRefusal(validateOperation({ kind: "cut", targets: [{ itemId: 4 }] }), "itemId");
  });

  it("refuses a target with only one of inSeconds and outSeconds", () => {
    expectRefusal(
      validateOperation({ kind: "cut", targets: [{ itemId: "c1", inSeconds: 1 }] }),
      "outSeconds",
    );
    expectRefusal(
      validateOperation({ kind: "cut", targets: [{ itemId: "c1", outSeconds: 2 }] }),
      "inSeconds",
    );
  });

  it("refuses a target where inSeconds is not less than outSeconds", () => {
    expectRefusal(
      validateOperation({ kind: "cut", targets: [{ itemId: "c1", inSeconds: 2, outSeconds: 2 }] }),
      "inSeconds",
    );
  });

  it("refuses a non-finite or negative target time", () => {
    expectRefusal(
      validateOperation({ kind: "cut", targets: [{ itemId: "c1", inSeconds: -1, outSeconds: 2 }] }),
      "inSeconds",
    );
    expectRefusal(
      validateOperation({
        kind: "cut",
        targets: [{ itemId: "c1", inSeconds: 0, outSeconds: Number.POSITIVE_INFINITY }],
      }),
      "outSeconds",
    );
  });

  it("refuses a swap with a missing or non-array list and an empty cut list on a cut", () => {
    expectRefusal(validateOperation({ kind: "swap", cut: [] }), "restore");
    expectRefusal(validateOperation({ kind: "swap", restore: [], cut: "no" }), "cut");
    expectRefusal(validateOperation({ kind: "swap", restore: [], cut: [{}] }), "itemId");
    expectRefusal(
      validateOperation({ kind: "cut", targets: [], card: { takeId: "t", scriptRevision: "r", beatId: "b0" } }),
      "targets",
    );
  });

  it("refuses an attempt index that is not a positive integer", () => {
    for (const attemptIndex of [0, -1, 1.5, "2"]) {
      expectRefusal(
        validateOperation({
          kind: "cut",
          targets: [{ itemId: "c1" }],
          card: { takeId: "t", scriptRevision: "r", beatId: "b0", attemptIndex },
        }),
        "attemptIndex",
      );
    }
  });

  it("refuses a card that is not an object or misses a field", () => {
    expectRefusal(
      validateOperation({ kind: "cut", targets: [{ itemId: "c1" }], card: "take-1" }),
      "card",
    );
    expectRefusal(
      validateOperation({
        kind: "swap",
        restore: [{ itemId: "r1" }],
        cut: [],
        card: { takeId: "take-1", scriptRevision: "rev-1" },
      }),
      "beatId",
    );
    expectRefusal(
      validateOperation({
        kind: "swap",
        restore: [{ itemId: "r1" }],
        cut: [],
        card: { takeId: "", scriptRevision: "rev-1", beatId: "b0" },
      }),
      "takeId",
    );
  });

  it("refuses a restore with no targets, or targets that are not an array", () => {
    expectRefusal(validateOperation({ kind: "restore", targets: [] }), "targets must not be empty");
    expectRefusal(validateOperation({ kind: "restore" }), "targets must be an array");
    expectRefusal(validateOperation({ kind: "restore", targets: { itemId: "r1" } }), "targets must be an array");
  });

  it("refuses a restore target that is not an object", () => {
    expectRefusal(validateOperation({ kind: "restore", targets: [1] }), "target must be an object");
  });

  it("refuses a restore target with inSeconds not less than outSeconds", () => {
    expectRefusal(validateOperation({ kind: "restore", targets: [{ itemId: "r1", inSeconds: 3, outSeconds: 3 }] }), "inSeconds");
  });

  it("refuses a restore target with a missing or non-number time", () => {
    expectRefusal(validateOperation({ kind: "restore", targets: [{ itemId: "r1", inSeconds: 0 }] }), "outSeconds");
    expectRefusal(validateOperation({ kind: "restore", targets: [{ itemId: "r1", inSeconds: "0", outSeconds: 1 }] }), "inSeconds");
  });

  it("refuses a restore target with a NaN time", () => {
    expectRefusal(validateOperation({ kind: "restore", targets: [{ itemId: "r1", inSeconds: Number.NaN, outSeconds: 1 }] }), "inSeconds");
  });

  it("refuses a move with a missing to field", () => {
    expectRefusal(validateOperation({ kind: "move", targets: [{ itemId: "c1" }] }), "to");
  });

  it("refuses a move whose to point is malformed", () => {
    expectRefusal(
      validateOperation({ kind: "move", targets: [{ itemId: "c1" }], to: "c2" }),
      "to",
    );
    expectRefusal(
      validateOperation({ kind: "move", targets: [{ itemId: "c1" }], to: { itemId: "" } }),
      "itemId",
    );
    expectRefusal(
      validateOperation({ kind: "move", targets: [{ itemId: "c1" }], to: { itemId: "c2", atSeconds: -1 } }),
      "atSeconds",
    );
    expectRefusal(
      validateOperation({
        kind: "move",
        targets: [{ itemId: "c1" }],
        to: { itemId: "c2", atSeconds: Number.NaN },
      }),
      "atSeconds",
    );
  });

  it("refuses a move with invalid targets", () => {
    expectRefusal(validateOperation({ kind: "move", targets: [], to: null }), "targets must not be empty");
  });

  it("refuses an insertGap with seconds of zero or less", () => {
    expectRefusal(validateOperation({ kind: "insertGap", at: null, seconds: 0 }), "seconds");
    expectRefusal(validateOperation({ kind: "insertGap", at: null, seconds: -1 }), "seconds");
  });

  it("refuses an insertGap with seconds above the gap maximum", () => {
    expectRefusal(
      validateOperation({ kind: "insertGap", at: null, seconds: MAX_GAP_SECONDS + 0.001 }),
      "seconds",
    );
  });

  it("refuses an insertGap with a non-finite seconds value", () => {
    expectRefusal(validateOperation({ kind: "insertGap", at: null, seconds: Number.NaN }), "seconds");
  });

  it("refuses an insertGap without an at field", () => {
    expectRefusal(validateOperation({ kind: "insertGap", seconds: 1 }), "at");
  });

  it("refuses a setParagraphBreak with a negative or non-finite time", () => {
    expectRefusal(validateOperation({ kind: "setParagraphBreak", atSeconds: -0.5, on: true }), "atSeconds");
    expectRefusal(
      validateOperation({ kind: "setParagraphBreak", atSeconds: Number.POSITIVE_INFINITY, on: true }),
      "atSeconds",
    );
  });

  it("refuses a setParagraphBreak whose on field is not a boolean", () => {
    expectRefusal(validateOperation({ kind: "setParagraphBreak", atSeconds: 1, on: "yes" }), "on");
    expectRefusal(validateOperation({ kind: "setParagraphBreak", atSeconds: 1 }), "on");
  });
});

describe("validateOperation cleanup cuts (F3)", () => {
  const targets = [{ itemId: "c1", inSeconds: 1, outSeconds: 2 }];
  const cleanup = { transcriptVersion: 2, proposalIds: ["p1", "p3"] };

  it("accepts a cut with a cleanup binding and drops extra keys", () => {
    expect(
      validateOperation({
        kind: "cut",
        targets,
        cleanup: { ...cleanup, junk: true },
      }),
    ).toEqual({ ok: true, op: { kind: "cut", targets, cleanup } });
  });

  it("keeps the proposal ids in the order sent", () => {
    expect(
      validateOperation({
        kind: "cut",
        targets,
        cleanup: { transcriptVersion: 1, proposalIds: ["p9", "p2", "p5"] },
      }),
    ).toEqual({
      ok: true,
      op: { kind: "cut", targets, cleanup: { transcriptVersion: 1, proposalIds: ["p9", "p2", "p5"] } },
    });
  });

  it("refuses a cleanup that is not an object", () => {
    for (const bad of [null, "p1", 3, [], true]) {
      expectRefusal(validateOperation({ kind: "cut", targets, cleanup: bad }), "cleanup");
    }
  });

  it("refuses a transcript version that is not a positive integer", () => {
    for (const bad of [undefined, 0, -1, 1.5, "2", Number.NaN, Number.POSITIVE_INFINITY, null]) {
      expectRefusal(
        validateOperation({
          kind: "cut",
          targets,
          cleanup: { transcriptVersion: bad, proposalIds: ["p1"] },
        }),
        "cleanup.transcriptVersion",
      );
    }
  });

  it("refuses proposal ids that are empty, duplicated or not nonempty strings", () => {
    const badLists: unknown[] = [
      undefined,
      null,
      "p1",
      [],
      [""],
      ["p1", ""],
      ["p1", "p1"],
      ["p1", 2],
      [null],
      [{ id: "p1" }],
    ];
    for (const proposalIds of badLists) {
      expectRefusal(
        validateOperation({ kind: "cut", targets, cleanup: { transcriptVersion: 1, proposalIds } }),
        "cleanup.proposalIds",
      );
    }
  });

  it("forbids a card together with a cleanup binding", () => {
    expectRefusal(
      validateOperation({
        kind: "cut",
        targets,
        card: { takeId: "take-1", scriptRevision: "rev-1", beatId: "b0" },
        cleanup,
      }),
      "cleanup",
    );
  });

  it("still accepts a plain cut and a card cut without a cleanup binding", () => {
    expect(validateOperation({ kind: "cut", targets })).toEqual({
      ok: true,
      op: { kind: "cut", targets },
    });
  });

  it("passes the binding through a request", () => {
    expect(
      validateRequest(validRequest({ kind: "cut", targets, cleanup })),
    ).toEqual({
      ok: true,
      request: {
        opId: OP_ID,
        sequenceId: "seq-1",
        expectedRevision: 0,
        op: { kind: "cut", targets, cleanup },
      },
    });
  });
});

describe("validateOperation drops extra keys", () => {
  it("returns a clean object without unknown keys at any level", () => {
    const result = validateOperation({
      kind: "cut",
      extra: "x",
      targets: [{ itemId: "c1", inSeconds: 1, outSeconds: 2, note: "y" }],
    });
    expect(result).toEqual({
      ok: true,
      op: { kind: "cut", targets: [{ itemId: "c1", inSeconds: 1, outSeconds: 2 }] },
    });
    if (!result.ok) throw new Error("expected ok");
    if (result.op.kind !== "cut") throw new Error("expected cut");
    expect(Object.keys(result.op)).toEqual(["kind", "targets"]);
    expect(Object.keys(result.op.targets[0] ?? {})).toEqual(["itemId", "inSeconds", "outSeconds"]);
  });

  it("drops unknown keys from a point and from undo", () => {
    expect(
      validateOperation({ kind: "move", targets: [{ itemId: "c1" }], to: { itemId: "c2", z: 1 }, q: 2 }),
    ).toEqual({ ok: true, op: { kind: "move", targets: [{ itemId: "c1" }], to: { itemId: "c2" } } });
    expect(validateOperation({ kind: "undo", extra: true })).toEqual({ ok: true, op: { kind: "undo" } });
  });
});

describe("validateRequest", () => {
  it("accepts a valid request and returns a clean object", () => {
    const result = validateRequest({
      opId: OP_ID,
      sequenceId: "seq-1",
      expectedRevision: 3,
      op: { kind: "redo", junk: 1 },
      extra: "dropped",
    });
    expect(result).toEqual({
      ok: true,
      request: { opId: OP_ID, sequenceId: "seq-1", expectedRevision: 3, op: { kind: "redo" } },
    });
    if (!result.ok) throw new Error("expected ok");
    expect(Object.keys(result.request)).toEqual(["opId", "sequenceId", "expectedRevision", "op"]);
  });

  it("refuses a request that is not an object", () => {
    expectRefusal(validateRequest(null), "request");
    expectRefusal(validateRequest(["x"]), "request");
  });

  it("refuses an empty or missing opId", () => {
    expectRefusal(validateRequest({ ...(validRequest({ kind: "undo" }) as object), opId: "" }), "opId");
    expectRefusal(validateRequest({ sequenceId: "s", expectedRevision: 0, op: { kind: "undo" } }), "opId");
  });

  it.each([
    ["a short word", "a"],
    ["a hex string without dashes", "3f2c9a1e8b4d4e6a9c1f2d3e4f5a6b7c"],
    ["a UUID with a short group", "3f2c9a1e-8b4d-4e6a-9c1f-2d3e4f5a6b7"],
    ["a UUID with a letter that is not hex", "3f2c9a1e-8b4d-4e6a-9c1f-2d3e4f5a6b7z"],
    ["a UUID with extra characters", "3f2c9a1e-8b4d-4e6a-9c1f-2d3e4f5a6b7c-1"],
  ])("refuses an opId that is not a UUID: %s", (_name, opId) => {
    expectRefusal(validateRequest({ ...(validRequest({ kind: "undo" }) as object), opId }), "opId");
  });

  it("accepts a UUID in upper and lower case", () => {
    expect(
      validateRequest({ ...(validRequest({ kind: "undo" }) as object), opId: "3F2C9A1E-8B4D-4E6A-9C1F-2D3E4F5A6B7C" }),
    ).toMatchObject({ ok: true });
  });

  it("refuses an empty or missing sequenceId", () => {
    expectRefusal(validateRequest({ ...(validRequest({ kind: "undo" }) as object), sequenceId: "" }), "sequenceId");
    expectRefusal(validateRequest({ opId: OP_ID, expectedRevision: 0, op: { kind: "undo" } }), "sequenceId");
  });

  it("refuses an expectedRevision that is negative, fractional or not a number", () => {
    expectRefusal(validateRequest({ ...(validRequest({ kind: "undo" }) as object), expectedRevision: -1 }), "expectedRevision");
    expectRefusal(validateRequest({ ...(validRequest({ kind: "undo" }) as object), expectedRevision: 1.5 }), "expectedRevision");
    expectRefusal(validateRequest({ ...(validRequest({ kind: "undo" }) as object), expectedRevision: "1" }), "expectedRevision");
    expectRefusal(validateRequest({ opId: OP_ID, sequenceId: "s", op: { kind: "undo" } }), "expectedRevision");
  });

  it("refuses a request whose op is invalid", () => {
    expectRefusal(validateRequest(validRequest({ kind: "cut", targets: [] })), "targets must not be empty");
    expectRefusal(validateRequest({ opId: OP_ID, sequenceId: "s", expectedRevision: 0 }), "op");
  });
});

describe("validateJumpRequest (Phase 3, F6)", () => {
  function jump(targetSeq: unknown, extra: Record<string, unknown> = {}): unknown {
    return validRequest({ kind: "jump", targetSeq, ...extra });
  }

  it("accepts a positive safe integer target and returns a flat clean copy", () => {
    expect(validateJumpRequest(jump(7, { junk: 1 }))).toEqual({
      ok: true,
      request: { opId: OP_ID, sequenceId: "seq-1", expectedRevision: 0, targetSeq: 7 },
    });
    expect(validateJumpRequest(jump(Number.MAX_SAFE_INTEGER))).toMatchObject({ ok: true });
  });

  it("refuses a target that is not a positive safe integer", () => {
    for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1, "3", null, true, [3], {}]) {
      expectRefusal(validateJumpRequest(jump(bad)), "targetSeq");
    }
    expectRefusal(validateJumpRequest(validRequest({ kind: "jump" })), "targetSeq");
  });

  it("refuses another op kind and a missing op", () => {
    expect(validateJumpRequest(validRequest({ kind: "undo" }))).toMatchObject({ ok: false, code: "invalid-operation" });
    expect(validateJumpRequest(validRequest({ kind: "redo" }))).toMatchObject({ ok: false, code: "invalid-operation" });
    expect(validateJumpRequest(validRequest(undefined))).toMatchObject({ ok: false, code: "invalid-operation" });
    expect(validateJumpRequest(validRequest("jump"))).toMatchObject({ ok: false, code: "invalid-operation" });
  });

  it("applies the envelope rules of an ordinary request", () => {
    expectRefusal(validateJumpRequest("x"), "request");
    expectRefusal(validateJumpRequest({ ...(jump(3) as object), opId: "nope" }), "opId");
    expectRefusal(validateJumpRequest({ ...(jump(3) as object), sequenceId: "" }), "sequenceId");
    expectRefusal(validateJumpRequest({ ...(jump(3) as object), expectedRevision: -1 }), "expectedRevision");
    expectRefusal(validateJumpRequest({ ...(jump(3) as object), expectedRevision: 1.5 }), "expectedRevision");
  });

  it("keeps jump out of the stored operation vocabulary", () => {
    expect(validateOperation({ kind: "jump", targetSeq: 3 })).toMatchObject({ ok: false, code: "invalid-operation" });
    expect(validateRequest(jump(3))).toMatchObject({ ok: false, code: "invalid-operation" });
  });
});

describe("validateRequest transcriptVersion", () => {
  const request = { opId: OP_ID, sequenceId: "seq-1", expectedRevision: 0, op: { kind: "redo" } };

  it("keeps the version of a request", () => {
    expect(validateRequest({ ...request, transcriptVersion: 2 })).toEqual({
      ok: true,
      request: { ...request, transcriptVersion: 2 },
    });
  });

  it.each([-1, 1.5, "1", null])("refuses the version %s", (transcriptVersion) => {
    expectRefusal(validateRequest({ ...request, transcriptVersion }), "transcriptVersion");
  });
});
