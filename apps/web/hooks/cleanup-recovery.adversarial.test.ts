import { describe, expect, it } from "vitest";

import { initialRecovery, recoveryBusy, stepRecovery } from "./cleanup-recovery";
import type {
  RecoveryCommand,
  RecoveryEvent,
  RecoveryState,
  ReloadOutcome,
  ReviewKey,
  Tuple,
} from "./cleanup-recovery";
import type { CleanupAnswer } from "../lib/api-client";

/*
 * Adversarial property test of the pure cleanup recovery machine (Phase 2, r9).
 *
 * A small simulator runs the events in the order that use-cleanup-review.ts
 * runs them: a key change dispatches `key` and then `getOpened`; one GET
 * settles at most once and only while its key is current; `waitQueue` and
 * `startReload` commands become pending `queueIdle` and `reloadSettled`
 * events; a `fetch` command makes a new key at the next render. After each
 * event the test checks the invariants of the approved design (I1-I8, Q1).
 */

type GetResult = "matched" | "mismatched" | "absent" | "failed";

type Action =
  | { kind: "key"; root: string | null; revision: number | null }
  | { kind: "flush" }
  | { kind: "get"; result: GetResult }
  | { kind: "queueIdle"; id: number }
  | { kind: "reload"; id: number; outcome: ReloadOutcome }
  | { kind: "retry" }
  | { kind: "editRefused" };

type InFlight = { root: string; key: ReviewKey };

type Stepper = typeof stepRecovery;

type Sim = {
  step: Stepper;
  m: RecoveryState;
  token: number;
  openGet: ReviewKey | null;
  fetchQueued: boolean;
  waits: Set<number>;
  reloads: Map<number, InFlight>;
  matched: ReviewKey | null;
  q1: number;
  olderKeyReloadWhileIdle: number;
  violations: string[];
};

const ROOTS = ["/a", "/b"] as const;
const OUTCOMES: readonly ReloadOutcome[] = ["loaded", "superseded", "failed", "absent"];
const RESULTS: readonly GetResult[] = ["matched", "mismatched", "absent", "failed"];

const tuples = new Map<string, Tuple>();
function tupleFor(root: string, revision: number): Tuple {
  const id = `${root}#${revision}`;
  const known = tuples.get(id);
  if (known !== undefined) return known;
  const made: Tuple = { sequenceId: `s${root}`, revision, transcriptVersion: 1 };
  tuples.set(id, made);
  return made;
}

const view: CleanupAnswer = {
  sequenceId: "s",
  revision: 1,
  transcriptVersion: 1,
  proposals: [],
  audioFixes: [],
};

function newSim(step: Stepper = stepRecovery): Sim {
  const first: ReviewKey = { root: null, tuple: null, fetchToken: 0 };
  return {
    step,
    m: initialRecovery(first),
    token: 0,
    openGet: null,
    fetchQueued: false,
    waits: new Set(),
    reloads: new Map(),
    matched: null,
    q1: 0,
    olderKeyReloadWhileIdle: 0,
    violations: [],
  };
}

const CLEAR_ALLOWED = new Set<RecoveryEvent["type"]>([
  "key",
  "getMismatched",
  "getAbsent",
  "editRefused",
]);

