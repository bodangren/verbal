import type { IncomingMessage, ServerResponse } from "node:http";
import { ProjectDb } from "@verbal/core/project-db";
import { failure } from "../../../server/api-errors";
import { createDraftJobDeps, retryDraft } from "../../../server/draft-job";
import { methodNotAllowed, readJsonBody, sendJson } from "../../../server/http";
import { getJobRegistry } from "../../../server/registry";
import { normalizeTakeId } from "../../../server/take-api";
import { asRecord, requireAbsolutePath } from "../../../server/validation";

/** Makes the take's stored source active without registering anything (spec S4). */
function activateTakeSource(root: string, takeId: string): { sourceId: string } {
  const db = ProjectDb.open(root);
  try {
    return db.activateTakeSource(takeId);
  } finally {
    db.close();
  }
}

export default async function handler(
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  if ((request.method ?? "GET") !== "POST") {
    methodNotAllowed(response, "POST");
    return;
  }

  try {
    const body = asRecord(await readJsonBody(request));
    const root = requireAbsolutePath(body.root, "root");
    const takeId = normalizeTakeId(body.takeId);
    const action = body.action;
    if (action !== "retry" && action !== "open") {
      sendJson(response, { status: 400, body: { error: "action must be retry or open" } });
      return;
    }

    if (action === "open") {
      sendJson(response, { status: 200, body: activateTakeSource(root, takeId) });
      return;
    }

    const registry = await getJobRegistry();
    const job = await retryDraft(createDraftJobDeps({ registry }), root, takeId);
    sendJson(response, { status: 202, body: job });
  } catch (error) {
    sendJson(response, failure(error));
  }
}
