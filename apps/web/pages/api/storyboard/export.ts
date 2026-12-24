import type { IncomingMessage, ServerResponse } from "node:http";
import { nodeFileSystem } from "@verbal/core";
import { spawnProcess } from "@verbal/media";
import { z } from "zod";
import { failure } from "../../../server/api-errors";
import { methodNotAllowed, readJsonBody, sendJson } from "../../../server/http";
import { getJobRegistry } from "../../../server/registry";
import { createStoryboardRenderer } from "../../../server/remotion-renderer";
import { parseRequest } from "../../../server/request-schema";
import * as fields from "../../../server/schemas";
import { startStoryboardExport } from "../../../server/storyboard-api";
import { withLocalRequest } from "../../../server/local-request";

/**
 * Only the first two checks of the module. Each later field, also `sequenceId`
 * and `revision`, stays with the module: it refuses other faults and answers
 * `storyboard-version-required` before it reads them.
 */
const storyboardExportRequest = z.looseObject({
  root: fields.projectRoot("root"),
  outputPath: fields.absolutePath("outputPath"),
});

async function handler(
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  if (request.method !== "POST") {
    methodNotAllowed(response, "POST");
    return;
  }

  const deps = {
    fs: nodeFileSystem,
    registry: await getJobRegistry(),
    renderer: createStoryboardRenderer(),
    run: spawnProcess,
    now: () => new Date(),
  };
  const body = await readJsonBody(request);
  // Only the parse is in the block: another error keeps its present answer.
  try {
    parseRequest(storyboardExportRequest, body, "storyboard export request");
  } catch (error) {
    sendJson(response, failure(error));
    return;
  }

  sendJson(response, await startStoryboardExport(deps, body));
}

export default withLocalRequest(handler);
