// Stopping a WhatsApp bridge runs in the one turn in which every account's number is checked. One that never answered
// held up sending for all accounts until the next session start. Stand-in bridges only: a real process and real sockets, no WhatsApp.
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import WhatsAppBridgeManager from "../src/server/services/WhatsAppBridgeManager.js";
import { chatSendFailure } from "../src/server/chat/ChatOutbox.js";

// A bridge that takes every request and answers only what it is told to, and doesn't listen to SIGTERM either.
const BRIDGE = `
const net = require("node:net"), fs = require("node:fs"), at = (name) => process.argv[process.argv.indexOf(name) + 1];
process.on("SIGTERM", () => {});
setTimeout(() => process.exit(), 60_000); // also when the test ended without ending it
net.createServer((client) => {
  client.on("error", () => {});
  client.on("data", (chunk) => { for (const line of String(chunk).split("\\n").filter(Boolean)) {
    const { id, method, params } = JSON.parse(line);
    fs.appendFileSync(at("--socket") + ".asked", method + "\\n");
    if (at("--answers").split(",").includes(method)) client.write(JSON.stringify({ id, result: { providerMessageId: params?.messageId, status: "sent" } }) + "\\n");
  } });
}).listen(at("--socket"));
`;
const there = (file) => stat(file).then(() => true, () => false);
const alive = (child) => child.exitCode === null && child.signalCode === null;
const until = async (check, ms = 5000) => { for (const end = Date.now() + ms; !(await check());) { if (Date.now() > end) throw new Error("Waited in vain"); await new Promise((r) => setTimeout(r, 20)); } };

async function withBridges(answers, run) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "wa-stop-")), script = path.join(dir, "bridge-server.js"), children = {};
  await writeFile(script, BRIDGE); await writeFile(path.join(dir, "package.json"), '{"type":"commonjs"}');
  const saved = Object.keys(answers).map((id, i) => ({ id, providerId: "whatsapp", username: ["+12025550111", "+12025550122"][i], health: "connected" }));
  const users = { getAccount: (id) => saved.find((a) => a.id === id) || null, listAccounts: () => saved, setProviderIdentity: async () => {}, setConnection: async () => {}, removeAccount: async () => {} };
  const io = new EventEmitter(), manager = new WhatsAppBridgeManager({ isTestEnvironment: false, io, getService: async (name) => (name === "UserAccountService" ? users : null) });
  manager.getSocketPath = (id) => path.join(dir, `${id}.sock`); manager._accountStateDirs = () => []; manager._takeInChats = async () => {}; manager.stopMs = 300;
  try {
    for (const [id, methods] of Object.entries(answers)) {
      children[id] = spawn(process.execPath, [script, "--account", id, "--socket", manager.getSocketPath(id), "--answers", methods], { stdio: ["ignore", "ignore", "inherit"] });
      await until(() => there(manager.getSocketPath(id)));
      await manager.ensureBridge(id);
    }
    await run({ manager, children, users });
  } finally {
    for (const child of Object.values(children)) if (alive(child)) child.kill("SIGKILL");
    await manager.destroy();
    await rm(dir, { recursive: true, force: true });
  }
}

test("a bridge that never answers the stop is ended, its socket goes, and nothing brings it back", { timeout: 30_000 }, () => withBridges({ hangs: "" }, async ({ manager, children }) => {
  const socket = manager.getSocketPath("hangs");
  const stopping = manager.stopBridge("hangs"), again = manager.stopBridge("hangs");
  await assert.rejects(manager.ensureBridge("hangs"), /not connected/u, "not while it is being stopped");
  await Promise.all([stopping, again]);
  await until(() => !alive(children.hangs), 1000);
  assert.deepEqual([children.hangs.signalCode, await there(socket)], ["SIGKILL", false]);
}));

