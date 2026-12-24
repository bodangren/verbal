import type { IncomingMessage, ServerResponse } from "node:http";
import { failure } from "../../../server/api-errors";
import { methodNotAllowed, sendJson } from "../../../server/http";
import { createSearchApi } from "../../../server/search-api";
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

  try {
    const query = new URL(request.url ?? "/", "http://localhost").searchParams;
    sendJson(
      response,
      await createSearchApi().words({ root: query.get("root"), state: query.get("state") }),
    );
  } catch (error) {
    sendJson(response, failure(error));
  }
}

export default withLocalRequest(handler);
