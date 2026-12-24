import type { IncomingMessage, ServerResponse } from "node:http";
import { failure } from "../../../server/api-errors";
import { methodNotAllowed, readJsonBody, sendJson } from "../../../server/http";
import { getJobRegistry } from "../../../server/registry";
import { recoverSpeechClaimsOnce } from "../../../server/speech-db";
import { startSpeechConfirmation } from "../../../server/speech-job";
import { createSpeechRuntime } from "../../../server/speech-provider";
import { asRecord, requireAbsolutePath, requireString } from "../../../server/validation";
import { withLocalRequest } from "../../../server/local-request";

async function handler(
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  if (request.method !== "POST") {
    methodNotAllowed(response, "POST");
    return;
  }

  try {
    const body = asRecord(await readJsonBody(request));
    const root = requireAbsolutePath(body["root"], "root");
    const quoteId = requireString(body["quoteId"], "quoteId");
    const confirmationId = requireString(body["confirmationId"], "confirmationId");

    const registry = await getJobRegistry();
    const runtime = createSpeechRuntime(root);
    const activeJobIds = registry
      .list()
      .filter((job) => job.status === "queued" || job.status === "running")
      .map((job) => job.id);
    recoverSpeechClaimsOnce(runtime.root, activeJobIds);

    const outcome = await startSpeechConfirmation({
      registry,
      store: runtime.store,
      provider: runtime.provider,
      quoteId,
      confirmationId,
    });

    if (outcome.run !== null) {
      void outcome.run.catch(() => undefined);
    }
    sendJson(response, { status: outcome.status, body: outcome.body });
  } catch (error) {
    sendJson(response, failure(error));
  }
}

export default withLocalRequest(handler);
