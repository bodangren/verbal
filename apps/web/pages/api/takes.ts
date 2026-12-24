import { promises as nodeFs } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { failure } from "../../server/api-errors";
import { spawnCapture } from "../../server/capture-spawn";
import {
  hasJsonContentType,
  JSON_BODY_REQUIRED,
  methodNotAllowed,
  PayloadTooLargeError,
  readJsonBody,
  sendJson,
} from "../../server/http";
import { runNormalizeJob } from "../../server/normalize-job";
import { getJobRegistry } from "../../server/registry";
import { createTakeApi, MAX_UPLOAD_BODY_BYTES } from "../../server/take-api";
import { asRecord } from "../../server/validation";
import { withLocalRequest } from "../../server/local-request";

// The route reads its own body, after the guard: see `withLocalRequest`.
export const config = { api: { bodyParser: false } };

async function handler(
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  const method = request.method ?? "GET";
  const url = new URL(request.url ?? "/", "http://localhost");

  try {
    const registry = await getJobRegistry();
    const api = createTakeApi({
      registry,
      runNormalize: (input) =>
        runNormalizeJob(
          {
            registry,
            spawn: spawnCapture,
            unlink: (path) => nodeFs.unlink(path),
          },
          input,
        ),
    });

    if (method === "GET") {
      sendJson(response, await api.list({ root: url.searchParams.get("root") }));
      return;
    }

    if (method === "POST") {
      if (!hasJsonContentType(request)) {
        sendJson(response, { status: 400, body: { error: JSON_BODY_REQUIRED } });
        return;
      }
      // The recording arrives as base64 in JSON, which keeps its bytes intact.
      const body = asRecord(await readJsonBody(request, MAX_UPLOAD_BODY_BYTES));
      const dataBase64 = body.dataBase64;
      if (typeof dataBase64 !== "string") {
        sendJson(response, { status: 400, body: { error: "dataBase64 is required" } });
        return;
      }

      sendJson(
        response,
        await api.upload({
          root: body.root,
          takeId: body.takeId,
          durationSeconds: body.durationSeconds,
          recordedSeconds: body.recordedSeconds,
          script: body.script,
          markers: body.markers,
          language: body.language,
          dataBase64,
        }),
      );
      return;
    }

    methodNotAllowed(response, "GET, POST");
  } catch (error) {
    if (error instanceof PayloadTooLargeError) {
      sendJson(response, {
        status: 413,
        body: { error: "The recording is too large to save. Record a shorter take." },
      });
      return;
    }
    sendJson(response, failure(error));
  }
}

export default withLocalRequest(handler);
