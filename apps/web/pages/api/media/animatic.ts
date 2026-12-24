import type { IncomingMessage, ServerResponse } from "node:http";
import { ProjectError } from "@verbal/core";
import { failure } from "../../../server/api-errors";
import { methodNotAllowed, sendJson } from "../../../server/http";
import { createMediaFileApi } from "../../../server/media-file";
import { requireAbsolutePath, requireString } from "../../../server/validation";
import { withLocalRequest } from "../../../server/local-request";

async function handler(
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  const method = request.method ?? "GET";

  if (method !== "GET" && method !== "HEAD") {
    methodNotAllowed(response, "GET, HEAD");
    return;
  }

  try {
    const url = new URL(request.url ?? "/", "http://localhost");
    const root = requireAbsolutePath(url.searchParams.get("root"), "root");
    const api = createMediaFileApi();
    const file = await api.resolveAnimatic(root, requireString(url.searchParams.get("id"), "id"));
    await api.send(request, response, file);
  } catch (error) {
    if (error instanceof ProjectError && error.code === "not-found") {
      sendJson(response, {
        status: 404,
        body: { code: "unknown-animatic", error: error.message },
      });
      return;
    }
    sendJson(response, failure(error));
  }
}

export default withLocalRequest(handler);
