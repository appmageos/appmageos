// The way of a refusal: Root1's D-Bus error -> the session agent's answer -> the RPC answer -> the sentence on the page.
// D-Bus carries the error's name apart from its text (tests/root1/test_error_names.py; the agent: refusal_tests in main.rs).
import test from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import Root1ClientService from "../src/server/services/Root1ClientService.js";
import HomedUserService, { resetFailure } from "../src/server/services/HomedUserService.js";
import SubsystemService from "../src/server/services/SubsystemService.js";
import { diskProtectionError } from "../src/server/rpc/DiskProtectionRpc.js.transpiled.mjs";
import { errorEnvelope } from "../../user-session-server/src/shared/protocol.js";
import { accountRefusalText } from "../../settings/src/client/components/panels/helpers/accountRefusal.js";

const SAID = "This computer needs at least one administrator who can sign in. Make another person an administrator first. Nothing was changed.";

/** A session agent that gives this answer; undefined: it hangs up without one. */
async function agent(t, answer) {
  const folder = await mkdtemp(`${tmpdir()}/agent-`), path = `${folder}/agent.sock`;
  const server = net.createServer((socket) => socket.once("data", () => socket.end(answer === undefined ? "" : `${JSON.stringify(answer)}\n`)));
  await new Promise((resolve) => server.listen(path, resolve));
  const before = process.env.APPMAGE_SESSION_AGENT_SOCKET;
  process.env.APPMAGE_SESSION_AGENT_SOCKET = path;
  t.after(async () => {
    if (before === undefined) delete process.env.APPMAGE_SESSION_AGENT_SOCKET; else process.env.APPMAGE_SESSION_AGENT_SOCKET = before;
    server.close(); await rm(folder, { recursive: true, force: true });
  });
}

function homed() {
  const root = Object.create(Root1ClientService.prototype);
  return Object.assign(Object.create(HomedUserService.prototype), { appServer: { getService: async () => root } });
}

const onPage = async (change) => errorEnvelope("1", await change.then(() => assert.fail("not refused"), (error) => error)).error;

test("a refusal of root is told in the person's language", async (t) => {
  await agent(t, { ok: false, result: null, error: SAID, code: "LastAdministrator" });
  const error = await onPage(homed().updatePrivileges("dee", false));
  assert.equal(error.code, "LAST_ADMINISTRATOR");
  const tamil = JSON.parse(await readFile(new URL("../src/client/i18n/ta.json", import.meta.url), "utf8"));
  const text = accountRefusalText({ t: (key) => tamil[key] ?? key }, error);
  assert.match(text, /[\u0B80-\u0BFF]/u);
});

test("no answer means not confirmed", async (t) => {
  await agent(t, { ok: false, result: null, error: "Did not receive a reply.", code: "NoReply" });
  assert.equal((await onPage(homed().updatePrivileges("dee", true))).code, "CHANGE_NOT_CONFIRMED");
  await agent(t, undefined);
  assert.equal((await onPage(homed().updatePrivileges("dee", true))).code, "CHANGE_NOT_CONFIRMED", "the agent ended meanwhile");
  assert.equal(resetFailure({ type: "org.freedesktop.DBus.Error.NoReply" }).code, "CHANGE_NOT_CONFIRMED");
});

test("an agent of an older version sends no code: its text is shown, and a name inside a text means nothing", async (t) => {
  await agent(t, { ok: false, result: null, error: "refused: org.appmage.Root1.Error.LastAdministrator" });
  const error = await onPage(homed().updatePrivileges("dee", false));
  assert.notEqual(error.code, "LAST_ADMINISTRATOR");
  assert.match(error.message, /^User operation failed: refused/u);
  assert.equal(accountRefusalText({ t: (key) => key }, error), "");
});

test("system parts and the drive's protection know root's reason too", async (t) => {
  await agent(t, { ok: false, result: null, error: "Nothing was changed.", code: "Busy" });
  await assert.rejects(Object.create(SubsystemService.prototype).run(["disable", "x"]), { type: "org.appmage.Root1.Error.Busy" });
  await assert.rejects(Object.create(Root1ClientService.prototype).run(["x"]).catch((error) => { throw diskProtectionError(error); }), { code: "Busy" });
});

