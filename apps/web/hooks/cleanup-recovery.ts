import type { CleanupAnswer } from "../lib/api-client";

export type Tuple = { sequenceId: string; revision: number; transcriptVersion: number };
export type ReviewKey = { root: string | null; tuple: Tuple | null; fetchToken: number };
export type ReloadOutcome = "loaded" | "absent" | "failed" | "superseded";

export type RecoverySession = {
  id: number;
  root: string;
  origin: "auto" | "retry";
  keyAtStart: ReviewKey;
  step: "queue" | "reload";
  reloadId: number | null;
  reloadKey: ReviewKey | null;
  adopted: boolean;
};

export type ReloadSlot = { id: number; root: string; key: ReviewKey };

export type RecoveryState = {
  key: ReviewKey;
  answer: { key: ReviewKey; view: CleanupAnswer } | null;
  answeredKey: ReviewKey | null;
  openGetKey: ReviewKey | null;
  failedKey: ReviewKey | null;
  budgetRoot: string | null;
  session: RecoverySession | null;
  slot: ReloadSlot | null;
  nextId: number;
};

export type RecoveryEvent =
  | { type: "key"; key: ReviewKey }
  | { type: "getOpened"; key: ReviewKey }
  | { type: "getMatched"; key: ReviewKey; view: CleanupAnswer }
  | { type: "getMismatched"; key: ReviewKey }
  | { type: "getAbsent"; key: ReviewKey }
  | { type: "getFailed"; key: ReviewKey }
  | { type: "queueIdle"; sessionId: number }
  | { type: "reloadSettled"; reloadId: number; outcome: ReloadOutcome }
  | { type: "retry" }
  | { type: "editRefused" };

export type RecoveryCommand =
  | { type: "waitQueue"; sessionId: number }
  | { type: "startReload"; reloadId: number; root: string }
  | { type: "fetch" }
  | { type: "clearChoices" };

export type RecoveryStep = { state: RecoveryState; commands: RecoveryCommand[] };

const CLEAR: RecoveryCommand = { type: "clearChoices" };

export function initialRecovery(key: ReviewKey): RecoveryState {
  return {
    key,
    answer: null,
    answeredKey: null,
    openGetKey: null,
    failedKey: null,
    budgetRoot: null,
    session: null,
    slot: null,
    nextId: 1,
  };
}

/** True while a recovery for the view on screen waits or reads. */
export function recoveryBusy(state: RecoveryState, key: ReviewKey): boolean {
  const session = key.root !== null && state.session !== null && state.session.root === key.root;
  const reading = state.slot !== null && state.slot.key === key;
  return session || reading;
}

function handover(state: RecoveryState): RecoveryState {
  if (state.answeredKey === state.key || state.openGetKey === state.key) return state;
  return { ...state, failedKey: state.key };
}

/** True when the view on screen has no answer, no open GET and no failed GET. */
function unsettled(state: RecoveryState): boolean {
  const { key } = state;
  return state.answeredKey !== key && state.openGetKey !== key && state.failedKey !== key;
}

function startSession(state: RecoveryState, origin: RecoverySession["origin"]): RecoveryStep {
  const root = state.key.root;
  if (root === null) return { state, commands: [] };
  const id = state.nextId;
  const session: RecoverySession = {
    id,
    root,
    origin,
    keyAtStart: state.key,
    step: "queue",
    reloadId: null,
    reloadKey: null,
    adopted: false,
  };
  return {
    state: { ...state, session, nextId: id + 1 },
    commands: [{ type: "waitQueue", sessionId: id }],
  };
}

function startReload(state: RecoveryState, session: RecoverySession): RecoveryStep {
  const id = state.nextId;
  return {
    state: {
      ...state,
      nextId: id + 1,
      slot: { id, root: session.root, key: state.key },
      session: { ...session, step: "reload", reloadId: id, reloadKey: state.key, adopted: false },
    },
    commands: [{ type: "startReload", reloadId: id, root: session.root }],
  };
}

