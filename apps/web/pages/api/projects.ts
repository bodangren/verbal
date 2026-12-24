import type { IncomingMessage, ServerResponse } from "node:http";
import { failure } from "../../server/api-errors";
import { methodNotAllowed, readJsonBody, sendJson } from "../../server/http";
import { createProjectApi } from "../../server/project-api";
import { withLocalRequest } from "../../server/local-request";

async function handler(
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  const api = createProjectApi();
  const method = request.method ?? "GET";

  try {
    if (method === "POST") {
      sendJson(response, await api.create(await readJsonBody(request)));
      return;
    }

    if (method === "GET") {
      const url = new URL(request.url ?? "/", "http://localhost");
      sendJson(response, await api.open({ root: url.searchParams.get("root") }));
      return;
    }

    if (method === "PATCH") {
      sendJson(response, await api.setLanguage(await readJsonBody(request)));
      return;
    }

    methodNotAllowed(response, "GET, POST, PATCH");
  } catch (error) {
    sendJson(response, failure(error));
  }
}

export default withLocalRequest(handler);
