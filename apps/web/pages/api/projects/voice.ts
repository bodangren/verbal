import type { IncomingMessage, ServerResponse } from "node:http";
import { methodNotAllowed, readJsonBody, sendJson } from "../../../server/http";
import { createProjectVoiceApi } from "../../../server/project-voice";
import { withLocalRequest } from "../../../server/local-request";

const api = createProjectVoiceApi();

async function handler(
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  const method = request.method ?? "GET";

  if (method === "GET") {
    const url = new URL(request.url ?? "/", "http://localhost");
    sendJson(response, await api.read({ root: url.searchParams.get("root") }));
    return;
  }

  if (method === "PUT") {
    sendJson(response, await api.save(await readJsonBody(request)));
    return;
  }

  methodNotAllowed(response, "GET, PUT");
}

export default withLocalRequest(handler);
