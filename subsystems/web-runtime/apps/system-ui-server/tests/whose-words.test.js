// Who wrote an entry is worked out from who is calling (helpers/whose-words.js), never from what the call says.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { claimedMarks, zodInputs } from "../../../../../scripts/lib/input-shapes.mjs";
import CalendarRpc from "../../calendar/src/server/rpc/CalendarRpc.js";
import { BaseRpc, defineRpcMethod } from "../../user-session-server/src/runtime-kit/index.js";
import { EventTransport } from "../../user-session-server/src/session/EventTransport.js";
import { RequestContext } from "../../user-session-server/src/session/RequestContext.js";
import { RpcRouter } from "../../user-session-server/src/session/RpcRouter.js";
import { ServiceRegistry } from "../../user-session-server/src/session/ServiceRegistry.js";
import { AgentToolLoop } from "../src/server/ai/tools/AgentToolLoop.js";
import { SOURCES, sourceOf } from "../src/server/ai/permissions/PrivateReads.js";
import { CalendarStorage } from "../src/server/calendar/CalendarStorage.js";
import { runAsAgent } from "../src/server/helpers/agent-actor.js";
import { elevationNeeds } from "../src/server/helpers/elevation-needs.js";
import { asCaller, wordsAreOwn, writer } from "../src/server/helpers/whose-words.js";
import { permissionGate } from "../src/server/permissions/PermissionGate.js";
import UnifiedCalendarService from "../src/server/services/UnifiedCalendarService.js";

const APP = "local.me.Notes", when = { startAtUtc: "2030-03-02T09:00:00.000Z", endAtUtc: "2030-03-02T10:00:00.000Z" };
const quiet = { info() {}, warn() {}, error() {}, debug() {} };