function dispatch(sim: Sim, event: RecoveryEvent): RecoveryCommand[] {
  const before = sim.m;
  const { state, commands } = sim.step(before, event);
  sim.m = state;
  const fail = (text: string): void => {
    sim.violations.push(`${text} (event ${event.type})`);
  };
  for (const command of commands) {
    if (command.type === "waitQueue") {
      sim.waits.add(command.sessionId);
    } else if (command.type === "startReload") {
      for (const [id, running] of sim.reloads) {
        if (running.root !== command.root) continue;
        if (before.slot !== null && before.slot.id === id) {
          fail(`double reload: reload ${command.reloadId} starts while slot reload ${id} for ${command.root} runs`);
        } else {
          sim.q1 += 1;
        }
      }
      sim.reloads.set(command.reloadId, { root: command.root, key: before.key });
    } else if (command.type === "fetch") {
      if (sim.matched !== null && sim.matched === before.key && event.type !== "editRefused") {
        fail("fetch after a match for the current key (I7)");
      }
      sim.fetchQueued = true;
    } else if (sim.matched !== null && sim.matched === before.key && !CLEAR_ALLOWED.has(event.type)) {
      fail("clearChoices after a match for the current key (I7)");
    }
  }
  if ((event.type === "getMatched" || event.type === "getAbsent") && event.key === before.key) {
    if (state.session !== null) fail("I1: a session survives a match or an absent answer");
    if (event.type === "getMatched" && commands.some((command) => command.type === "fetch")) {
      fail("a match fetches (I7)");
    }
  }
  if (event.type === "getMatched" && event.key === before.key) sim.matched = event.key;
  else if (event.type === "getMismatched" || event.type === "getAbsent" || event.type === "editRefused") {
    sim.matched = null;
  }
  if (event.type === "retry" && before.key.root !== null) {
    if (!commands.some((command) => command.type === "waitQueue")) fail("I8: Retry gives no waitQueue");
  }
  return commands;
}

function newKey(sim: Sim, root: string | null, tuple: Tuple | null): void {
  sim.token += 1;
  sim.fetchQueued = false;
  sim.openGet = null;
  const key: ReviewKey = { root, tuple: root === null ? null : tuple, fetchToken: sim.token };
  dispatch(sim, { type: "key", key });
  if (key.root !== null && key.tuple !== null) {
    dispatch(sim, { type: "getOpened", key });
    sim.openGet = key;
  }
}

function apply(sim: Sim, action: Action): void {
  switch (action.kind) {
    case "key":
      newKey(sim, action.root, action.root === null || action.revision === null ? null : tupleFor(action.root, action.revision));
      return;
    case "flush":
      if (sim.fetchQueued) newKey(sim, sim.m.key.root, sim.m.key.tuple);
      return;
    case "get": {
      const key = sim.openGet;
      if (key === null) return;
      sim.openGet = null;
      if (action.result === "matched") dispatch(sim, { type: "getMatched", key, view });
      else if (action.result === "mismatched") dispatch(sim, { type: "getMismatched", key });
      else if (action.result === "absent") dispatch(sim, { type: "getAbsent", key });
      else dispatch(sim, { type: "getFailed", key });
      return;
    }
    case "queueIdle":
      sim.waits.delete(action.id);
      dispatch(sim, { type: "queueIdle", sessionId: action.id });
      return;
    case "reload":
      sim.reloads.delete(action.id);
      dispatch(sim, { type: "reloadSettled", reloadId: action.id, outcome: action.outcome });
      return;
    case "retry":
      dispatch(sim, { type: "retry" });
      return;
    case "editRefused":
      dispatch(sim, { type: "editRefused" });
      return;
  }
}

/** Checks that hold between any two events. */
function checkState(sim: Sim): void {
  const m = sim.m;
  const key = m.key;
  const busy = recoveryBusy(m, key);
  if (m.session !== null) {
    if (m.session.step === "queue" && !sim.waits.has(m.session.id)) {
      sim.violations.push(`liveness: session ${m.session.id} waits for a queueIdle that never comes`);
    }
    if (m.session.step === "reload" && (m.session.reloadId === null || !sim.reloads.has(m.session.reloadId))) {
      sim.violations.push(`liveness: session ${m.session.id} waits for reload ${String(m.session.reloadId)} that is not in flight`);
    }
  }
  if (m.slot !== null && !sim.reloads.has(m.slot.id)) {
    sim.violations.push(`slot ${m.slot.id} names a reload that is not in flight`);
  }
  if (key.root === null || key.tuple === null) return;
  const answered = m.answer !== null && m.answer.key === key;
  if (
    !answered &&
    !busy &&
    m.failedKey !== key &&
    m.openGetKey !== key &&
    m.answeredKey !== key &&
    m.session === null &&
    !sim.fetchQueued
  ) {
    sim.violations.push("I5: the review is empty, idle and without Retry");
  }
  if (answered && !busy) {
    for (const running of sim.reloads.values()) {
      if (running.root !== key.root) continue;
      if (running.key === key) {
        sim.violations.push("I4: Remove is enabled while a reload started at the current key runs");
      } else {
        sim.olderKeyReloadWhileIdle += 1;
      }
    }
  }
}

