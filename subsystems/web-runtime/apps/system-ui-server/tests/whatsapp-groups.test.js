// Group members in the WhatsApp bridge. WhatsApp is a stand-in library: nothing leaves the test.
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { WhatsAppBridgeServer } from "../../whatsapp-bridge/src/bridge-server.js";

const GROUP = "120363000000000001@g.us", ANN = "15550001111@s.whatsapp.net", BEN = "15550002222@s.whatsapp.net";
const settle = () => new Promise((r) => { setTimeout(r, 20); });

async function withBridge(run) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "wa-groups-"));
  const wa = { sockets: [], asked: [], ended: 0, versions: 0, stateReads: 0, credsSaved: 0, scheduled: 0, resyncs: 0, refuse: null };
  const server = new WhatsAppBridgeServer({ accountId: "t", socketPath: path.join(dir, "s.sock"), stateDir: dir, isTest: true });
  const { engine } = server;
  await engine.init(true);
  const answer = (name, value) => async (...args) => { wa.asked.push([name, ...args]); if (wa.refuse) throw new Error(wa.refuse); return value(...args); };
  engine.baileysModule = {
    DisconnectReason: { loggedOut: 401 }, Browsers: {}, downloadMediaMessage: async () => {},
    fetchLatestBaileysVersion: async () => { wa.versions += 1; return null; },
    useMultiFileAuthState: async () => { wa.stateReads += 1; return { state: { creds: { me: "kept" }, keys: {} }, saveCreds: async () => { wa.credsSaved += 1; } }; },
    makeWASocket: (config) => {
      const ev = new EventEmitter(); ev.process = () => {}; ev.setMaxListeners(100);
      const socket = {
        config, ev, user: { id: "15559990000:7@s.whatsapp.net", lid: "999:7@lid" }, end: () => { wa.ended += 1; }, fetchBlocklist: async () => [],
        groupFetchAllParticipating: async () => ({}),
        groupMetadata: answer("groupMetadata", () => ({ id: GROUP, subject: "Trip", participants: [
          { id: "999@lid", phoneNumber: "15559990000@s.whatsapp.net", admin: "superadmin" }, { id: ANN, admin: null }, { id: "777@lid", admin: "admin" }] })),
        groupParticipantsUpdate: answer("groupParticipantsUpdate", (_jid, people) => wa.answer || people.map((jid) => ({ jid, status: jid === BEN ? "403" : "200" }))),
        groupLeave: answer("groupLeave", () => undefined)
      };
      wa.sockets.push(socket);
      return socket;
    }
  };
  const schedule = engine._scheduleReconnect.bind(engine), resync = engine.requestFullResync.bind(engine);
  engine._scheduleReconnect = () => { wa.scheduled += 1; return schedule(); };
  engine.requestFullResync = () => { wa.resyncs += 1; return resync(); };
  const ask = async (method, params) => {
    let line = null;
    await server._handleRpcRequest({ write: (text) => { line = JSON.parse(text); } }, { id: 1, method, params });
    return line;
  };
  const open = async () => { wa.sockets.at(-1).ev.emit("connection.update", { connection: "open" }); await settle(); };
  try { await run({ wa, engine, ask, open }); } finally {
    await engine.disconnect(); clearTimeout(engine._resyncWatchdog); await settle();
    await rm(dir, { recursive: true, force: true });
  }
}

test("without a connection each group call fails; none says that it worked", () => withBridge(async ({ wa, engine, ask, open }) => {
  const calls = [["groupMembers", { jid: GROUP }], ["groupLeave", { jid: GROUP }], ["groupParticipantsUpdate", { jid: GROUP, participants: [ANN], action: "add" }]];
  for (const call of calls) assert.match((await ask(...call)).error, /not connected/u, call[0]);
  void engine.connect(); await settle(); // a socket is there, but not open yet
  for (const call of calls) assert.match((await ask(...call)).error, /not connected/u, call[0]);
  assert.equal(wa.asked.length, 0);
  await open();
  wa.refuse = "forbidden";
  for (const call of calls) assert.equal((await ask(...call)).error, "forbidden", call[0]);
}));

test("the members come with their role, number and which one is this account", () => withBridge(async ({ wa, engine, ask, open }) => {
  void engine.connect(); await settle(); await open();
  engine._lidToPn.set("777@lid", BEN); engine._contactsStore.set(ANN, { id: ANN, notify: "Ann" });
  const { result } = await ask("groupMembers", { jid: GROUP });
  assert.deepEqual(result, { id: GROUP, subject: "Trip", members: [
    { id: "999@lid", phone: "+15559990000", name: null, admin: true, isSelf: true },
    { id: ANN, phone: "+15550001111", name: "Ann", admin: false, isSelf: false },
    { id: "777@lid", phone: "+15550002222", name: null, admin: true, isSelf: false }] });
  assert.deepEqual((await ask("groupParticipantsUpdate", { jid: GROUP, participants: [ANN, BEN], action: "add" })).result.map((r) => r.status), ["200", "403"]);
  wa.answer = [{ jid: "777@lid", status: "403", content: { attrs: {} } }, { jid: "888@lid", status: "200", content: { attrs: { phone_number: ANN } } }];
  assert.deepEqual((await ask("groupParticipantsUpdate", { jid: GROUP, participants: [ANN, BEN], action: "add" })).result,
    [{ jid: "777@lid", status: "403", also: [BEN] }, { jid: "888@lid", status: "200", also: [ANN] }]);
  assert.deepEqual((await ask("groupLeave", { jid: GROUP })).result, { success: true });
  assert.deepEqual(wa.asked.at(-1), ["groupLeave", GROUP]);
}));

// A session of an account: signed in, the connection breaks, a full resync asked for by the person.
async function session(withGroups) {
  let seen;
  await withBridge(async ({ wa, engine, ask, open }) => {
    const states = []; engine.on("connection-state", (s) => states.push(s.status));
    const groups = async () => {
      if (!withGroups) return;
      for (const refuse of [null, "forbidden"]) {
        wa.refuse = refuse;
        await ask("groupMembers", { jid: GROUP }); await ask("groupLeave", { jid: GROUP });
        for (const action of ["add", "remove"]) await ask("groupParticipantsUpdate", { jid: GROUP, participants: [ANN], action });
      }
      wa.refuse = null; await settle();
    };
    await groups();
    void ask("connect"); await settle(); await groups(); await open(); await groups();
    wa.sockets.at(-1).ev.emit("connection.update", { connection: "close", lastDisconnect: { error: { output: { statusCode: 428 } } } });
    await settle(); await groups();
    const waiting = Boolean(engine._reconnectTimer), attempt = engine._reconnectAttempt;
    await ask("setNetwork", { online: false }); await groups(); await ask("setNetwork", { online: true }); await settle(); await open(); await groups();
    await ask("requestFullResync"); await settle(); await open(); await groups();
    if (withGroups) assert.ok(wa.asked.length >= 24, "the group calls were made");
    seen = { connections: wa.sockets.length, ended: wa.ended, reconnects: wa.scheduled, waiting, attempt, resyncs: wa.resyncs, versions: wa.versions, stateReads: wa.stateReads,
      credsSaved: wa.credsSaved, creds: engine.authState.creds, user: engine.user, states, history: engine.historySync.state, configs: wa.sockets.map((s) => Object.keys(s.config).sort()) };
  });
  return seen;
}

test("group calls change nothing about connecting: same connections, reconnects, resyncs and sign-in", async () => {
  const before = await session(false), after = await session(true);
  assert.deepEqual([before.connections, before.reconnects, before.resyncs], [3, 1, 1]);
  assert.deepEqual(after, before);
});