test("the other accounts go on while one is being stopped", { timeout: 30_000 }, () => withBridges({ hangs: "", works: "sendMessage" }, async ({ manager, users }) => {
  await manager._handleBridgeConnected("works", { phone: users.getAccount("works").username });
  // As when its number is linked anew: put aside inside the turn that every connection takes.
  manager._connectedTurn = manager._connectedTurn.then(() => manager._putAside("hangs")).catch(() => {});
  assert.equal((await manager.sendMessage("works", { messageId: "one" })).status, "sent");
  await manager._handleBridgeConnected("works", { phone: users.getAccount("works").username });
  assert.equal((await manager.sendMessage("works", { messageId: "two" })).status, "sent");
}));

test("a message the ended bridge had been given may have gone out: it is never sent again by itself", { timeout: 30_000 }, () => withBridges({ hangs: "" }, async ({ manager }) => {
  const sending = manager.sendMessage("hangs", { messageId: "one" }).then(() => null, (error) => error);
  await until(async () => /sendMessage/u.test(await readFile(`${manager.getSocketPath("hangs")}.asked`, "utf8").catch(() => "")));
  await manager.stopBridge("hangs");
  assert.equal(chatSendFailure(await sending).status, "uncertain");
  // One that comes after it was never handed over, and waits.
  manager._setAside.add("hangs");
  assert.equal(chatSendFailure(await manager.sendMessage("hangs", { messageId: "two" }).catch((error) => error)).status, "waiting");
}));

test("a bridge that dies by itself leaves nobody waiting for its answer", { timeout: 30_000 }, () => withBridges({ dies: "" }, async ({ manager, children }) => {
  const sending = manager.sendMessage("dies", { messageId: "one" }).then(() => null, (error) => error);
  await until(async () => /sendMessage/u.test(await readFile(`${manager.getSocketPath("dies")}.asked`, "utf8").catch(() => "")));
  children.dies.kill("SIGKILL");
  assert.equal(chatSendFailure(await sending).status, "uncertain");
}));

test("a bridge that is stopped while it starts doesn't stay behind", { timeout: 30_000 }, () => withBridges({}, async ({ manager }) => {
  // Stands in for the bridge program: it never opens its socket.
  manager.bridgeScript = path.join(path.dirname(manager.getSocketPath("slow")), "never-ready.cjs");
  await writeFile(manager.bridgeScript, "setTimeout(() => {}, 30_000);\n");
  const running = async () => {
    const lines = await Promise.all((await readdir("/proc")).filter((name) => /^\d+$/u.test(name)).map((pid) => readFile(`/proc/${pid}/cmdline`, "utf8").catch(() => "")));
    return lines.some((line) => line.includes(manager.getSocketPath("slow")));
  };
  const starting = manager.ensureBridge("slow").then(() => "started", () => "given up");
  await until(running);
  const at = Date.now();
  await manager.stopBridge("slow");
  assert.deepEqual([await starting, Date.now() - at < 5000], ["given up", true]);
  await until(async () => !(await running())); // the signal takes a moment
}));

test("an account removed while a socket left behind is tried doesn't get a new bridge", { timeout: 30_000 }, () => withBridges({}, async ({ manager }) => {
  const socket = manager.getSocketPath("gone"), started = `${socket}.started`;
  manager.bridgeScript = path.join(path.dirname(socket), "marks.cjs");
  await writeFile(manager.bridgeScript, `require("node:fs").writeFileSync(${JSON.stringify(started)}, ""); setTimeout(() => {}, 3000);\n`);
  await writeFile(socket, "");
  const starting = manager.ensureBridge("gone").then(() => "started", (error) => error.message);
  manager._locallyRemovedAccounts.add("gone");
  assert.match(await starting, /state: stopped/u);
  assert.equal(await there(started), false);
}));

test("after an unlinking the next link counts as a new one, also after a restart", async () => {
  const { WhatsAppBridgeEngine } = await import("../../whatsapp-bridge/src/bridge-server.js");
  const dir = await mkdtemp(path.join(os.tmpdir(), "wa-logout-"));
  try {
    const engine = Object.assign(Object.create(WhatsAppBridgeEngine.prototype), { stateDir: path.join(dir, "state"), newLink: true, _newLinkNoted: true, sock: null, emit() {} });
    await engine.logout();
    assert.deepEqual([engine.newLink, engine._newLinkNoted, await there(engine.stateDir)], [false, false, true]);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