/** mulberry32: a small seeded generator, so every failure replays. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pick<T>(random: () => number, items: readonly T[]): T {
  const item = items[Math.floor(random() * items.length)];
  if (item === undefined) throw new Error("empty pick");
  return item;
}

function nextAction(sim: Sim, random: () => number): Action {
  const options: Array<[number, () => Action]> = [
    [2, () => {
      const r = random();
      const root = r < 0.1 ? null : pick(random, ROOTS);
      const revision = random() < 0.1 ? null : 1 + Math.floor(random() * 3);
      return { kind: "key", root, revision };
    }],
    [1, () => ({ kind: "retry" })],
    [1, () => ({ kind: "editRefused" })],
    [0.5, () => ({ kind: "queueIdle", id: 1 + Math.floor(random() * (sim.m.nextId + 1)) })],
    [0.5, () => ({ kind: "reload", id: 1 + Math.floor(random() * (sim.m.nextId + 1)), outcome: pick(random, OUTCOMES) })],
  ];
  if (sim.fetchQueued) options.push([3, () => ({ kind: "flush" })]);
  if (sim.openGet !== null) options.push([4, () => ({ kind: "get", result: pick(random, RESULTS) })]);
  if (sim.waits.size > 0) options.push([3, () => ({ kind: "queueIdle", id: pick(random, [...sim.waits]) })]);
  if (sim.reloads.size > 0) {
    options.push([3, () => ({ kind: "reload", id: pick(random, [...sim.reloads.keys()]), outcome: pick(random, OUTCOMES) })]);
  }
  const total = options.reduce((sum, [weight]) => sum + weight, 0);
  let roll = random() * total;
  for (const [weight, make] of options) {
    roll -= weight;
    if (roll < 0) return make();
  }
  const last = options[options.length - 1];
  if (last === undefined) throw new Error("no options");
  return last[1]();
}

function run(actions: readonly Action[], step: Stepper = stepRecovery): Sim {
  const sim = newSim(step);
  for (const action of actions) {
    apply(sim, action);
    checkState(sim);
    if (sim.violations.length > 0) break;
  }
  return sim;
}

function generate(seed: number, step: Stepper = stepRecovery): Action[] {
  const random = rng(seed);
  const sim = newSim(step);
  const length = 5 + Math.floor(random() * 21);
  const actions: Action[] = [{ kind: "key", root: "/a", revision: 1 }];
  apply(sim, actions[0] as Action);
  for (let index = 0; index < length; index += 1) {
    const action = nextAction(sim, random);
    actions.push(action);
    apply(sim, action);
  }
  return actions;
}

/** Removes single actions while the same first violation stays. */
function shrink(actions: Action[], step: Stepper = stepRecovery): Action[] {
  const target = run(actions, step).violations[0];
  let current = actions;
  let changed = true;
  while (changed) {
    changed = false;
    for (let index = 0; index < current.length; index += 1) {
      const trial = current.filter((_, at) => at !== index);
      if (run(trial, step).violations[0] === target) {
        current = trial;
        changed = true;
        break;
      }
    }
  }
  return current;
}

const SEQUENCES = Number(process.env.RECOVERY_SEQUENCES ?? "2000");
const SEED = Number(process.env.RECOVERY_SEED ?? "20261221");

