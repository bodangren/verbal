// The request body limits that docs/agent-api.md states, proven on the built
// server. The server framework applies them before a route handler runs, except
// for the storyboard save and the take upload, which read their own body.
import http from "node:http";

const MIB = 1024 * 1024;

/** Sends a raw body and returns the status and the text of the answer. */
function send(base, method, route, body, agent) {
  return new Promise((resolve, reject) => {
    const request = http.request(base + route, {
      method,
      agent,
      signal: AbortSignal.timeout(30_000),
      headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) },
    });
    request.on("error", reject);
    request.on("response", (response) => {
      let text = "";
      response.setEncoding("utf8");
      response.on("data", (chunk) => (text += chunk));
      response.on("error", reject);
      response.on("end", () =>
        resolve({ status: response.statusCode, connection: response.headers.connection, text }),
      );
    });
    request.end(body);
  });
}

/** A JSON body of exactly `bytes` bytes. Its relative root makes a route refuse it. */
function bodyOf(bytes) {
  const empty = JSON.stringify({ root: "" }).length;
  return JSON.stringify({ root: "x".repeat(bytes - empty) });
}

function isJson(text) {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

export async function checkBodyLimits(base) {
  /** Each request has its own connection, as each run of the CLI has. */
  async function expectAnswer(method, route, body, status, json) {
    const name = `${method} ${route} with ${body.length} bytes`;
    let answer;
    try {
      answer = await send(base, method, route, body, new http.Agent());
    } catch (error) {
      throw new Error(`body limit: ${name} got no answer: ${error.code ?? error.message}`);
    }
    const shown = `${name} -> ${answer.status} ${answer.text.slice(0, 80)}`;
    console.log(`body limit: ${shown} (connection: ${answer.connection})`);
    if (answer.status !== status || isJson(answer.text) !== json) {
      throw new Error(`body limit: expected ${status} with ${json ? "JSON" : "text"}, got ${shown}`);
    }
  }

  // The default of 1 MiB: at the limit the route answers, above it the server does,
  // in text.
  await expectAnswer("POST", "/api/projects", bodyOf(MIB), 400, true);
  await expectAnswer("POST", "/api/projects", bodyOf(MIB + 1), 413, false);
  // Three routes set their own limit.
  await expectAnswer("PUT", "/api/storyboard", bodyOf(Math.floor(1.5 * MIB)), 400, true);
  await expectAnswer("PUT", "/api/storyboard", bodyOf(10 * MIB + 1), 413, true);
  await expectAnswer("POST", "/api/sequence/ops", bodyOf(256 * 1024 + 1), 413, false);
  await expectAnswer("POST", "/api/takes", bodyOf(Math.floor(1.5 * MIB)), 400, true);
  // A body that is not JSON.
  await expectAnswer("POST", "/api/projects", "{", 400, false);

  // A record only: what the next request on the connection of a 413 gets.
  const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
  for (const body of [bodyOf(MIB + 1), "{}"]) {
    try {
      const answer = await send(base, "POST", "/api/projects", body, agent);
      console.log(`body limit: kept connection, ${body.length} bytes -> ${answer.status}`);
    } catch (error) {
      console.log(`body limit: kept connection, ${body.length} bytes -> ${error.code ?? error.message}`);
    }
  }
  agent.destroy();
}
