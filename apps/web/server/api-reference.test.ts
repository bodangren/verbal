// @vitest-environment node
// FR11: docs/agent-api.md has an entry for every route and every CLI command,
// and every command has a `verbal <name>` test group under tools/cli/.
import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";

const repoRoot = fileURLToPath(new URL("../../..", import.meta.url));
const apiDir = path.join(repoRoot, "apps", "web", "pages", "api");
const docPath = path.join(repoRoot, "docs", "agent-api.md");
const cliDir = path.join(repoRoot, "tools", "cli");
const commandsPath = path.join(cliDir, "commands", "index.mjs");

/** Every route file under apps/web/pages/api, relative to the repository. */
function routeFiles(dir: string = apiDir): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) files.push(...routeFiles(full));
    else if (entry.isFile() && entry.name.endsWith(".ts")) {
      files.push(path.relative(repoRoot, full));
    }
  }
  return files.sort();
}

/** The route path of a file: `<dir>/index.ts` gives /api/<dir>, `<dir>/x.ts` gives /api/<dir>/x. */
function routePath(file: string): string {
  const parts = path.relative(path.join("apps", "web", "pages", "api"), file).split(path.sep);
  const last = parts.at(-1) ?? "";
  const named = [...parts.slice(0, -1), last.replace(/\.ts$/, "")];
  if (named.at(-1) === "index") named.pop();
  return `/api/${named.join("/")}`;
}

