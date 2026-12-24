import type { IncomingMessage, ServerResponse } from "node:http";
import { checkTools } from "@verbal/media";
import { methodNotAllowed } from "../../server/http";
import { systemTranscriptionInfo } from "../../server/transcribe-service";
import { withLocalRequest } from "../../server/local-request";

async function handler(request: IncomingMessage, response: ServerResponse) {
  if ((request.method ?? "GET") !== "GET") {
    methodNotAllowed(response, "GET");
    return;
  }

  const tools = await checkTools();

  response.statusCode = 200;
  response.setHeader("Content-Type", "application/json");
  response.end(
    JSON.stringify({
      node: process.version,
      tools,
      transcription: systemTranscriptionInfo(),
    }),
  );
}

export default withLocalRequest(handler);
