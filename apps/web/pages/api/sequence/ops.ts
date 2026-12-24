import type { IncomingMessage, ServerResponse } from "node:http";
import { failure } from "../../../server/api-errors";
import { methodNotAllowed, readJsonBody, sendJson } from "../../../server/http";
import { SEQUENCE_BODY_LIMIT_BYTES, createSequenceApi } from "../../../server/sequence-api";
import { withLocalRequest } from "../../../server/local-request";

export const config = {
  api: { bodyParser: { sizeLimit: SEQUENCE_BODY_LIMIT_BYTES } },
};

async function handler(
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  const method = request.method ?? "GET";

  if (method !== "POST") {
    methodNotAllowed(response, "POST");
    return;
  }

  try {
    const body = await readJsonBody(request, SEQUENCE_BODY_LIMIT_BYTES);
    sendJson(response, await createSequenceApi().post(body));
  } catch (error) {
    sendJson(response, failure(error));
  }
}

export default withLocalRequest(handler);
