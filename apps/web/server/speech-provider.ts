import path from "node:path";
import {
  AiError,
  DEFAULT_SPEECH_MODEL,
  createFakeSpeechProvider,
  createMiniMaxSpeechProvider,
  type SpeechProvider,
} from "@verbal/ai";
import { createSpeechStore, type SpeechStore } from "./speech-store";

export type SpeechEnv = Record<string, string | undefined>;

export type SpeechRuntime = {
  root: string;
  model: string;
  provider: SpeechProvider;
  store: SpeechStore;
  /** True when a live minimax call can be sent. The fake provider is always ready. */
  configured: boolean;
};

let providerOverride: SpeechProvider | null = null;

/** Test seam: replace the provider selection. Production never calls this. */
export function setSpeechProviderForTests(provider: SpeechProvider | null): void {
  providerOverride = provider;
}

function unconfiguredProvider(): SpeechProvider {
  const fail = (): never => {
    throw new AiError("not-configured", "an API key is required");
  };
  return {
    id: "minimax",
    estimateCost: fail,
    synthesize: async () => fail(),
  };
}

/**
 * Chooses the speech provider from server environment only.
 *
 * A browser body can never name the provider. Production defaults to minimax
 * with live speech disabled, so a missing live flag blocks every paid call.
 */
export function selectSpeechProvider(env: SpeechEnv = process.env): SpeechProvider {
  if (env["SPEECH_PROVIDER"] === "fake") {
    const raw = Number(env["SPEECH_FAKE_DURATION_SECONDS"] ?? "0.5");
    const durationSeconds = Number.isFinite(raw) && raw > 0 ? raw : 0.5;
    return createFakeSpeechProvider({ durationSeconds });
  }

  const apiKey = env["MINIMAX_API_KEY"] ?? "";
  if (apiKey.trim() === "") {
    return unconfiguredProvider();
  }

  const baseUrl = env["MINIMAX_BASE_URL"];
  return createMiniMaxSpeechProvider({
    apiKey,
    model: env["SPEECH_MODEL"] ?? DEFAULT_SPEECH_MODEL,
    ...(baseUrl === undefined || baseUrl.trim() === "" ? {} : { baseUrl }),
  });
}

/** Builds the store and provider one speech request uses. */
export function createSpeechRuntime(root: string, env: SpeechEnv = process.env): SpeechRuntime {
  const provider = providerOverride ?? selectSpeechProvider(env);
  const model = env["SPEECH_MODEL"] ?? DEFAULT_SPEECH_MODEL;
  const configured =
    provider.id === "fake" ||
    providerOverride !== null ||
    (env["SPEECH_PROVIDER"] !== "fake" && (env["MINIMAX_API_KEY"] ?? "").trim() !== "");
  const store = createSpeechStore({ root, provider, model, env, configured });
  return { root, model, provider, store, configured };
}

const recoveredProjects = new Set<string>();

/**
 * Recovers interrupted speech claims once per project in this server process.
 *
 * A later request never recovers again, so a genuinely active long send is
 * never turned into a failure. Claims owned by a live in-process job are
 * excluded. A past-process claim fails as `unknown` when sent and `none` when
 * unsent. No claim resumes.
 */
export function recoverSpeechProjectOnce(
  runtime: SpeechRuntime,
  activeJobIds: readonly string[] = [],
): number {
  const key = path.resolve(runtime.root);
  if (recoveredProjects.has(key)) return 0;
  recoveredProjects.add(key);
  return runtime.store.recoverStaleRunning({ activeJobIds, olderThanMs: 0 });
}

/** Test seam: clear the per-process recovery marks. */
export function resetSpeechRecoveryForTests(): void {
  recoveredProjects.clear();
}
