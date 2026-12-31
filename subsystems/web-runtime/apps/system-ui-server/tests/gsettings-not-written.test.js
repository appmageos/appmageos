// `gsettings set` ends with 0 even when nothing was written; only its warning tells. The shared way to run a program for the
// person must not report that as done, or a setting is "in force" that no other program was told about.
import test from "node:test";
import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import OSProcessService from "../src/server/services/OSProcessService.js";

async function answerOf(name, script) {
  const folder = await mkdtemp(path.join(os.tmpdir(), "gsettings-"));
  try {
    const file = path.join(folder, name);
    await writeFile(file, `#!/bin/sh\n${script}\n`);
    await chmod(file, 0o755);
    const self = Object.create(OSProcessService.prototype);
    self.buildUserCommand = (argv) => ({ file, args: argv.slice(1), env: process.env });
    return await self.runUserCommand([name, "set", "org.gnome.desktop.interface", "color-scheme", "prefer-dark"]);
  } finally { await rm(folder, { recursive: true, force: true }); }
}
const WARNING = "echo '(process:8943): dconf-WARNING **: failed to commit changes to dconf: Operation not permitted' >&2";

test("A setting that could not be written is a failure, with the reason", async () => {
  const answer = await answerOf("gsettings", WARNING);
  assert.equal(answer.success, false);
  assert.match(answer.error, /failed to commit changes to dconf/u);
});
test("No settings store at all is a failure too", async () => {
  assert.equal((await answerOf("gsettings", "echo \"Using the 'memory' GSettings backend.  Your settings will not be saved or shared with other applications.\" >&2")).success, false);
});
test("A written setting, and another program that prints the same warning, are not failures", async () => {
  assert.equal((await answerOf("gsettings", "echo 'unrelated warning' >&2")).success, true);
  assert.equal((await answerOf("some-app", WARNING)).success, true);
});
test("The screen reader's keys, set by a script, are a failure too when they could not be written", async (t) => {
  const { default: Accessibility, screenReaderCommand } = await import("../src/server/helpers/os-config/Accessibility.js");
  const folder = await mkdtemp(path.join(os.tmpdir(), "screen-reader-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const ran = path.join(folder, "ran");
  for (const [name, script] of [["gsettings", WARNING], ["orca", "exit 0"], ["systemd-run", `echo start >> ${ran}`], ["systemctl", `[ "$2" = stop ] && echo stop >> ${ran}; exit 1`]]) {
    await writeFile(path.join(folder, name), `#!/bin/sh\n${script}\n`);
    await chmod(path.join(folder, name), 0o755);
  }
  const processes = Object.create(OSProcessService.prototype);
  processes.buildUserCommand = (argv) => ({ file: `/bin/${argv[0]}`, args: argv.slice(1), env: { PATH: `${folder}:${process.env.PATH}` } });
  for (const on of [true, false]) assert.equal((await processes.runUserCommand(screenReaderCommand(on))).success, false, String(on));

  await writeFile(ran, "");
  const helper = new Accessibility({ appServer: { getService: async () => processes } });
  helper.log = { warn() {}, debug() {}, info() {} };
  helper._screenReader = false;
  assert.equal(await helper.applyScreenReader({ screenReader: true }, {}), false);
  await helper.applyScreenReader({ screenReader: false }, {}); // the setting goes back
  assert.equal((await readFile(ran, "utf8")).trim().split("\n").at(-1), "stop", "the reader does not go on speaking while the setting says off");
});
