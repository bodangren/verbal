import type { JobRegistry } from "@verbal/core";
import type { SpeechProvider, SpeechRequest, SpeechSettings } from "@verbal/ai";
import {
  SpeechStoreError,
  type SpeechJobAsset,
  type SpeechSendClaim,
  type SpeechStore,
} from "./speech-store";

export type SpeechJobDeps = {
  registry: JobRegistry;
  store: SpeechStore;
  provider: SpeechProvider;
};

export type SpeechJobInput = {
  jobId: string;
};

/** What a finished speech job shows: ready assets and whether money was recorded. */
export type SpeechJobResult = {
  requestKeys: string[];
  assets: SpeechJobAsset[];
  charged: boolean;
};

export type SpeechConfirmationOutcome = {
  status: number;
  body: unknown;
  /** The background run, for tests. The route ignores it. */
  run: Promise<void> | null;
};

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function errorCodeOf(error: unknown): string {
  if (error instanceof SpeechStoreError) return error.code;
  return "provider-failed";
}

/** Builds the request from the persisted row, never from a browser body. */
function requestFromClaim(claim: SpeechSendClaim): SpeechRequest {
  let settings: Partial<SpeechSettings>;
  try {
    settings = JSON.parse(claim.settingsJson) as Partial<SpeechSettings>;
  } catch {
    throw new SpeechStoreError("invalid-state", "The stored speech settings are invalid.", 409);
  }
  return {
    text: claim.text,
    voiceId: claim.voiceId,
    language: claim.language,
    settings,
  };
}

async function stopCancelled(registry: JobRegistry, jobId: string): Promise<void> {
  const status = registry.get(jobId)?.status;
  if (status === "queued" || status === "running") {
    await registry.cancel(jobId).catch(() => undefined);
  }
}

/**
 * Runs one confirmed batch.
 *
 * Before each send the store claims the part once and rechecks the live gate,
 * the pricing revision, the approvals, the context and the confirmed bounds.
 * A part is sent once only. An unsent part fails with no charge. A sent part
 * whose outcome is uncertain fails with an unknown charge.
 */
export async function runSpeechJob(deps: SpeechJobDeps, input: SpeechJobInput): Promise<void> {
  const { registry, store, provider } = deps;
  const jobId = input.jobId;
  const signal = registry.signalOf(jobId);
  if (signal === undefined) {
    throw new Error(`job ${jobId} has no abort signal`);
  }

  try {
    await registry.start(jobId);
    const batch = store.claimConfirmedBatch(jobId);
    const keys = batch.requestKeys;

    for (let index = 0; index < keys.length; index += 1) {
      const requestKey = keys[index];
      if (requestKey === undefined) break;

      if (signal.aborted) {
        store.releaseUnsent({ requestKeys: keys.slice(index), jobId });
        await stopCancelled(registry, jobId);
        return;
      }

      await registry.progress(
        jobId,
        keys.length === 0 ? 0 : index / keys.length,
        `speech ${index + 1} of ${keys.length}`,
      );

      let claim: SpeechSendClaim;
      try {
        claim = store.claimSend({ requestKey, jobId, providerId: provider.id });
      } catch (error) {
        store.releaseUnsent({ requestKeys: keys.slice(index), jobId });
        throw error;
      }

      let result;
      try {
        result = await provider.synthesize(requestFromClaim(claim), {
          signal,
          onProgress: (fraction) => {
            const value = (index + Math.min(1, Math.max(0, fraction))) / keys.length;
            void registry.progress(jobId, value).catch(() => undefined);
          },
        });
      } catch (error) {
        try {
          store.failRequest({
            requestKey,
            jobId,
            chargeState: "unknown",
            errorCode: errorCodeOf(error),
            errorMessage: messageOf(error),
          });
        } catch {
          // The claim is already gone; recovery handles it.
        }
        store.releaseUnsent({ requestKeys: keys.slice(index + 1), jobId });
        throw error;
      }

      if (signal.aborted) {
        try {
          store.failRequest({
            requestKey,
            jobId,
            chargeState: "unknown",
            errorCode: "interrupted",
            errorMessage:
              "The speech request was cancelled after it was sent. The provider may bill it.",
          });
        } catch {
          // The claim is already gone; recovery handles it.
        }
        store.releaseUnsent({ requestKeys: keys.slice(index + 1), jobId });
        await stopCancelled(registry, jobId);
        return;
      }

      let outcome;
      try {
        outcome = await store.publish({ requestKey, jobId, result });
      } catch (error) {
        try {
          store.failRequest({
            requestKey,
            jobId,
            chargeState: "charged",
            errorCode: "publish-failed",
            errorMessage: messageOf(error),
          });
        } catch {
          // The claim is already gone; recovery handles it.
        }
        store.releaseUnsent({ requestKeys: keys.slice(index + 1), jobId });
        throw error;
      }

      if (outcome.stopBatch) {
        store.releaseUnsent({ requestKeys: keys.slice(index + 1), jobId });
        throw new SpeechStoreError(
          "unexpected-usage",
          outcome.reason === "usage-missing"
            ? "The provider returned no usage count. Check the provider before the next call."
            : "The recorded cost exceeded the confirmed amount. Check the provider before the next call.",
          409,
        );
      }
    }

    if (signal.aborted) {
      store.releaseUnsent({ requestKeys: [], jobId });
      await stopCancelled(registry, jobId);
      return;
    }

    const summary = store.jobResult(keys);
    await registry.complete(jobId, {
      requestKeys: keys,
      assets: summary.assets,
      charged: summary.charged,
    } satisfies SpeechJobResult);
  } catch (error) {
    const status = registry.get(jobId)?.status;
    if (status === "queued" || status === "running") {
      await registry.fail(jobId, messageOf(error)).catch(() => undefined);
    }
  }
}

/**
 * Creates one job, binds the exact confirmed quote to it and starts the run.
 *
 * A repeat confirmation returns the first job and starts no second run. A
 * failed confirmation cancels the job it just created.
 */
export async function startSpeechConfirmation(input: {
  registry: JobRegistry;
  store: SpeechStore;
  provider: SpeechProvider;
  quoteId: string;
  confirmationId: string;
}): Promise<SpeechConfirmationOutcome> {
  const { registry, store, provider } = input;
  const job = await registry.create("speech");
  let confirmed;
  try {
    confirmed = store.confirm({
      quoteId: input.quoteId,
      confirmationId: input.confirmationId,
      jobId: job.id,
    });
  } catch (error) {
    await registry.cancel(job.id).catch(() => undefined);
    throw error;
  }

  if (confirmed.status === "ready") {
    await registry.cancel(job.id).catch(() => undefined);
    return { status: 200, body: { ready: true, parts: confirmed.parts }, run: null };
  }

  const body = {
    jobId: confirmed.jobId,
    requestKeys: confirmed.requestKeys,
    confirmedPriceCents: confirmed.confirmedPriceCents,
  };

  if (confirmed.jobId !== job.id) {
    await registry.cancel(job.id).catch(() => undefined);
    return { status: 202, body, run: null };
  }

  return {
    status: 202,
    body,
    run: runSpeechJob({ registry, store, provider }, { jobId: job.id }),
  };
}
