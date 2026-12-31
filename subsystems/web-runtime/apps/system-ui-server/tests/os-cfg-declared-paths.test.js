// A path typed in a terminal means the folder the person is in; the session's server, which gets it, runs in another one.
// os-cfg therefore makes every path a command declares absolute before it sends anything (cli/CliGroup.js, withAbsolutePaths).
// "machines component insert-iso disc.iso" and "contacts import people.vcf" were sent as typed and looked for elsewhere.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Command } from "commander";
import { cliInputsOf, commandPath, onCli, registerCliGroups } from "../src/server/ai/commands/cli/CliGroup.js";
import { CLI_GROUPS } from "../src/server/ai/commands/cli/groups.js";

const typed = "./in/file.json";

async function sent(group, argv, cwd) {
  const calls = [];
  const actions = Object.fromEntries(Object.entries(group.commands).filter(([, spec]) => spec.surface === "cli-only").map(([name]) => [commandPath(group, name), () => {}]));
  const program = new Command().exitOverride().configureOutput({ writeErr() {}, writeOut() {} });
  registerCliGroups(program, [group], { cwd: () => cwd, actions,
    run: async (_spec, _method, params) => { calls.push(params); }, resolve: async (_path, input) => { calls.push(input); } });
  await program.parseAsync(["node", "os-cfg", ...argv]);
  return calls[0];
}
const groupOf = (namespace) => CLI_GROUPS.find((group) => group.namespace === namespace);

test("a relative path, one in the home folder and an absolute one reach the server as the shell would read them", async () => {
  const machines = groupOf("machines");
  assert.equal((await sent(machines, ["machines", "component", "insert-iso", "vm1", "disc.iso"], "/work/isos")).path, "/work/isos/disc.iso");
  assert.equal((await sent(machines, ["machines", "component", "insert-iso", "vm1", "~/disc.iso"], "/work/isos")).path, path.join(os.homedir(), "disc.iso"));
  assert.equal((await sent(machines, ["machines", "component", "insert-iso", "vm1", "/srv/disc.iso"], "/work/isos")).path, "/srv/disc.iso");
  const shared = await sent(machines, ["machines", "component", "share-folder", "vm1", "../project", "/mnt/project"], "/work/isos");
  assert.deepEqual([shared.path, shared.guestPath], ["/work/project", "/mnt/project"], "the place inside the machine is not a path of this computer");
});

test("a stored key stays a key", async () => {
  const params = await sent(groupOf("studio"), ["studio", "qa", "p", "--render", "final-1080p"], "/work");
  assert.ok(JSON.stringify(params).includes('"final-1080p"'), JSON.stringify(params));
});

test("no command sends a path it declares as it was typed", async (t) => {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "declared-"));
  t.after(() => fs.rm(cwd, { recursive: true, force: true }));
  await fs.mkdir(path.join(cwd, "in"));
  const strings = (value) => (typeof value === "string" ? [value] : value && typeof value === "object" ? Object.values(value).flatMap(strings) : []);
  const wrong = [];
  let checked = 0;
  for (const group of CLI_GROUPS) for (const [name, spec] of Object.entries(group.commands)) {
    // A command that reads its file itself gets one it understands.
    await fs.writeFile(path.join(cwd, typed), commandPath(group, name) === "studio patch" ? '[{"op":"remove","path":"/x"}]' : "{}");
    if (!onCli(spec) || spec.surface === "cli-only") continue; // a cli-only command opens its files itself, in the folder os-cfg runs in
    const inputs = cliInputsOf(spec);
    for (const tried of inputs.filter((input) => input.path && input.path !== "none")) {
      const given = inputs.filter((input) => input.required || input === tried || input.positional);
      const word = (input) => (input.path && input.path !== "none" ? typed : "1");
      const flags = given.filter((input) => !input.positional).flatMap((input) => [/--[a-z0-9-]+/u.exec(input.flag)[0], word(input)]);
      const argv = [group.namespace, ...name.split(" ").filter(Boolean), ...given.filter((input) => input.positional).map(word), ...flags];
      try {
        const values = strings(await sent(group, argv, cwd));
        if (values.includes(typed)) wrong.push(argv.join(" "));
      } catch (error) { wrong.push(`${argv.join(" ")}: ${error.message}`); }
      checked += 1;
    }
  }
  assert.ok(checked > 25, String(checked));
  assert.deepEqual(wrong, []);
});
