import { CliError } from "./output.mjs";

/** Exactly the named arguments, none of them empty. */
export function expectArgs(args, names, usage) {
  if (args.length !== names.length || args.some((value) => value === "")) {
    throw new CliError("invalid-arguments", `usage: verbal ${usage}`);
  }
  return args;
}