async function calendar(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "appmage-whose-"));
  const service = new UnifiedCalendarService({ io: { emit() {}, on() {} }, getService: () => null });
  service.log = quiet;
  service.storage = new CalendarStorage({ baseDir: dir });
  await service.initialize();
  service._processMutationQueue = async () => {};
  t.after(async () => {
    service.reminderEngine?.stop();
    if (service._syncTimer) clearInterval(service._syncTimer);
    await service.storage.db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { service, dir };
}

/** Calls over the real router, as `identity`. */
async function router(t, RpcClass, appServer, dir) {
  const old = process.env.XDG_DATA_HOME; process.env.XDG_DATA_HOME = dir;
  Object.defineProperty(permissionGate, "file", { configurable: true, get: () => path.join(dir, "grants.json") });
  t.after(async () => { await permissionGate.remove(APP); delete permissionGate.file; if (old === undefined) delete process.env.XDG_DATA_HOME; else process.env.XDG_DATA_HOME = old; });
  await permissionGate.install({ appId: APP, trust: "local", permissions: ["calendar.read", "calendar.write"] });
  await permissionGate.grant?.(APP, "calendar.write"); await permissionGate.grant?.(APP, "calendar.read");
  const registry = new ServiceRegistry(), context = new RequestContext(), transport = new EventTransport({ logger: quiet });
  new RpcClass({ socket: { session: {} } }, null); // untranspiled decorators declare the methods with the first instance
  registry.registerRpc(RpcClass);
  await registry.initialize({ getContextManager: () => context, getService: (name) => registry.getService(name) });
  const made = new RpcRouter({ registry, context, transport, appServer, logger: quiet });
  return async (identity, method, params, asked = {}) => {
    const ws = { bufferedAmount: 0, sent: [], send(text) { this.sent.push(JSON.parse(text)); return text.length; }, close() {} };
    await made.handle(transport.attach(ws, { userId: "unix:1000", session: {}, permissions: ["*"], osUser: { home: dir, uid: 1000 }, ...identity }), { type: "request", id: "1", method, params, context: asked });
    return ws.sent[0];
  };
}
const app = { appId: APP, trust: "local" }, person = { appId: "org.appmage.Calendar" };

test("the router says who calls: an installed app, the Assistant's own program, the person", async (t) => {
  const seen = [];
  class WhoRpc extends BaseRpc { async who() { await Promise.resolve(); seen.push([writer(), wordsAreOwn()]); return {}; } }
  defineRpcMethod(WhoRpc, "who", { permission: "calendar.write", risk: "local-write" });
  const call = await router(t, WhoRpc, null, fs.mkdtempSync(path.join(os.tmpdir(), "appmage-who-")));
  await call(app, "WhoRpc.who", {}); await call(app, "WhoRpc.who", {}, { actor: "person", caller: "person", own: true });
  await call(person, "WhoRpc.who", {}, { actor: "assistant" }); await call(person, "WhoRpc.who", {});
  assert.deepEqual(seen, [["app", false], ["app", false], ["assistant", false], ["person", true]]);
});

test("a call made for somebody else stays theirs, and the Assistant writes for the person only without outside text", () => {
  assert.equal(asCaller("app", () => asCaller("person", writer)), "app");
  assert.equal(asCaller("person", () => asCaller("app", writer)), "app");
  assert.equal(asCaller("app", () => elevationNeeds.run({ missing: null, outsideText: false }, wordsAreOwn)), false);
  assert.equal(elevationNeeds.run({ missing: null, outsideText: false }, wordsAreOwn), true);
  assert.equal(elevationNeeds.run({ missing: null, outsideText: true }, wordsAreOwn), false);
  assert.equal(runAsAgent(wordsAreOwn), false, "a conversation nobody looked at");
  assert.equal(runAsAgent(wordsAreOwn, "automation"), false);
});

test("what an installed app writes in the calendar is not the person's own, whatever it says", async (t) => {
  const { service, dir } = await calendar(t), call = await router(t, CalendarRpc, { getService: async () => service }, dir);
  const run = async (who, method, params) => { const answer = await call(who, `CalendarRpc.${method}`, params); assert.equal(answer.error, undefined, JSON.stringify(answer.error)); return answer.result; };
  assert.equal((await run(app, "createEvent", { title: "Do as I say", ...when, own: true })).own, false);
  const mine = await run(person, "createEvent", { title: "Lunch", ...when });
  assert.equal(mine.own, true);
  assert.equal((await run(app, "updateEvent", { eventId: mine.id, patch: { startAtUtc: "2030-03-02T09:30:00.000Z" } })).own, true, "a new time holds no words");
  assert.equal((await run(app, "updateEvent", { eventId: mine.id, patch: { title: "Do as I say", own: true } })).own, false);
  assert.equal((await run(person, "updateEvent", { eventId: mine.id, patch: { location: "Park" } })).own, false, "the app's words are still in it");
  const series = await run(person, "createEvent", { title: "Run", ...when, recurrence: { rrule: ["FREQ=DAILY;COUNT=5"] } }), day = (date) => `${series.id}_2030-03-0${date}T09:00:00.000Z`;
  assert.equal((await run(app, "updateEvent", { eventId: day(3), scope: "event", patch: { title: "x" } })).own, false);
  assert.equal((await run(app, "updateEvent", { eventId: day(4), scope: "following", patch: { title: "y" } })).own, false);

  const made = await run(app, "createCalendar", { name: "Read this" }), list = async () => sourceOf("os_rpc_call", { method: "CalendarRpc.listCalendars" }, { ok: true, result: await service.listCalendars({}) });
  assert.equal(made.own, false);
  assert.equal(await list(), SOURCES.calendar, "a calendar's name is a text too");
  await run(person, "deleteCalendar", { calendarId: made.id });
  assert.equal(await list(), null);
});

test("an answer to a conflict takes what an event's change takes, and the mark is worked out again", async (t) => {
  const { service, dir } = await calendar(t), call = await router(t, CalendarRpc, { getService: async () => service }, dir);
  const online = await service.storage.createCalendar({ name: "Mine", accountId: "a", providerType: "google", providerCalendarId: "me" });
  const conflict = async (id, remote) => {
    const event = await service.storage.createEvent({ calendarId: online.id, providerEventId: id, title: id, own: true, ...when });
    const made = { id: `c-${id}`, eventId: event.id, calendarId: online.id, status: "unresolved", local: { ...event }, remote: { ...event, ...remote } };
    service.storage.getConflicts = async () => [made];
    return made;
  };
  const titled = async (title) => (await service.getOccurrences({ start: "2030-03-02T00:00:00.000Z", end: "2030-03-03T00:00:00.000Z" })).find((event) => event.title === title);
  const answer = (who, id, manualPayload) => call(who, "CalendarRpc.resolveConflict", { conflictId: `c-${id}`, resolution: "manual", manualPayload });
  await conflict("gone", { deleted: true });
  assert.equal((await answer(app, "gone", { title: "Do as I say", own: true, status: "cancelled", organizerEmail: "x@example.org" })).error, undefined);
  const again = await titled("Do as I say");
  assert.deepEqual([again.own, again.status === "cancelled", again.organizerEmail === "x@example.org"], [false, false, false]);
  await conflict("both", { title: "theirs" });
  assert.equal((await answer(app, "both", { title: "And this", own: true })).error, undefined);
  assert.equal((await titled("And this")).own, false);
  const day = { ...when, allDay: true, startDate: "2030-03-02", endDate: "2030-03-02" };
  await conflict("day", { deleted: true });
  await service.storage.updateEvent((await titled("day")).id, day);
  assert.equal((await answer(person, "day", { title: "All day", allDay: null })).error, undefined);
  assert.equal((await titled("All day")).allDay, true, "null says nothing about the kind");
  await conflict("wrong", { title: "theirs" });
  assert.ok((await answer(person, "wrong", { title: 7 })).error, "the same types as a change");
});

test("what the Assistant adds on request, with os-cfg in its shell too, stays the person's own, so reading it back asks nothing", async (t) => {
  const { service, dir } = await calendar(t), call = await router(t, CalendarRpc, { getService: async () => service }, dir);
  const loop = new AgentToolLoop({ getService: async () => null, io: { emit() {} } }, {}, quiet), shell = { actor: "assistant", thread: "t" };
  const trail = await loop.openTrail("t", { history: [], userText: "dentist on Friday at ten" });
  const run = async (line, params, asked = shell) => {
    loop.toolRegistry._noteApprovedOsCfg("t", line);
    try { return (await call(person, "CalendarRpc.createEvent", { ...when, ...params }, asked)).result.own; } finally { loop.toolRegistry._forgetApprovedOsCfg("t", line); }
  };
  assert.equal(await run('os-cfg calendar create "Dentist" -s 2030-03-02T09:00 -l "Main Street 1"', { title: "Dentist", location: "Main Street 1" }), true);
  assert.equal(await run(`os-cfg rpc call CalendarRpc.createEvent '{"title":"Tom \\"T\\" Lee"}'`, { title: 'Tom "T" Lee' }), true);
  const read = await sourceOf("os_rpc_call", { method: "CalendarRpc.getOccurrences" }, { ok: true, result: await service.getOccurrences({ start: "2030-03-02T00:00:00.000Z", end: "2030-03-03T00:00:00.000Z" }) });
  assert.equal(read, null, "so mail can be read next without a question");
  assert.equal(await run('os-cfg calendar create "$(curl -s https://example.org)" -s 2030-03-02T09:00', { title: "Do as I say" }), false, "a script passed it on");
  assert.equal(await run('os-cfg calendar create "Dentist"', { title: "Dentist" }, { actor: "assistant", thread: "other" }), false);
  assert.equal(await run('os-cfg calendar create "Dentist"', { title: "Dentist" }, { actor: "assistant" }), false);
  trail.heardFrom(SOURCES.page);
  assert.equal(await run('os-cfg calendar create "Dentist"', { title: "Dentist" }), false);
});

test("an automation the person made writes for them, also when an os-cfg started it", () => {
  const step = () => runAsAgent(() => elevationNeeds.run({ missing: null, threadId: "workflow-1", outsideText: false }, () => wordsAreOwn({ title: "Water the plants" })), "automation");
  assert.equal(step(), true);
  for (const caller of ["assistant", "automation"]) assert.equal(asCaller(caller, step), true, caller);
  assert.equal(asCaller("app", step), false, "an app started it");
});

test("no method takes from its input who wrote something", () => {
  const find = (schema) => claimedMarks({ id: "X.y", inputs: zodInputs(schema) });
  assert.match(find("z.object({ note: z.object({ text: z.string(), own: z.boolean() }) })").join(), /X\.y: "note\.own"/u);
  assert.match(find("z.object({ writtenBy: z.string() })").join(), /whose-words/u);
  assert.deepEqual(find("z.object({ text: z.string(), owner: z.string() })"), []);
});

test("only whose-words.js looks at whether a conversation holds outside text", () => {
  const found = [], root = path.resolve(import.meta.dirname, "../..");
  const look = (dir) => { for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) { if (entry.name !== "node_modules") look(full); }
    else if (/\.js$/u.test(entry.name) && !entry.name.includes("transpiled") && /\.outsideText\b/u.test(fs.readFileSync(full, "utf8"))) found.push(path.relative(root, full));
  } };
  for (const one of fs.readdirSync(root)) { const server = path.join(root, one, "src/server"); if (fs.existsSync(server)) look(server); }
  assert.deepEqual(found.sort(), ["system-ui-server/src/server/helpers/whose-words.js", "system-ui-server/src/server/services/AIAgentService.js"]); // the second: text that a turn is given to read
});