/** The one form that declares the methods of a route: a literal list for the 405 answer. */
const DECLARATION = /methodNotAllowed\(\s*response\s*,\s*"([^"]*)"\s*,?\s*\)/g;
/** A method name as a text, in a comparison, a `case` or a list. */
const METHOD_TEXT = /["'`](GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS)["'`]/g;

/** The HTTP methods a route file declares. */
function routeMethods(text: string): string[] {
  const methods = new Set<string>();
  for (const match of text.matchAll(DECLARATION)) {
    for (const method of (match[1] ?? "").split(",")) {
      const name = method.trim();
      if (name !== "") methods.add(name);
    }
  }
  return [...methods].sort();
}

/**
 * Why the declaration of a route file cannot be trusted. A method that the file
 * names, also through an alias or a `switch`, must be in the declared list.
 * The `request.method ?? "GET"` default names no method of the route.
 */
function declarationFaults(text: string): string[] {
  const faults: string[] = [];
  const calls = text.match(/methodNotAllowed\(/g)?.length ?? 0;
  if (calls !== 1 || [...text.matchAll(DECLARATION)].length !== 1) {
    faults.push(`needs one methodNotAllowed(response, "...") call with a literal list, found ${calls}`);
  }
  const declared = routeMethods(text);
  const rest = text.replace(DECLARATION, "").replaceAll('request.method ?? "GET"', "");
  for (const match of rest.matchAll(METHOD_TEXT)) {
    const method = match[1] ?? "";
    if (!declared.includes(method)) faults.push(`names ${method}, which the declaration does not list`);
  }
  return faults;
}

/** The text under each `### <METHOD> /api/...` heading. */
function routeSections(doc: string): Map<string, string> {
  const sections = new Map<string, string>();
  for (const part of doc.split(/^(?=##)/m)) {
    const heading = /^### ([A-Z]+ \/api\/.*)$/m.exec(part);
    if (heading?.[1] !== undefined) sections.set(heading[1].trim(), part);
  }
  return sections;
}

/** Text after the colon of a field, or a list entry with text on the next line. */
const VALUE = String.raw`:(?:[^\S\n]*\S|[^\S\n]*\n {2,}- [^\S\n]*\S)`;

/** What a route entry does not give. A field with no value counts as absent. */
function entryFaults(text: string): string[] {
  const field = (label: string) => new RegExp(`^- ${label}${VALUE}`, "m");
  const faults = [
    ["an input line", "(?:Fields|Query|Path|Body)"],
    ["Answer", "Answer"],
    ["Errors", "Errors"],
    ["CLI", "CLI"],
  ]
    .filter(([, label]) => !field(label as string).test(text))
    .map(([name]) => String(name));
  // Only a route that changes something has the line, so it needs a value only then.
  const empty = /^- Side effects:/m.test(text) && !field("Side effects").test(text);
  return empty ? ["Side effects", ...faults] : faults;
}

/** Methods, or an error: FR11 says a route file that gives no method fails the test. */
function methodsOrFail(file: string, text: string): string[] {
  const methods = routeMethods(text);
  if (methods.length === 0) {
    throw new Error(`${file}: no method. Declare methodNotAllowed(...) or a request.method check.`);
  }
  return methods;
}

/** Reads docs/agent-api.md, or fails with its path. */
function readDoc(): string {
  expect(existsSync(docPath), `${docPath} is missing`).toBe(true);
  return existsSync(docPath) ? readFileSync(docPath, "utf8") : "";
}

/** The text of each `### ...` heading. */
function headings(doc: string): string[] {
  return [...doc.matchAll(/^### (.+)$/gm)].map((match) => (match[1] ?? "").trim());
}

/** Every CLI source file under tools/cli. */
function cliFiles(dir: string = cliDir): string[] {
  if (!existsSync(dir)) return [];
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) files.push(...cliFiles(full));
    else if (entry.isFile() && /\.(?:mjs|js|ts)$/.test(entry.name)) files.push(full);
  }
  return files;
}

describe("api reference", () => {
  it("gives every route file a method", () => {
    const silent = routeFiles().filter(
      (file) => routeMethods(readFileSync(path.join(repoRoot, file), "utf8")).length === 0,
    );
    expect(silent, "route files with no method").toEqual([]);
  });

  it("documents every method of every route", () => {
    const entries = headings(readDoc());
    const missing: string[] = [];
    for (const file of routeFiles()) {
      const text = readFileSync(path.join(repoRoot, file), "utf8");
      const methods = routeMethods(text);
      if (methods.length === 0) continue; // the previous test owns a route with no method
      for (const method of methods) {
        const entry = `${method} ${routePath(file)}`;
        if (!entries.includes(entry)) missing.push(`### ${entry}`);
      }
    }
    expect(missing, "routes without an entry in docs/agent-api.md").toEqual([]);
  });

  it("declares the methods of every route in one form", () => {
    const faults = routeFiles().flatMap((file) =>
      declarationFaults(readFileSync(path.join(repoRoot, file), "utf8")).map(
        (fault) => `${file}: ${fault}`,
      ),
    );
    expect(faults).toEqual([]);
  });

  it.each([
    [
      "an alias",
      'const method = request.method;\nif (method === "DELETE") remove();\nmethodNotAllowed(response, "GET");',
    ],
    [
      "a switch",
      'switch (request.method) {\n  case "PUT":\n    return;\n}\nmethodNotAllowed(response, "GET");',
    ],
    ["a list", 'if (["PATCH"].includes(request.method)) save();\nmethodNotAllowed(response, "GET");'],
    ["two declarations", 'methodNotAllowed(response, "GET");\nmethodNotAllowed(response, "PUT");'],
    ["a list in a variable", "methodNotAllowed(response, ALLOWED);"],
  ])("refuses a method through %s", (_name, text) => {
    expect(declarationFaults(text)).not.toEqual([]);
  });

  it("accepts the default of a missing method", () => {
    const text = 'if ((request.method ?? "GET") !== "POST") {\n  methodNotAllowed(response, "POST");\n}';
    expect(declarationFaults(text)).toEqual([]);
  });

  it("gives every route entry its input, answer, errors and command", () => {
    const missing = [...routeSections(readDoc())].flatMap(([route, text]) =>
      entryFaults(text).map((name) => `${route}: ${name}`),
    );
    expect(missing).toEqual([]);
  });

  it("refuses an entry whose fields are empty", () => {
    const empty = "- Side effects:\n- Body: \n- Answer:\n- Errors:\n  - \n- CLI:\n";
    expect(entryFaults(empty)).toEqual(["Side effects", "an input line", "Answer", "Errors", "CLI"]);
  });

  it("accepts a field that continues in a list", () => {
    const text = "- Body: `root`.\n- Answer: one of these:\n- Errors:\n  - 400.\n- CLI: no CLI command.\n";
    expect(entryFaults(text)).toEqual([]);
  });

  it.each([
    "POST /api/export",
    "POST /api/storyboard/export",
    "POST /api/takes",
    "POST /api/storyboard/prune",
    "POST /api/sequence/edit",
  ])("states the side effects of %s first", (route) => {
    const firstLine = routeSections(readDoc())
      .get(route)
      ?.split("\n")
      .find((line) => line.startsWith("- "));
    expect(firstLine).toMatch(/^- Side effects:/);
  });

  it("gives an index route the path of its folder", () => {
    expect(routePath("apps/web/pages/api/jobs/index.ts")).toBe("/api/jobs");
    expect(routePath("apps/web/pages/api/sequence/index.ts")).toBe("/api/sequence");
    expect(routePath("apps/web/pages/api/storyboard/index.ts")).toBe("/api/storyboard");
    expect(routePath("apps/web/pages/api/jobs/[id].ts")).toBe("/api/jobs/[id]");
  });

  it("splits a comma separated methodNotAllowed argument", () => {
    expect(routeMethods('methodNotAllowed(response, "GET, PUT");')).toEqual(["GET", "PUT"]);
  });

  it("fails a route text that gives no method", () => {
    expect(() => methodsOrFail("fixture.ts", "export default function handler() {}")).toThrow(
      /no method/,
    );
  });

  it("documents every command and has a describe for it", async () => {
    expect(existsSync(commandsPath), `${commandsPath} is missing`).toBe(true);
    if (!existsSync(commandsPath)) return;
    const module = (await import(pathToFileURL(commandsPath).href)) as {
      COMMANDS?: { name: string }[];
    };
    const commands = module.COMMANDS ?? [];
    expect(commands.length, "COMMANDS is empty").toBeGreaterThan(0);
    const entries = headings(readDoc());
    const describes = cliFiles().flatMap((file) =>
      [...readFileSync(file, "utf8").matchAll(/describe\("(verbal [^"]+)"/g)].map(
        (match) => match[1] ?? "",
      ),
    );
    for (const { name } of commands) {
      expect(entries, `no heading for the command ${name}`).toContain(`verbal ${name}`);
      expect(describes, `no describe("verbal ${name}") under tools/cli/`).toContain(`verbal ${name}`);
    }
  });
});
