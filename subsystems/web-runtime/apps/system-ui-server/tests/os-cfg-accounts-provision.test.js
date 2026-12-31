// The real `os-cfg accounts provision` against a fake session socket: what a stand-in call can't show is that the
// command itself goes on after a refusal, because its ordinary call ends the program on every error.
import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";

const OS_CFG = new URL("../src/bin/os-cfg.js", import.meta.url).pathname;
const BUN = spawnSync("sh", ["-c", "command -v bun"], { encoding: "utf8" }).stdout.trim();
const UID = String(process.getuid());

function frame(value) {
  const body = Buffer.from(JSON.stringify(value)), head = Buffer.alloc(4);
  head.writeUInt32BE(body.length);
  return Buffer.concat([head, body]);
}

/** Runs the command with `plan`; `answer(method, params)` returns the result or throws an error with a code. */
async function provision(t, plan, answer) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "os-cfg-provision-")), calls = [];
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.mkdir(path.join(root, UID));
  await fs.writeFile(path.join(root, "plan.json"), JSON.stringify(plan));
  const server = net.createServer((socket) => {
    let pending = Buffer.alloc(0);
    socket.on("error", () => {});
    socket.on("data", (chunk) => {
      pending = Buffer.concat([pending, chunk]);
      while (pending.length >= 4 && pending.length >= 4 + pending.readUInt32BE(0)) {
        const end = 4 + pending.readUInt32BE(0), message = JSON.parse(pending.subarray(4, end).toString());
        pending = pending.subarray(end);
        if (message.type !== "request") continue;
        calls.push([message.method, message.params]);
        try { socket.write(frame({ v: 1, type: "result", id: message.id, result: answer(message.method, message.params) ?? null })); }
        catch (error) { socket.write(frame({ v: 1, type: "error", id: message.id, error: { code: error.code, message: error.message } })); }
      }
    });
  });
  await new Promise((done) => server.listen(path.join(root, UID, "transport.sock"), done));
  t.after(() => server.close());
  const child = spawn(BUN, [OS_CFG, "accounts", "provision", "--file", path.join(root, "plan.json"), "--json"],
    { env: { ...process.env, APPMAGE_SESSION_ROOT: root, APPMAGE_UID: UID, APPMAGE_ACTOR: "" }, stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "", stderr = "";
  child.stdout.on("data", (text) => { stdout += text; });
  child.stderr.on("data", (text) => { stderr += text; });
  const code = await new Promise((done) => child.on("close", done));
  return { code, stdout, stderr, saved: calls.filter(([method]) => /save/.test(method)) };
}

const PLAN = { assistant: { name: "Mia", autoReviewer: { provider: "p", model: "m" } }, settings: { dock: { size: 40 } } };
const refuse = (code) => { throw Object.assign(new Error(code), { code }); };

test("a setting that only the person chooses is reported as skipped, and the rest of the plan is still saved", { skip: !BUN && "bun not installed" }, async (t) => {
  const { code, stdout, stderr, saved } = await provision(t, PLAN, (method, params) => (params?.settings?.autoReviewer ? refuse("PAGE_ONLY") : {}));
  assert.equal(code, 0, stderr);
  assert.deepEqual(saved.map(([method, params]) => [method, Object.keys(params.settings)]), [
    ["AiAgentRpc.saveAgentSettings", ["name", "enabled", "routing"]], ["AiAgentRpc.saveAgentSettings", ["autoReviewer"]], ["OSConfigurationRpc.saveSettings", ["size"]]]);
  assert.deepEqual(JSON.parse(stdout).settings.map(({ name, keys, action }) => [name, keys, action]), [
    ["assistant", ["name", "enabled", "routing"], undefined], ["assistant", ["autoReviewer"], "skipped"], ["dock", ["size"], undefined]]);
});

test("any other error still ends the command with a message", { skip: !BUN && "bun not installed" }, async (t) => {
  const { code, stderr, saved } = await provision(t, PLAN, (method) => (method === "AiAgentRpc.saveAgentSettings" ? refuse("DISK_FULL") : {}));
  assert.equal(code, 1);
  assert.match(stderr, /Error communicating with the AppMageOS user runtime: .*DISK_FULL/);
  assert.equal(saved.length, 1);
});

test("a Cloud Drive that can't be made is reported, and the rest of the plan goes on", { skip: !BUN && "bun not installed" }, async (t) => {
  const plan = { ...PLAN, accounts: [{ provider: "backblaze-b2", label: "B2", credentials: { keyId: "k", applicationKey: "s", bucket: "b" }, cloudDrive: { label: "Drive" } }] };
  const { code, stdout, stderr, saved } = await provision(t, plan, (method) => (method === "AccountRpc.addAccount" ? { account: { id: "a1" } } : method === "AccountRpc.listAccounts" ? [] : method.startsWith("StorageRpc.") ? refuse("NO_ROOM") : {}));
  assert.equal(code, 0, stderr);
  assert.equal(JSON.parse(stdout).accounts[0].cloudDrive.action, "failed");
  assert.equal(saved.length, 3);
});
