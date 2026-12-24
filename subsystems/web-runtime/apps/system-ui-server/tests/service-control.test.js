// SystemRpc.controlService: a service's name is checked and is one argument, and the person is asked first.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const source = await readFile(new URL("../src/server/rpc/SystemRpc.js", import.meta.url), "utf8");
function controlService(run) {
  const rules = source.match(/^const (?:SERVICE_NAME|NEEDED_SERVICES) = .+$/gmu)?.join("\n") || "";
  const body = /async controlService\(\{ name, action \}\) \{([\s\S]*?)\n  \}\n/u.exec(source)?.[1];
  assert.ok(body, "the production method is tested");
  const make = new Function("run", "exec", `${rules}\nreturn { log: { info() {} }, _execFile: run, async controlService({ name, action }) {${body}\n} };`);
  return make(run, (line, done) => { run("sh", [line]); done(null); });
}

test("a service's name reaches systemctl as one argument, and what the desktop needs is refused", async () => {
  const ran = [];
  const rpc = controlService(async (command, args) => { ran.push([command, ...args]); return "inactive"; });
  assert.deepEqual(await rpc.controlService({ name: "syncer@home.service", action: "stop" }), { name: "syncer@home.service", action: "stop", active: "inactive" });
  assert.deepEqual(ran[0], ["systemctl", "--user", "stop", "--", "syncer@home.service"]);
  ran.length = 0;
  for (const name of ["a.service; echo no", "$(id).service", "--now.service", "../a.service", "a.timer", ""]) await assert.rejects(rpc.controlService({ name, action: "stop" }), { code: "INVALID_COMMAND_INPUT" }, name);
  for (const name of ["dbus-broker.service", "wayland-wm@wayfire.service", "appmage-desktop-shell.service", "systemd-tmpfiles-setup.service"]) await assert.rejects(rpc.controlService({ name, action: "restart" }), { code: "SERVICE_NEEDED" }, name);
  assert.deepEqual(ran, []);
  await assert.rejects(controlService(async () => { throw new Error("Job failed"); }).controlService({ name: "a.service", action: "start" }), { code: "SERVICE_CONTROL_FAILED" });
});

test("changing a service asks the person first", () => {
  const rule = source.slice(0, source.indexOf("async controlService(")).split("@rpcMethod(").at(-1);
  assert.match(rule, /risk: "destructive"/u);
});
