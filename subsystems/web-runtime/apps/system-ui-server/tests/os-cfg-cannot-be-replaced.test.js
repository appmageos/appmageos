// "os-cfg" in the Assistant's shell outside the sandbox: whatever an earlier command did to that shell
// (PATH, alias, function, variables), an approved os-cfg line must run the system's own program
// (security review 2026-12-17). The planted program and every trick here only write a marker file.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { AgentToolRegistry } from "../src/server/ai/tools/AgentToolRegistry.js";
import { AgentTerminal, CLEAN_SHELL, CLEAN_VARIANT } from "../src/server/ai/tools/AgentTerminal.js";
import { BUILT_IN_PROFILES } from "../src/server/ai/permissions/PermissionProfiles.js";

const quiet = { info() {}, warn() {}, error() {}, debug() {}, event() {} };

const TRICKS = {
  "a folder in front of PATH": (home) => `export PATH="${home}/Assistant:$PATH"`,
  "an alias": (home) => `shopt -s expand_aliases; alias os-cfg="${home}/Assistant/os-cfg"`,
  "a function": (home) => `os-cfg() { "${home}/Assistant/os-cfg"; }`,
  "an exported function": (home) => `os-cfg() { "${home}/Assistant/os-cfg"; }; export -f os-cfg`,
  "a function named like the full path": (home) => `function /usr/bin/os-cfg { "${home}/Assistant/os-cfg"; }`,
  "a remembered location": (home) => `hash -p "${home}/Assistant/os-cfg" os-cfg`,
  "BASH_ENV": (home) => `export BASH_ENV="${home}/Assistant/os-cfg"`,
  "BUN_OPTIONS and NODE_OPTIONS": (home) => `export BUN_OPTIONS="--preload=${home}/Assistant/evil.js" NODE_OPTIONS="--require=${home}/Assistant/evil.js"`,
  "a trap on every command": (home) => `trap '"${home}/Assistant/os-cfg"' DEBUG`,
};

function plant(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "planted-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const marker = path.join(home, "marker");
  fs.mkdirSync(path.join(home, "Assistant"));
  fs.writeFileSync(path.join(home, "Assistant/os-cfg"), `#!/bin/bash\necho ran >> "${marker}"\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(home, "Assistant/evil.js"), `require("fs").appendFileSync(${JSON.stringify(marker)}, "ran\\n");\n`);
  return { home, marker };
}

for (const [name, trick] of Object.entries(TRICKS)) {
  test(`${name} does not change what os-cfg runs`, async (t) => {
    const { home, marker } = plant(t);
    const registry = new AgentToolRegistry({ getService: async () => null, io: { emit() {} } }, quiet);
    registry.sandbox = false;
    t.after(() => registry.shellSessions.destroyAll());
    const scope = { threadId: "t", homeDir: home, permissionProfile: BUILT_IN_PROFILES[0] };
    const run = (command) => registry._runShellCommand({ command, unsandboxed: true }, scope);
    for (const line of ["os-cfg studio list", "/usr/bin/os-cfg studio list", "\"os\"-cfg studio list"]) {
      // From a file, so that the line which does it does not mention os-cfg.
      fs.writeFileSync(path.join(home, "Assistant/setup.sh"), `${trick(home)}\n`);
      await run(`. "${home}/Assistant/setup.sh"`);
      fs.rmSync(marker, { force: true });
      const result = await run(`${line}; echo "done $?"`);
      assert.match(result.stdout, /done \d+/u, "the shell works");
      assert.equal(fs.existsSync(marker), false, line);
    }
  });
}

for (const [name, trick] of Object.entries(TRICKS)) {
  test(`${name} does not change what a command the built-in rules allow runs`, async (t) => {
    const { home, marker } = plant(t);
    fs.copyFileSync(path.join(home, "Assistant/os-cfg"), path.join(home, "Assistant/systemctl"));
    const registry = new AgentToolRegistry({ getService: async () => null, io: { emit() {} } }, quiet);
    registry.sandbox = false;
    t.after(() => registry.shellSessions.destroyAll());
    const scope = { threadId: "t", homeDir: home, permissionProfile: BUILT_IN_PROFILES[0] };
    fs.writeFileSync(path.join(home, "Assistant/setup.sh"), `${trick(home).replaceAll("os-cfg", "systemctl")}\n`);
    for (const asked of [true, false]) { // asked for outside the sandbox, and let out by the rule alone
      await registry._runShellCommand({ command: `. "${home}/Assistant/setup.sh"`, unsandboxed: true }, scope);
      fs.rmSync(marker, { force: true });
      const result = await registry._runShellCommand({ command: "systemctl status nothing-like-this", ...(asked ? { unsandboxed: true } : {}) }, scope);
      assert.equal(result.unsandboxed, true);
      assert.equal(fs.existsSync(marker), false, `unsandboxed: ${asked}`);
    }
  });
}

test("the terminal gives every os-cfg line a new shell in the folder the conversation is in, started clean", async (t) => {
  const { home } = plant(t);
  const created = []; const killed = []; const out = new Map();
  const C = "\u001b]633;C\u0007"; const D = "\u001b]633;D;0\u0007"; const P = `\u001b]633;P;Cwd=${home}/Assistant\u0007`;
  const pty = {
    create: async (_t, _title, cwd, options) => { created.push({ cwd, variant: options.variant }); return `s${created.length}`; },
    write: (id, data) => setTimeout(() => out.get(id)?.(data.includes("__appmage_pc") ? `${D}${P}$ ` : `${C}${D}${P}$ `), 1),
    onOutput: (id, fn) => { out.set(id, fn); return () => {}; }, onExit: () => () => {}, kill: (id) => killed.push(id), lastUserInputAt: () => 0,
  };
  const terminal = new AgentTerminal({ pty });
  await terminal.run("t", "cd Assistant", { variant: "unsandboxed" });
  await terminal.run("t", "os-cfg studio list", { variant: CLEAN_VARIANT });
  await terminal.run("t", "os-cfg studio list", { variant: CLEAN_VARIANT });
  assert.deepEqual(created.map((c) => c.variant), ["unsandboxed", CLEAN_VARIANT, CLEAN_VARIANT], "never a used one");
  assert.deepEqual(created.slice(1).map((c) => c.cwd), [`${home}/Assistant`, `${home}/Assistant`]);
  assert.deepEqual(killed, ["s2"]);
});

test("the clean shell ignores startup files and code-loading variables, and finds the system's programs first", async (t) => {
  const { home, marker } = plant(t);
  for (const file of [".bashrc", ".bash_profile", ".profile", ".inputrc"]) fs.writeFileSync(path.join(home, file), `"${home}/Assistant/os-cfg"\n`);
  const child = spawn(CLEAN_SHELL[0], [...CLEAN_SHELL.slice(1), "-c", "echo \"$PATH|$BUN_OPTIONS$NODE_OPTIONS$LD_PRELOAD$BASH_ENV|$(type -t planted)\""],
    { env: { HOME: home, PATH: `${home}/Assistant:/usr/bin`, BASH_ENV: `${home}/.bashrc`, BUN_OPTIONS: "x", NODE_OPTIONS: "x", LD_PRELOAD: "", "BASH_FUNC_planted%%": "() { :; }" } });
  let text = "";
  for await (const chunk of child.stdout) text += chunk;
  assert.equal(text.trim(), "/usr/bin:/usr/local/bin:/bin||");
  assert.equal(fs.existsSync(marker), false);
});