test("a process the computer needs: the page gets a code", async (t) => {
  if (process.getuid() === 0) return t.skip("root's own processes take another way");
  await agent(t, { ok: false, result: null, error: "It was not stopped.", code: "NeededByComputer" });
  const { default: SystemRpc } = await import("../src/server/rpc/SystemRpc.js.transpiled.mjs");
  const services = { OSElevationService: { verifyElevationToken: () => true }, SubsystemService: Object.create(SubsystemService.prototype) };
  const system = Object.assign(Object.create(SystemRpc.prototype), { appServer: { getService: async (name) => services[name] } });
  Object.defineProperty(system, "log", { value: { info() {} } });
  const { readdirSync, statSync } = await import("node:fs");
  const other = Number(readdirSync("/proc").find((name) => /^[1-9]\d*$/u.test(name) && name !== "1" && statSync(`/proc/${name}`).uid === 0));
  if (!other) return t.skip("no process of another account here");
  assert.equal((await system.killProcess({ pid: other, signal: 15, expectedKey: `${other}:1` }, {})).code, "NEEDED_BY_COMPUTER");
});

test("automatic login: the page learns why root refused", async (t) => {
  const { default: SystemRpc } = await import("../src/server/rpc/SystemRpc.js.transpiled.mjs");
  const services = { OSElevationService: { verifyElevationToken: () => true }, Root1ClientService: Object.create(Root1ClientService.prototype) };
  const system = Object.assign(Object.create(SystemRpc.prototype), { appServer: { getService: async (name) => services[name] } });
  for (const [reason, code] of [["AutologinNeedsPassword", "AUTOLOGIN_NEEDS_PASSWORD"], ["AutologinNotAllowed", "AUTOLOGIN_NOT_ALLOWED"]]) {
    await agent(t, { ok: false, result: null, error: "Root's words.", code: reason });
    assert.equal((await onPage(system.enableAutologin({ username: "dee" }, {}))).code, code);
  }
});

test("a system part in use: the page learns which programs use it", async (t) => {
  await agent(t, { ok: false, result: null, code: "InUse", error: "This part of the system is still used by: files, my tool. Close them and try again. Nothing was changed." });
  const error = await onPage(Object.create(SubsystemService.prototype).run(["disable", "x"]));
  assert.deepEqual([error.code, error.details], ["SYSTEM_PART_IN_USE", { programs: "files, my tool" }]);
});

test("an extension that was not removed says why in the person's language, never in root's words", async (t) => {
  const used = "This part of the system is still used by: files. Close them and try again. Nothing was changed.";
  for (const [code, key] of [["InUse", "This part of the system is still used by: {programs}. Close them and try again."],
    ["UseUnknown", "This computer could not check whether something still uses this part of the system. Restart the computer and try again."],
    ["UninstallFailed", "This part of the system could not be removed."]]) {
    await agent(t, { ok: false, result: null, code, error: code === "InUse" ? used : "/usr/lib/x: exit 1" });
    for (const language of ["es", "ar", "ta", "hi"]) {
      const words = JSON.parse(await readFile(new URL(`../src/client/i18n/${language}.json`, import.meta.url), "utf8"))[key];
      assert.ok(words && words !== key, `${language}: ${key}`);
      const ended = Promise.withResolvers(), task = {};
      const services = { TaskRunnerService: { createTask: () => task, updateTask() { ended.resolve(); }, broadcastTasks() {} },
        OSConfigurationService: { getSettings: async () => ({ language }) } };
      const service = Object.assign(Object.create(SubsystemService.prototype), { appServer: { getService: async (name) => services[name] }, validate: async () => {} });
      Object.defineProperty(service, "log", { value: { warn() {}, error() {}, info() {} } });
      await service.uninstall("demo");
      await ended.promise;
      const plain = (text) => text.replace(/[\u2066-\u2069]/gu, "");
      assert.deepEqual([task.status, plain(task.error), plain(task.message)], ["failed", ...Array(2).fill(words.replace("{programs}", "files"))], language);
    }
  }
});

test("no server code looks for a reason of root in an error's text", async () => {
  const src = new URL("../src/server/", import.meta.url);
  const found = [];
  for (const name of await readdir(src, { recursive: true })) {
    if (!name.endsWith(".js")) continue;
    for (const line of (await readFile(new URL(name, src), "utf8")).split("\n")) {
      if (/NotAuthorized|Root1\\?\.Error/u.test(line) && /\bmessage\b|\btext\b/u.test(line) && /\.(?:test|exec|match|includes)\(/u.test(line)) found.push(`${name}: ${line.trim()}`);
    }
  }
  assert.deepEqual(found, []);
});
