#!/usr/bin/env node
// The `verbal` command line: one command for each run, one JSON line on stdout.
// The reference is docs/agent-api.md.

// The first act of the program, so it has no static import. Ctrl-C and SIGTERM
// abort the request and never cut the line. The handlers stay until the process
// ends; a second signal changes nothing.
const interrupt = new AbortController();
for (const name of ["SIGINT", "SIGTERM"]) process.on(name, () => interrupt.abort(name));

const { parseArgs } = await import("node:util");
const { COMMANDS } = await import("./commands/index.mjs");
const { createClient, resolveLimits, resolveServerUrl } = await import("./lib/client.mjs");
const { CliError, guardStreams, writeFailure, writeSuccess } = await import("./lib/output.mjs");

const GLOBAL_OPTIONS = { url: { type: "string" }, progress: { type: "boolean" } };

/** Finds the command first, then reads the arguments with the options of that command. */
function readArguments(argv) {
  const [name] = parseArgs({
    args: argv,
    options: GLOBAL_OPTIONS,
    strict: false,
    allowPositionals: true,
  }).positionals;
  const command = COMMANDS.find((candidate) => candidate.name === name);
  if (command === undefined) {
    const names = COMMANDS.map((candidate) => candidate.name).join(", ");
    throw new CliError("invalid-arguments", `usage: verbal <command>. Commands: ${names}`);
  }

  try {
    const { values, positionals } = parseArgs({
      args: argv,
      options: { ...GLOBAL_OPTIONS, ...command.options },
      allowPositionals: true,
    });
    return { command, values, args: positionals.slice(1) };
  } catch (error) {
    throw new CliError("invalid-arguments", error.message);
  }
}

guardStreams();
try {
  const { command, values, args } = readArguments(process.argv.slice(2));
  const client = createClient(resolveServerUrl(values.url, process.env), {
    limits: resolveLimits(process.env),
    signal: interrupt.signal,
  });
  writeSuccess(await command.run({ args, values, client }));
} catch (error) {
  writeFailure(error);
}
