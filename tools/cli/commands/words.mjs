import path from "node:path";
import { expectArgs } from "../lib/args.mjs";
import { writeNewFile } from "../lib/files.mjs";
import { CliError } from "../lib/output.mjs";

export const words = {
  name: "words",
  summary: "List the words of the view with their keys and output times",
  usage: "words <root> [--state kept|removed|all] [--out <file>]",
  options: { state: { type: "string" }, out: { type: "string" } },
  async run({ args, values, client }) {
    const [root] = expectArgs(args, ["root"], this.usage);
    if (values.out === "") throw new CliError("invalid-arguments", "--out takes a file path");
    if (values.state !== undefined && !["kept", "removed", "all"].includes(values.state)) {
      throw new CliError("invalid-arguments", "--state takes kept, removed or all");
    }

    const query = new URLSearchParams({ root });
    if (values.state !== undefined) query.set("state", values.state);
    const data = await client.request("GET", `/api/sequence/words?${query}`);
    if (values.out === undefined) return data;

    const file = path.resolve(values.out);
    await writeNewFile(file, `${JSON.stringify(data)}\n`);
    return { path: file };
  },
};
