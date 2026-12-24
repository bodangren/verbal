import { expectArgs } from "../lib/args.mjs";
import { CliError } from "../lib/output.mjs";

export const project = {
  name: "project",
  summary: "Create a project, show it, or set its spoken language",
  usage: "project create <root> --name <name> | project show <root> | project language <root> th|en|auto",
  options: { name: { type: "string" } },
  async run({ args, values, client }) {
    const [action, ...rest] = args;
    if (values.name !== undefined && action !== "create") {
      throw new CliError("invalid-arguments", "--name is an option of project create only");
    }

    if (action === "create") {
      const [root] = expectArgs(rest, ["root"], this.usage);
      if (values.name === undefined) {
        throw new CliError("invalid-arguments", "project create needs --name <name>");
      }
      return client.request("POST", "/api/projects", { body: { root, name: values.name } });
    }
    if (action === "show") {
      const [root] = expectArgs(rest, ["root"], this.usage);
      return client.request("GET", `/api/projects?${new URLSearchParams({ root })}`);
    }
    if (action === "language") {
      const [root, language] = expectArgs(rest, ["root", "language"], this.usage);
      return client.request("PATCH", "/api/projects", { body: { root, language } });
    }
    throw new CliError("invalid-arguments", `usage: verbal ${this.usage}`);
  },
};
