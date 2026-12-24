// Every program the server starts gets its arguments as a list, so a name, an address or a title is one argument and
// nothing in it is run (scripts/check-shell-commands.mjs keeps it so). The odd values here are harmless.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import OSProcessService from "../src/server/services/OSProcessService.js";
import DesktopAppRegistryService from "../src/server/services/DesktopAppRegistryService.js";

const ODD = ["two words", "it's", '"', "$HOME", "`echo no`", "$(echo no)", "a;b&c|d>e", "a\nb", "-n", "", "தமிழ்", "ملف"];
const user = { username: "me", uid: 1000, gid: 1000, home: os.tmpdir(), runtimeDir: "/run/user/1000" };
const processes = () => Object.assign(Object.create(OSProcessService.prototype), { buildUserEnvironment: () => ({ PATH: process.env.PATH, HOME: os.tmpdir(), USER: "me" }), identity: { getCurrentUser: () => user }, log: { info() {}, warn() {} } });

/** A folder with stand-in programs that write down what they get, first in PATH. */
async function withPrograms(names, run) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "programs-")), log = path.join(dir, "log"), before = process.env.PATH;
  for (const name of names) fs.writeFileSync(path.join(dir, name), `#!/bin/bash\nprintf '%s\\0' ${name} "$@" >> ${log}\nprintf '\\1' >> ${log}\n`, { mode: 0o755 });
  process.env.PATH = `${dir}:${before}`;
  try { await run(); return fs.existsSync(log) ? fs.readFileSync(log, "utf8").split("\u0001").filter(Boolean).map((line) => line.split("\0").slice(0, -1)) : []; }
  finally { process.env.PATH = before; fs.rmSync(dir, { recursive: true, force: true }); }
}

test("a program of the person gets each value as it is", async () => {
  const result = await processes().runUserCommand([process.execPath, "-e", "process.stdout.write(JSON.stringify(process.argv.slice(1)))", "--", ...ODD]);
  assert.deepEqual(JSON.parse(result.stdout), ODD);
});

test("a launched one too, and systemd is told to leave $NAME alone", async () => {
  const [call] = await withPrograms(["systemd-run"], async () => { await processes().launchUserCommand(["/opt/My App/app", ...ODD]); });
  assert.deepEqual(call.slice(-ODD.length - 1), ["/opt/My App/app", ...ODD]);
  assert.ok(call.indexOf("--expand-environment=no") < call.indexOf("--"));
});

test("a command line is refused", () => {
  for (const line of ["/usr/bin/true", "", null, [], [""], ["a", 1], ["a", null]]) assert.throws(() => processes().buildUserCommand(line), /as a list/u, JSON.stringify(line));
});

test("looking for an app's process and its default app starts one program each", async () => {
  const registry = Object.assign(Object.create(DesktopAppRegistryService.prototype), { findSessionUser: () => ({ name: "me" }) });
  const calls = await withPrograms(["pgrep", "xdg-mime"], async () => {
    await registry.isNativeAppRunning({ command: '/opt/a"$(echo no)"/app --x' }).catch(() => {});
    await registry.queryXdgMimeDefault("text/x-`echo no`; $(echo no)").catch(() => {});
  });
  assert.deepEqual(calls.at(-1), ["xdg-mime", "query", "default", "text/x-`echo no`; $(echo no)"]);
  assert.deepEqual(calls[0].slice(0, 5), ["pgrep", "-u", "me", "-x", "--"]);
});
