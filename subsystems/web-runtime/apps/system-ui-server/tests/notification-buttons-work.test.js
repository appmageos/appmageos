// Every button that our own code puts on a notification does what it says when the person presses it.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import OSNotificationService from "../src/server/services/OSNotificationService.js";
import { SENDER } from "../src/server/helpers/notification-sender.js";

const apps = fileURLToPath(new URL("../../", import.meta.url));
// Answers of a check that the Assistant reads; no notification holds them.
const NO_NOTIFICATION = new Set(["system-ui-server/src/server/helpers/availability.js"]);

/** A notification service whose services only write down what they were asked to do. */
function fixture(actions) {
  const ran = [];
  const service = Object.create(OSNotificationService.prototype);
  service.appServer = {
    io: { emit: (event, data) => ran.push(["emit", event, data]) },
    getService: async (name) => new Proxy({}, { get: (_, method) => {
      if (method === "then") return undefined;
      if (method === "boxManager") return { allowBoxDevice: async (...args) => { ran.push([name, "allowBoxDevice", ...args]); return { success: true }; } };
      return async (...args) => { ran.push([name, String(method), ...args]); return { success: true, windowInstanceId: "w1" }; };
    } }),
  };
  service.notifications = [{ id: "n1", from: SENDER.SYSTEM, persistent: true, actions }];
  return { service, ran };
}

async function buttonsInSource() {
  const found = new Map();
  for (const app of await readdir(apps, { withFileTypes: true })) {
    if (!app.isDirectory()) continue;
    const root = path.join(apps, app.name, "src/server");
    const files = await readdir(root, { recursive: true }).catch((error) => { if (error.code === "ENOENT") return []; throw error; });
    for (const file of files) {
      const name = path.join(app.name, "src/server", file);
      if (!file.endsWith(".js") || file.includes("commands/") || NO_NOTIFICATION.has(name)) continue;
      for (const [, rpc] of (await readFile(path.join(root, file), "utf8")).matchAll(/\{ id: (?:\$\{[^{}]*\}|[^{}])*?\blabel: (?:\$\{[^{}]*\}|[^{}])*?\brpc: "([A-Za-z]+Rpc\.[A-Za-z]+)"/gu)) found.set(rpc, name);
    }
  }
  return found;
}

test("every button our code puts on a notification runs", async () => {
  const buttons = await buttonsInSource();
  for (const known of ["VoipRpc.answerConsult", "VoipRpc.detachAgent", "VoipRpc.answerWithAgent", "FirewallRpc.openSettings", "MachinesComponentRpc.allowBoxDevice"]) assert.ok(buttons.has(known), `${known} was not found in the source`);
  const dead = [];
  for (const [rpc, file] of buttons) {
    const { service, ran } = fixture([{ id: "go", label: "Go", rpc, params: { callId: "c1", answer: "Yes", downloadId: "d1" } }]);
    const problem = await service.invokeAction("n1", "go", { byPerson: true }).then(() => null, (error) => error.message);
    if (problem || !ran.length) dead.push(`${rpc} (${file}): ${problem || "nothing ran"}`);
  }
  assert.deepEqual(dead, []);
});

const CALL = [
  { id: "answer-0", label: "Accept", rpc: "VoipRpc.answerConsult", params: { callId: "c1", answer: "Accept" } },
  { id: "take", label: "Take over", rpc: "VoipRpc.detachAgent", params: { callId: "c1" } },
  { id: "agent-answer", label: "Let agent answer", rpc: "VoipRpc.answerWithAgent", params: { callId: "c1" } },
];

test("the buttons of a call pass on the answer and take the call over", async () => {
  const { service, ran } = fixture(CALL);
  for (const { id } of CALL) await service.invokeAction("n1", id, { byPerson: true });
  assert.deepEqual(ran.filter(([name]) => name === "VoipService"), [["VoipService", "answerConsult", "c1", "Accept"], ["VoipService", "detachAgent", "c1"], ["VoipService", "answerWithAgent", "c1"]]);
});

test("nobody presses them for the person", async () => {
  const { service, ran } = fixture(CALL);
  for (const { id } of CALL) await assert.rejects(service.invokeAction("n1", id), { code: "HUMAN_ONLY" }, id);
  assert.deepEqual(ran, []);
});
