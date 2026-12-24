import type { IncomingMessage, ServerResponse } from "node:http";
import { ProjectError } from "@verbal/core";
import { spawnProcess } from "@verbal/media";
import { failure } from "../../../server/api-errors";
import { methodNotAllowed, readJsonBody, sendJson } from "../../../server/http";
import { createMediaFileApi } from "../../../server/media-file";
import { startPlaybackRender } from "../../../server/playback";
import { getJobRegistry } from "../../../server/registry";
import { requireAbsolutePath, requireString } from "../../../server/validation";
import { withLocalRequest } from "../../../server/local-request";

async function start(
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  try {
    const result = await startPlaybackRender(
      { registry: await getJobRegistry(), run: spawnProcess },
      await readJsonBody(request),
    );
    sendJson(response, result);
  } catch (error) {
    sendJson(response, failure(error));
  }
}

async function serve(
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  try {
    const url = new URL(request.url ?? "/", "http://localhost");
    const root = requireAbsolutePath(url.searchParams.get("root"), "root");
    const api = createMediaFileApi();
    const file = await api.resolvePlayback(root, requireString(url.searchParams.get("id"), "id"));
    await api.send(request, response, file);
  } catch (error) {
    if (error instanceof ProjectError && error.code === "not-found") {
      sendJson(response, {
        status: 404,
        body: { code: "unknown-playback", error: error.message },
      });
      return;
    }
    sendJson(response, failure(error));
  }
}

async function handler(
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  const method = request.method ?? "GET";

  if (method === "POST") {
    await start(request, response);
    return;
  }

  if (method === "GET" || method === "HEAD") {
    await serve(request, response);
    return;
  }

  methodNotAllowed(response, "GET, HEAD, POST");
}

export default withLocalRequest(handler);
