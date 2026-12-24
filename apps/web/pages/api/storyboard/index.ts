import type { IncomingMessage, ServerResponse } from "node:http";
import {
  hasJsonContentType,
  JSON_BODY_REQUIRED,
  methodNotAllowed,
  PayloadTooLargeError,
  readJsonBody,
  sendJson,
  STORYBOARD_BODY_LIMIT_BYTES,
} from "../../../server/http";
import { createStoryboardApi } from "../../../server/storyboard-api";
import { withLocalRequest } from "../../../server/local-request";

// The route reads its own body, after the guard: see `withLocalRequest`.
export const config = { api: { bodyParser: false } };

async function handler(
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  const api = createStoryboardApi();
  const method = request.method ?? "GET";

  if (method === "GET") {
    const url = new URL(request.url ?? "/", "http://localhost");
    sendJson(response, await api.load({ root: url.searchParams.get("root") }));
    return;
  }

  if (method === "PUT") {
    if (!hasJsonContentType(request)) {
      sendJson(response, { status: 400, body: { error: JSON_BODY_REQUIRED } });
      return;
    }
    let body: unknown;
    try {
      body = await readJsonBody(request, STORYBOARD_BODY_LIMIT_BYTES);
    } catch (error) {
      if (!(error instanceof PayloadTooLargeError)) throw error;
      sendJson(response, {
        status: 413,
        body: {
          error: "The storyboard is too large to save. Remove scenes or shorten their text.",
        },
      });
      return;
    }
    sendJson(response, await api.save(body));
    return;
  }

  methodNotAllowed(response, "GET, PUT");
}

export default withLocalRequest(handler);