describe("cleanup-recovery adversarial (seeded random sequences)", () => {
  it(`keeps I1, I4, I5, I7, I8, the one-reload rule and liveness over ${SEQUENCES} sequences`, () => {
    let firstFailure: { seed: number; violation: string; trace: Action[] } | null = null;
    let steps = 0;
    let q1 = 0;
    let olderKey = 0;
    const seen = new Set<string>();
    for (let index = 0; index < SEQUENCES; index += 1) {
      const seed = SEED + index;
      const actions = generate(seed);
      const sim = run(actions);
      steps += actions.length;
      q1 += sim.q1;
      olderKey += sim.olderKeyReloadWhileIdle;
      for (const action of actions) seen.add(action.kind === "get" ? `get:${action.result}` : action.kind === "reload" ? `reload:${action.outcome}` : action.kind);
      const violation = sim.violations[0];
      if (violation !== undefined && firstFailure === null) {
        firstFailure = { seed, violation, trace: shrink(actions) };
      }
    }
    expect(firstFailure).toBeNull();
    // The generator reaches every event kind, so the property is not vacuous.
    expect([...seen].sort()).toEqual(
      [
        "editRefused",
        "flush",
        "get:absent",
        "get:failed",
        "get:matched",
        "get:mismatched",
        "key",
        "queueIdle",
        "reload:absent",
        "reload:failed",
        "reload:loaded",
        "reload:superseded",
        "retry",
      ].sort(),
    );
    expect(steps).toBeGreaterThan(SEQUENCES * 5);
    // The accepted Q1 and I4 cases are counted, not failed. RECOVERY_REPORT=1 prints them.
    if (process.env.RECOVERY_REPORT === "1") {
      process.stdout.write(`RECOVERY_REPORT sequences=${SEQUENCES} steps=${steps} q1=${q1} olderKeyReloadWhileIdle=${olderKey}\n`);
    }
  });

  // Each mutant breaks one rule of the approved table. The property must catch it.
  const mutants: Array<[string, string, Stepper]> = [
    [
      "a match keeps the session",
      "I1",
      (state, event) => {
        const out = stepRecovery(state, event);
        return event.type === "getMatched" && event.key === state.key
          ? { state: { ...out.state, session: state.session }, commands: out.commands }
          : out;
      },
    ],
    [
      "a superseded reload ends the session without handover",
      "I5",
      (state, event) => {
        const out = stepRecovery(state, event);
        return event.type === "reloadSettled" && event.outcome === "superseded"
          ? { state: { ...out.state, failedKey: state.failedKey }, commands: out.commands }
          : out;
      },
    ],
    [
      "queueIdle never adopts the slot",
      "double reload",
      (state, event) => stepRecovery(event.type === "queueIdle" ? { ...state, slot: null } : state, event),
    ],
    [
      "a match also fetches",
      "I7",
      (state, event) => {
        const out = stepRecovery(state, event);
        return event.type === "getMatched" && event.key === state.key
          ? { state: out.state, commands: [...out.commands, { type: "fetch" }] }
          : out;
      },
    ],
    [
      "a loaded reload fetches after its session ended (the r8 F1 bug)",
      "I7",
      (state, event) => {
        const out = stepRecovery(state, event);
        return event.type === "reloadSettled" && event.outcome === "loaded" && out.commands.length === 0
          ? { state: out.state, commands: [{ type: "fetch" }] }
          : out;
      },
    ],
    [
      "Retry only clears the failure",
      "I8",
      (state, event) =>
        event.type === "retry" ? { state: { ...state, failedKey: null }, commands: [] } : stepRecovery(state, event),
    ],
  ];

  it.each(mutants)("the property catches the mutant: %s (%s)", (_name, rule, mutant) => {
    let caught: string | null = null;
    for (let index = 0; index < SEQUENCES && caught === null; index += 1) {
      const sim = run(generate(SEED + index, mutant), mutant);
      caught = sim.violations.find((violation) => violation.includes(rule)) ?? null;
    }
    expect(caught).not.toBeNull();
  });
});