export function stepRecovery(state: RecoveryState, event: RecoveryEvent): RecoveryStep {
  const none = (next: RecoveryState = state): RecoveryStep => ({ state: next, commands: [] });
  switch (event.type) {
    case "key": {
      if (event.key === state.key) return none();
      if (event.key.tuple === null) {
        return none({ ...state, key: event.key, budgetRoot: null, openGetKey: null });
      }
      return none({ ...state, key: event.key });
    }
    case "getOpened":
      if (event.key !== state.key) return none();
      return none({ ...state, openGetKey: event.key });
    case "getMatched":
      if (event.key !== state.key) return none();
      return {
        state: {
          ...state,
          openGetKey: null,
          answer: { key: event.key, view: event.view },
          answeredKey: event.key,
          failedKey: null,
          budgetRoot: null,
          session: null,
        },
        commands: [CLEAR],
      };
    case "getAbsent":
      if (event.key !== state.key) return none();
      return {
        state: {
          ...state,
          openGetKey: null,
          answer: null,
          answeredKey: event.key,
          failedKey: null,
          session: null,
        },
        commands: [CLEAR],
      };
    case "getFailed":
      if (event.key !== state.key) return none();
      return none({ ...state, openGetKey: null, failedKey: event.key });
    case "getMismatched": {
      if (event.key !== state.key) return none();
      const root = event.key.root;
      const next: RecoveryState = { ...state, openGetKey: null, answer: null, answeredKey: null };
      if (root === null || (next.session !== null && next.session.root === root)) {
        return { state: next, commands: [CLEAR] };
      }
      if (next.budgetRoot === root) {
        return { state: { ...next, failedKey: event.key }, commands: [CLEAR] };
      }
      const started = startSession({ ...next, budgetRoot: root }, "auto");
      return { state: started.state, commands: [CLEAR, ...started.commands] };
    }
    case "queueIdle": {
      const session = state.session;
      if (session === null || session.id !== event.sessionId || session.step !== "queue") {
        return none();
      }
      if (state.key.root !== session.root) return none({ ...state, session: null });
      if (session.origin === "retry") {
        if (state.answeredKey === state.key || state.openGetKey === state.key) {
          return none({ ...state, session: null });
        }
      } else if (state.key !== session.keyAtStart) {
        return none(handover({ ...state, session: null }));
      }
      const slot = state.slot;
      if (slot !== null && slot.root === session.root) {
        return none({
          ...state,
          session: { ...session, step: "reload", reloadId: slot.id, reloadKey: slot.key, adopted: true },
        });
      }
      return startReload(state, session);
    }
    case "reloadSettled": {
      const next =
        state.slot !== null && state.slot.id === event.reloadId ? { ...state, slot: null } : state;
      const session = next.session;
      if (session === null || session.step !== "reload" || session.reloadId !== event.reloadId) {
        return none(next);
      }
      if (next.key.root !== session.root) return none({ ...next, session: null });
      if (event.outcome === "superseded") {
        // An adopted reload of an older view was never this view's recovery.
        // Retry always reads afresh; the automatic recovery does so only when
        // the view would otherwise show Retry before its own reload.
        const stale = session.adopted && session.reloadKey !== next.key;
        if (stale && (session.origin === "retry" || unsettled(next))) {
          return startReload(next, session);
        }
        return none(handover({ ...next, session: null }));
      }
      if (event.outcome === "failed") return none(handover({ ...next, session: null }));
      if (event.outcome === "absent") {
        return {
          state: { ...next, session: null, answer: null, answeredKey: next.key, failedKey: null },
          commands: [CLEAR],
        };
      }
      const ended: RecoveryState = { ...next, session: null, failedKey: null };
      return { state: ended, commands: ended.openGetKey === ended.key ? [] : [{ type: "fetch" }] };
    }
    case "retry":
      return startSession({ ...state, failedKey: null, budgetRoot: null, session: null }, "retry");
    case "editRefused":
      return {
        state: { ...state, answer: null, answeredKey: null },
        commands: [CLEAR, { type: "fetch" }],
      };
  }
}
