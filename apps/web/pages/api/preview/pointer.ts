import type { IncomingMessage, ServerResponse } from "node:http";
import { methodNotAllowed, sendJson } from "../../../server/http";
import { createPreviewPointerApi } from "../../../server/preview-pointer";

const api = createPreviewPointerApi();

export default async function handler(
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  if (request.method !== "GET") {
    methodNotAllowed(response, "GET");
    return;
  }

  const url = new URL(request.url ?? "/", "http://localhost");
  sendJson(response, await api.read({ root: url.searchParams.get("root") }));
}
