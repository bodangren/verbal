import type { IncomingMessage, ServerResponse } from "node:http";
import { methodNotAllowed, sendJson } from "../../../server/http";
import { createSpeechRecordedApi } from "../../../server/speech-recorded";
import { withLocalRequest } from "../../../server/local-request";

const api = createSpeechRecordedApi();

async function handler(
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  if (request.method !== "GET") {
    methodNotAllowed(response, "GET");
    return;
  }

  const url = new URL(request.url ?? "/", "http://localhost");
  sendJson(
    response,
    await api.read({ root: url.searchParams.get("root"), jobId: url.searchParams.get("jobId") }),
  );
}

export default withLocalRequest(handler);
