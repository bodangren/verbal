import { expectArgs } from "../lib/args.mjs";
import { WORD_OPTIONS, sendEdit } from "../lib/edit.mjs";
import { CliError } from "../lib/output.mjs";

const APPLY_OPTIONS = { ...WORD_OPTIONS, ids: { type: "string" }, categories: { type: "string" } };

/** A list with commas, or undefined without the option. */
function list(values, name) {
  if (values[name] === undefined) return undefined;
  const entries = values[name].split(",").map((entry) => entry.trim());
  if (entries.includes("")) {
    throw new CliError("invalid-arguments", `--${name} takes a list with commas`);
  }
  return entries;
}

export const cleanup = {
  name: "cleanup",
  summary: "List the cleanup proposals, or apply a choice of them as one cut",
  usage:
    "cleanup list <root> | cleanup apply <root> [--ids <a,b>] [--categories <a,b>] " +
    "[--sequence-id <id> --revision <n> --transcript-version <n>] (required with --ids)",
  options: APPLY_OPTIONS,
  async run({ args, values, client }) {
    const [action, ...rest] = args;
    if (action === "list") {
      const applyOnly = Object.keys(APPLY_OPTIONS).find((name) => values[name] !== undefined);
      if (applyOnly !== undefined) {
        throw new CliError("invalid-arguments", `--${applyOnly} is an option of cleanup apply only`);
      }
      const [root] = expectArgs(rest, ["root"], this.usage);
      return client.request("GET", `/api/cleanup?${new URLSearchParams({ root })}`);
    }
    if (action === "apply") {
      const [root] = expectArgs(rest, ["root"], this.usage);
      const proposalIds = list(values, "ids");
      const categories = list(values, "categories");
      if (proposalIds === undefined && categories === undefined) {
        throw new CliError("invalid-arguments", "cleanup apply needs --ids or --categories");
      }
      const intent = {
        kind: "cleanup",
        ...(proposalIds === undefined ? {} : { proposalIds }),
        ...(categories === undefined ? {} : { categories }),
      };
      return sendEdit(client, { root, values, intent });
    }
    throw new CliError("invalid-arguments", `usage: verbal ${this.usage}`);
  },
};
