#!/usr/bin/env node
// The `verbal` command line: one command for each run, one JSON line on stdout.
// The reference is docs/agent-api.md.

// The first act of the program, so it has no static import. The first Ctrl-C or
// SIGTERM aborts the request. The run then has 2 s to write its line, so a
// reader that does not read cannot hold it. A second signal ends it at once.
const interrupt = new AbortController();
const SIGNAL_EXIT_CODES = { SIGINT: 130, SIGTERM: 143 };
for (const name of Object.keys(SIGNAL_EXIT_CODES)) {
  process.on(name, () => {
    if (interrupt.signal.aborted) process.exit(SIGNAL_EXIT_CODES[interrupt.signal.reason]);
    interrupt.abort(name);
    // Unreferenced: a run that ends by itself keeps its own exit code.
    setTimeout(() => process.exit(SIGNAL_EXIT_CODES[name]), 2000).unref();
  });
}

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
