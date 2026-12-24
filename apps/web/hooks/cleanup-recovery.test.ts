import { describe, expect, it } from "vitest";

import { initialRecovery, recoveryBusy, stepRecovery } from "./cleanup-recovery";
import type { RecoveryState, ReviewKey, Tuple } from "./cleanup-recovery";
import type { CleanupAnswer } from "../lib/api-client";

function key(
  root: string | null,
  token: number,
  tuple: Tuple | null = { sequenceId: "s1", revision: 1, transcriptVersion: 1 },
): ReviewKey {
  return { root, tuple, fetchToken: token };
}

function state(overrides: Partial<RecoveryState> = {}): RecoveryState {
  const k = key("/a", 1);
  return {
    key: k,
    answer: null,
    answeredKey: null,
    openGetKey: null,
    failedKey: null,
    budgetRoot: null,
    session: null,
    slot: null,
    nextId: 1,
    ...overrides,
  };
}

const view: CleanupAnswer = {
  sequenceId: "s1",
  revision: 1,
  transcriptVersion: 1,
  proposals: [],
  audioFixes: [],
};

describe("cleanup-recovery", () => {
  it("1. getMatched ends a waiting session, resets the budget, and gives [clearChoices]", () => {
    const k = key("/a", 1);
    const s = state({
      key: k,
      budgetRoot: "/a",
      session: { id: 1, root: "/a", origin: "auto", keyAtStart: k, step: "queue", reloadId: null, reloadKey: null, adopted: false },
      openGetKey: k,
      nextId: 2,
    });
    const r = stepRecovery(s, { type: "getMatched", key: k, view } as never);
    expect(r.state.session).toBeNull();
    expect(r.state.budgetRoot).toBeNull();
    expect(r.state.answer).toEqual({ key: k, view });
    expect(r.state.answeredKey).toBe(k);
    expect(r.state.openGetKey).toBeNull();
    expect(r.state.failedKey).toBeNull();
    expect(r.commands).toEqual([{ type: "clearChoices" }]);
  });

  it("2. getMatched for a stale key changes nothing", () => {
    const k = key("/a", 1);
    const other = key("/a", 2);
    const s = state({ key: k });
    const r = stepRecovery(s, { type: "getMatched", key: other, view } as never);
    expect(r.state).toBe(s);
    expect(r.commands).toEqual([]);
  });

  it("3. getAbsent ends the session, sets answeredKey = key, and sets no failedKey", () => {
    const k = key("/a", 1);
    const s = state({
      key: k,
      budgetRoot: "/a",
      openGetKey: k,
      session: { id: 1, root: "/a", origin: "auto", keyAtStart: k, step: "reload", reloadId: 2, reloadKey: k, adopted: false },
      nextId: 3,
    });
    const r = stepRecovery(s, { type: "getAbsent", key: k } as never);
    expect(r.state.session).toBeNull();
    expect(r.state.answer).toBeNull();
    expect(r.state.answeredKey).toBe(k);
    expect(r.state.failedKey).toBeNull();
    expect(r.state.openGetKey).toBeNull();
    expect(r.commands).toEqual([{ type: "clearChoices" }]);
  });

  it("4. getMismatched with no session starts an auto session and gives [clearChoices, waitQueue]", () => {
    const k = key("/a", 1);
    const s = state({ key: k, openGetKey: k, nextId: 5 });
    const r = stepRecovery(s, { type: "getMismatched", key: k } as never);
    expect(r.state.answer).toBeNull();
    expect(r.state.answeredKey).toBeNull();
    expect(r.state.openGetKey).toBeNull();
    expect(r.state.budgetRoot).toBe("/a");
    expect(r.state.session).toEqual({
      id: 5,
      root: "/a",
      origin: "auto",
      keyAtStart: k,
      step: "queue",
      reloadId: null,
      reloadKey: null,
      adopted: false,
    });
    expect(r.state.nextId).toBe(6);
    expect(r.commands).toEqual([{ type: "clearChoices" }, { type: "waitQueue", sessionId: 5 }]);
  });

  it("5. getMismatched with the budget spent sets failedKey and starts no session", () => {
    const k = key("/a", 2);
    const s = state({ key: k, budgetRoot: "/a", openGetKey: k, nextId: 3 });
    const r = stepRecovery(s, { type: "getMismatched", key: k } as never);
    expect(r.state.session).toBeNull();
    expect(r.state.failedKey).toBe(k);
    expect(r.state.budgetRoot).toBe("/a");
    expect(r.commands).toEqual([{ type: "clearChoices" }]);
  });

  it("6. getMismatched while a session for the root runs keeps the session", () => {
    const k = key("/a", 2);
    const session = { id: 1, root: "/a", origin: "retry" as const, keyAtStart: key("/a", 1), step: "reload" as const, reloadId: 2, reloadKey: key("/a", 1), adopted: false };
    const s = state({ key: k, budgetRoot: "/a", openGetKey: k, session, nextId: 3 });
    const r = stepRecovery(s, { type: "getMismatched", key: k } as never);
    expect(r.state.session).toEqual(session);
    expect(r.state.failedKey).toBeNull();
    expect(r.commands).toEqual([{ type: "clearChoices" }]);
  });

  it("7. queueIdle (auto) after a key move: Retry with no open GET, no Retry with an open GET", () => {
    const kStart = key("/a", 1);
    const kNow = key("/a", 2);
    const base = {
      key: kNow,
      budgetRoot: "/a",
      session: { id: 1, root: "/a", origin: "auto" as const, keyAtStart: kStart, step: "queue" as const, reloadId: null, reloadKey: null, adopted: false },
      nextId: 2,
    };
    const noGet = stepRecovery(state({ ...base, openGetKey: null, answeredKey: null }), { type: "queueIdle", sessionId: 1 } as never);
    expect(noGet.state.session).toBeNull();
    expect(noGet.state.failedKey).toBe(kNow);

    const withGet = stepRecovery(state({ ...base, openGetKey: kNow, answeredKey: null }), { type: "queueIdle", sessionId: 1 } as never);
    expect(withGet.state.session).toBeNull();
    expect(withGet.state.failedKey).toBeNull();
  });

  it("8. queueIdle (retry) with an open GET for the key ends the session", () => {
    const k = key("/a", 2);
    const s = state({
      key: k,
      budgetRoot: "/a",
      openGetKey: k,
      answeredKey: key("/a", 1),
      session: { id: 9, root: "/a", origin: "retry", keyAtStart: k, step: "queue", reloadId: null, reloadKey: null, adopted: false },
      nextId: 10,
    });
    const r = stepRecovery(s, { type: "queueIdle", sessionId: 9 } as never);
    expect(r.state.session).toBeNull();
    expect(r.state.failedKey).toBeNull();
    expect(r.commands).toEqual([]);
  });

  it("9. queueIdle with a slot for the same root adopts it and gives no startReload", () => {
    const k = key("/a", 1);
    const slotKey = key("/a", 0);
    const s = state({
      key: k,
      budgetRoot: "/a",
      session: { id: 2, root: "/a", origin: "auto", keyAtStart: k, step: "queue", reloadId: null, reloadKey: null, adopted: false },
      slot: { id: 1, root: "/a", key: slotKey },
      nextId: 3,
    });
    const r = stepRecovery(s, { type: "queueIdle", sessionId: 2 } as never);
    expect(r.state.session).toMatchObject({ id: 2, step: "reload", reloadId: 1, reloadKey: slotKey, adopted: true });
    expect(r.state.slot).toEqual({ id: 1, root: "/a", key: slotKey });
    expect(r.commands).toEqual([]);
  });

  it("10. queueIdle with a slot for another root starts a reload and replaces the slot", () => {
    const k = key("/a", 1);
    const s = state({
      key: k,
      budgetRoot: "/a",
      session: { id: 2, root: "/a", origin: "auto", keyAtStart: k, step: "queue", reloadId: null, reloadKey: null, adopted: false },
      slot: { id: 1, root: "/b", key: key("/b", 1) },
      nextId: 3,
    });
    const r = stepRecovery(s, { type: "queueIdle", sessionId: 2 } as never);
    expect(r.state.session).toMatchObject({ id: 2, step: "reload", reloadId: 3, reloadKey: k, adopted: false });
    expect(r.state.slot).toEqual({ id: 3, root: "/a", key: k });
    expect(r.state.nextId).toBe(4);
    expect(r.commands).toEqual([{ type: "startReload", reloadId: 3, root: "/a" }]);
  });

  it("11. reloadSettled after a match only clears the slot and gives no commands", () => {
    const k = key("/a", 1);
    const s = state({ key: k, answer: { key: k, view }, answeredKey: k, slot: { id: 7, root: "/a", key: k }, nextId: 8 });
    const r = stepRecovery(s, { type: "reloadSettled", reloadId: 7, outcome: "loaded" } as never);
    expect(r.state.slot).toBeNull();
    expect(r.state.session).toBeNull();
    expect(r.commands).toEqual([]);
  });

  it("12. An adopted superseded reload of an older key starts one fresh reload and keeps the session. A second superseded result calls handover.", () => {
    const kOld = key("/a", 1);
    const kNow = key("/a", 2);
    const s = state({
      key: kNow,
      budgetRoot: "/a",
      session: { id: 2, root: "/a", origin: "retry", keyAtStart: kNow, step: "reload", reloadId: 1, reloadKey: kOld, adopted: true },
      slot: { id: 1, root: "/a", key: kOld },
      nextId: 3,
    });
    const first = stepRecovery(s, { type: "reloadSettled", reloadId: 1, outcome: "superseded" } as never);
    expect(first.state.session).toMatchObject({ id: 2, step: "reload", reloadId: 3, reloadKey: kNow, adopted: false });
    expect(first.state.slot).toEqual({ id: 3, root: "/a", key: kNow });
    expect(first.commands).toEqual([{ type: "startReload", reloadId: 3, root: "/a" }]);

    const second = stepRecovery(first.state, { type: "reloadSettled", reloadId: 3, outcome: "superseded" } as never);
    expect(second.state.session).toBeNull();
    expect(second.state.failedKey).toBe(kNow);
    expect(second.commands).toEqual([]);
  });

  it("13. loaded gives fetch, or nothing when a GET for the key is open", () => {
    const k = key("/a", 1);
    const base = state({
      key: k,
      budgetRoot: "/a",
      session: { id: 1, root: "/a", origin: "auto", keyAtStart: k, step: "reload", reloadId: 2, reloadKey: k, adopted: false },
      slot: { id: 2, root: "/a", key: k },
      nextId: 3,
    });
    const noOpen = stepRecovery(base, { type: "reloadSettled", reloadId: 2, outcome: "loaded" } as never);
    expect(noOpen.state.session).toBeNull();
    expect(noOpen.state.failedKey).toBeNull();
    expect(noOpen.commands).toEqual([{ type: "fetch" }]);

    const open = stepRecovery(state({ ...base, openGetKey: k }), { type: "reloadSettled", reloadId: 2, outcome: "loaded" } as never);
    expect(open.state.session).toBeNull();
    expect(open.commands).toEqual([]);
  });

  it("14. absent settles the view", () => {
    const k = key("/a", 1);
    const s = state({
      key: k,
      budgetRoot: "/a",
      session: { id: 1, root: "/a", origin: "auto", keyAtStart: k, step: "reload", reloadId: 2, reloadKey: k, adopted: false },
      slot: { id: 2, root: "/a", key: k },
      nextId: 3,
    });
    const r = stepRecovery(s, { type: "reloadSettled", reloadId: 2, outcome: "absent" } as never);
    expect(r.state.session).toBeNull();
    expect(r.state.answer).toBeNull();
    expect(r.state.answeredKey).toBe(k);
    expect(r.state.failedKey).toBeNull();
    expect(r.commands).toEqual([{ type: "clearChoices" }]);
  });

  it("15. Any outcome after a root move ends the session silently", () => {
    const k = key("/b", 1);
    const s = state({
      key: k,
      session: { id: 1, root: "/a", origin: "auto", keyAtStart: key("/a", 1), step: "reload", reloadId: 2, reloadKey: key("/a", 1), adopted: false },
      slot: { id: 2, root: "/a", key: key("/a", 1) },
      nextId: 3,
    });
    const r = stepRecovery(s, { type: "reloadSettled", reloadId: 2, outcome: "failed" } as never);
    expect(r.state.session).toBeNull();
    expect(r.state.slot).toBeNull();
    expect(r.state.failedKey).toBeNull();
    expect(r.commands).toEqual([]);
  });

  it("16. retry resets failedKey and the budget and starts a new session id", () => {
    const k = key("/a", 2);
    const s = state({ key: k, failedKey: k, budgetRoot: "/a", nextId: 7 });
    const r = stepRecovery(s, { type: "retry" } as never);
    expect(r.state.failedKey).toBeNull();
    expect(r.state.budgetRoot).toBeNull();
    expect(r.state.session).toMatchObject({ id: 7, root: "/a", origin: "retry", keyAtStart: k, step: "queue" });
    expect(r.state.nextId).toBe(8);
    expect(r.commands).toEqual([{ type: "waitQueue", sessionId: 7 }]);
  });

  it("17. editRefused gives [clearChoices, fetch]", () => {
    const k = key("/a", 1);
    const s = state({ key: k, answer: { key: k, view }, answeredKey: k });
    const r = stepRecovery(s, { type: "editRefused" } as never);
    expect(r.state.answer).toBeNull();
    expect(r.state.answeredKey).toBeNull();
    expect(r.commands).toEqual([{ type: "clearChoices" }, { type: "fetch" }]);
  });

  it("18. key with a null tuple resets the budget and openGetKey", () => {
    const k1 = key("/a", 1);
    const k2 = key("/a", 2, null);
    const s = state({ key: k1, budgetRoot: "/a", openGetKey: k1, nextId: 2 });
    const r = stepRecovery(s, { type: "key", key: k2 } as never);
    expect(r.state.key).toBe(k2);
    expect(r.state.budgetRoot).toBeNull();
    expect(r.state.openGetKey).toBeNull();
  });

  it("19. recoveryBusy has 4 cases: session root, slot at the key, slot at an older key, and a session on another root", () => {
    const k = key("/a", 1);
    const older = key("/a", 0);
    const otherRoot = key("/b", 1);

    const sessionRoot = state({
      key: k,
      session: { id: 1, root: "/a", origin: "auto", keyAtStart: k, step: "queue", reloadId: null, reloadKey: null, adopted: false },
    });
    expect(recoveryBusy(sessionRoot, k)).toBe(true);

    const slotAtKey = state({ key: k, slot: { id: 1, root: "/a", key: k } });
    expect(recoveryBusy(slotAtKey, k)).toBe(true);

    const slotOlder = state({ key: k, slot: { id: 1, root: "/a", key: older } });
    expect(recoveryBusy(slotOlder, k)).toBe(false);

    const sessionOtherRoot = state({
      key: k,
      session: { id: 1, root: "/b", origin: "auto", keyAtStart: otherRoot, step: "queue", reloadId: null, reloadKey: null, adopted: false },
    });
    expect(recoveryBusy(sessionOtherRoot, k)).toBe(false);
  });

  it("initialRecovery returns a clean state for the key", () => {
    const k = key("/a", 1);
    const s = initialRecovery(k as never);
    expect(s.key).toBe(k);
    expect(s.answer).toBeNull();
    expect(s.answeredKey).toBeNull();
    expect(s.openGetKey).toBeNull();
    expect(s.failedKey).toBeNull();
    expect(s.budgetRoot).toBeNull();
    expect(s.session).toBeNull();
    expect(s.slot).toBeNull();
    expect(typeof s.nextId).toBe("number");
  });
});
