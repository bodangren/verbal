import type { IncomingMessage, ServerResponse } from "node:http";
import { methodNotAllowed, sendJson } from "../../../server/http";
import { createSequenceApi } from "../../../server/sequence-api";
import { withLocalRequest } from "../../../server/local-request";

async function handler(
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  const method = request.method ?? "GET";

  if (method !== "GET") {
    methodNotAllowed(response, "GET");
    return;
  }

  const url = new URL(request.url ?? "/", "http://localhost");
  sendJson(response, await createSequenceApi().get({ root: url.searchParams.get("root") }));
}

export default withLocalRequest(handler);
