// Which RPC method an os-cfg command calls, from the one definition of both (CliGroup specs).
import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";

const CODE = `const { CLI_GROUPS } = await import(process.argv[1]); const out = {};
const walk = (group, commands, at) => { for (const [name, item] of Object.entries(commands || {})) {
  const here = [...at, name];
  if (typeof item?.rpc === "string") out[here.join(" ")] = item.rpc.includes(".") ? item.rpc : group.rpcClass + "." + item.rpc;
  if (item?.commands) walk({ rpcClass: item.rpcClass || group.rpcClass }, item.commands, here);
} };
for (const group of CLI_GROUPS) walk(group, group.commands, [group.namespace]);
console.log(JSON.stringify(out));`;

/** Map of "contacts search" to "ContactsRpc.searchContacts". The specs are server code, so bun reads them. */
export async function cliOperations(root) {
  const index = path.join(root, "subsystems/web-runtime/apps/system-ui-server/src/server/ai/commands/cli/index.js");
  const { stdout } = await promisify(execFile)("bun", ["-e", CODE, index], { cwd: root, maxBuffer: 16 * 1024 * 1024 });
  return new Map(Object.entries(JSON.parse(stdout.trim().split("\n").at(-1))));
}
