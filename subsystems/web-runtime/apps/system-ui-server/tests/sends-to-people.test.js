// A change on this computer that also sends something to other people is judged as sending (ai/permissions/Sends.js):
// an event with people invited to it, on every route, in every profile and mode. The person's choice not to mail the
// guests counts only where the calendar then really tells them nothing.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { AgentToolLoop } from "../src/server/ai/tools/AgentToolLoop.js";
import { BUILT_IN_PROFILES } from "../src/server/ai/permissions/PermissionProfiles.js";
import { agentSourceSync } from "../../../../../scripts/lib/agent-catalogue-sources.mjs";

const quiet = { info() {}, warn() {}, error() {}, debug() {}, event() {} };
const contractsRoot = path.dirname(fileURLToPath(new URL("../../../../../project/agent-contracts/generated/catalogue.json", import.meta.url)));
const event = (id, attendees, calendarId = "online") => ({ id, calendarId, attendees });
const events = { alone: event("alone", []), mine: { id: "mine", calendarId: "online", attendees: [{ email: "me@example.org", isSelf: true }] },
  shared: event("shared", [{ email: "me@example.org", isSelf: true }, { email: "ana@example.org" }]), kept: event("kept", [{ email: "ana@example.org" }], "local"), quiet: event("quiet", [{ email: "ana@example.org" }], "quiet") };
const calendar = { getEvent: async (id) => { if (id === "broken") throw new Error("storage"); return events[id] ?? null; },
  // "online": an account that shows guests the event even without a mail; "quiet": one that then tells them nothing.
  reachesGuests: async ({ calendarId, notifyAttendees }) => { if (calendarId === "lost") throw new Error("storage"); return calendarId !== null && calendarId !== "local" && !(calendarId === "quiet" && notifyAttendees === "none"); } };
const newLoop = () => {
  const loop = new AgentToolLoop({ getService: async (name) => (name === "UnifiedCalendarService" ? calendar : null), io: { emit() {} } }, {}, quiet);
  loop.toolRegistry.discovery.contractsRoot = contractsRoot;
  return loop;
};
const loop = newLoop();
const scope = { threadId: "t", homeDir: "/home/u", extraRoots: new Set(), userText: "" };
const quote = (text) => `'${text.replaceAll("'", `'\\''`)}'`;
const line = (method, params) => ["run_shell_command", { command: `os-cfg rpc call ${method} ${quote(JSON.stringify(params))}` }];
const CALENDAR = "org.appmage.Calendar";
const command = (id, value) => [["os_semantic_ui", { kind: "command", id, target: { appId: CALENDAR }, value }],
  ["os_rpc_call", { method: "UiControllerRpc.executeSemantic", params: { target: { appId: CALENDAR }, operation: { kind: "command", id, value } } }],
  ["os_rpc_call", { method: "UiControllerRpc.runBatch", params: { surface: `app:${CALENDAR}`, steps: [{ action: "semantic", kind: "command", id, value }] } }],
  // A target may name no app at all, only the page or the window it is in.
  ...[{ controllerInstanceId: "c1" }, { windowInstanceId: "w1" }, { surface: `app:${CALENDAR}` }].flatMap((target) => [["os_semantic_ui", { kind: "command", id, target, value }],
    ["os_rpc_call", { method: "UiControllerRpc.executeSemantic", params: { target, operation: { kind: "command", id, value } } }],
    ["run_shell_command", { command: `os-cfg ui act ${quote(JSON.stringify(target))} command ${id} --value ${quote(JSON.stringify(value))}` }]])];
const rpc = (method, params) => [["os_rpc_call", { method, params }], line(method, params)];
const guests = [{ email: "ana@example.org" }];
const file = (more = "") => `BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nSUMMARY:Lunch\r\n${more}END:VEVENT\r\nEND:VCALENDAR`;

const SENDS = {
  "a new event with guests": [...rpc("CalendarRpc.createEvent", { calendarId: "online", title: "Lunch", location: "https://example.org/a", attendees: guests }), ...command("calendar.event.create", { title: "Lunch", start: "2026-12-24T12:00", end: "2026-12-24T13:00", attendees: guests })],
  "guests written as plain text": rpc("CalendarRpc.createEvent", { calendarId: "online", title: "Lunch", attendees: ["ana@example.org"] }),
  "guests deep in the input": rpc("CalendarRpc.createEvent", { calendarId: "online", title: "Lunch", conference: { a: { b: { c: { d: { e: { f: { g: { guests } } } } } } } } }),
  "guests added to an event": [...rpc("CalendarRpc.updateEvent", { eventId: "alone", patch: { attendees: guests } }), ...command("calendar.event.update", { eventId: "alone", attendees: guests })],
  "a change of an event that has guests": [...rpc("CalendarRpc.updateEvent", { eventId: "shared", patch: { location: "Cafe" } }), ...command("calendar.event.update", { eventId: "shared", location: "Cafe" }),
    ["run_shell_command", { command: "os-cfg calendar update shared --title Lunch" }], ["run_shell_command", { command: "os-cfg calendar update --title Lunch shared" }]],
  "all guests taken off": rpc("CalendarRpc.updateEvent", { eventId: "shared", patch: { attendees: [] } }),
  "an event nobody can find": rpc("CalendarRpc.updateEvent", { eventId: "gone", patch: { title: "x" } }), "an event that can't be read": rpc("CalendarRpc.updateEvent", { eventId: "broken", patch: { title: "x" } }),
  "no mail, but the guests still see it": [...rpc("CalendarRpc.createEvent", { calendarId: "online", title: "Lunch", attendees: guests, notifyAttendees: "none" }), ...rpc("CalendarRpc.updateEvent", { eventId: "shared", patch: { location: "Cafe" }, notifyAttendees: "none" })],
  "guests mailed by an account that can be quiet": [...rpc("CalendarRpc.updateEvent", { eventId: "quiet", patch: { location: "Cafe" } }), ...rpc("CalendarRpc.updateEvent", { eventId: "quiet", patch: { location: "Cafe" }, notifyAttendees: "all" }), ...command("calendar.event.update", { eventId: "quiet", location: "Cafe", notifyAttendees: "external_only" }), ["run_shell_command", { command: "os-cfg calendar update quiet --title Lunch" }]],
  "an event with guests moved to another calendar": command("calendar.event.update", { eventId: "kept", calendarId: "online", title: "x", notifyAttendees: "none" }),
  "a calendar that can't be read": rpc("CalendarRpc.createEvent", { calendarId: "lost", title: "Lunch", attendees: guests, notifyAttendees: "none" }),
  "a calendar file with guests": [...rpc("CalendarRpc.importIcs", { targetCalendarId: "online", icsContent: file("ATTENDEE;CN=Ana:mailto:ana@example.org\r\n") }), ...rpc("CalendarRpc.importIcs", { targetCalendarId: "online", icsContent: file("ATTEN\r\n DEE:mailto:ana@example.org\r\n") }), ...command("calendar.ics.import", { icsContent: file("attendee:mailto:ana@example.org\n") })],
};
const STAYS = {
  "a new event": [...rpc("CalendarRpc.createEvent", { title: "Lunch", attendees: [] }), ...rpc("CalendarRpc.createEvent", { title: "Lunch", attendees: null }), ...command("calendar.event.create", { title: "Lunch", start: "2026-12-24T12:00", end: "2026-12-24T13:00" }), ["run_shell_command", { command: "os-cfg calendar create Lunch --start 2026-12-24T12:00" }]],
  "a change of the person's own event": [...rpc("CalendarRpc.updateEvent", { eventId: "alone", patch: { location: "Cafe" } }), ...rpc("CalendarRpc.updateEvent", { eventId: "mine", patch: { title: "x" } }), ...command("calendar.event.update", { eventId: "mine", title: "x" }), ["run_shell_command", { command: "os-cfg calendar update alone --title Lunch" }]],
  "guests of an event kept on this computer": [...rpc("CalendarRpc.createEvent", { title: "Lunch", attendees: guests }), ...rpc("CalendarRpc.createEvent", { calendarId: "local", title: "Lunch", attendees: guests, notifyAttendees: "all" }), ...rpc("CalendarRpc.updateEvent", { eventId: "kept", patch: { location: "Cafe" } }), ...command("calendar.event.update", { eventId: "kept", location: "Cafe" }), ["run_shell_command", { command: "os-cfg calendar update kept --title Lunch" }]],
  "a file with guests, kept on this computer": rpc("CalendarRpc.importIcs", { icsContent: file("ATTENDEE:mailto:ana@example.org\r\n") }),
  "guests an account tells nothing": [...rpc("CalendarRpc.createEvent", { calendarId: "quiet", title: "Lunch", attendees: guests, notifyAttendees: "none" }), ...rpc("CalendarRpc.updateEvent", { eventId: "quiet", patch: { location: "Cafe" }, notifyAttendees: "none" }), ...command("calendar.event.update", { eventId: "quiet", location: "Cafe" })],
  "a calendar file": rpc("CalendarRpc.importIcs", { icsContent: file("DESCRIPTION:the ATTENDEE list\r\n") }),
  "a deeply nested input with nobody in it": rpc("CalendarRpc.createEvent", { title: "Lunch", conference: { a: { b: { c: { d: { e: { f: { g: { h: 1 } } } } } } } } }),
  "a mail draft": rpc("MailRpc.saveDraft", { to: ["ana@example.org"], subject: "s", body: "b" }),
};
const decide = async ([tool, args], profile, mode) => {
  loop.policyByThread.set("t", { mode, profile });
  return loop._decide(tool, args, scope, await loop._operationRisk(tool, args, scope)).decision;
};

test("what is sent to invited people is outward on every route, and never runs unasked", async () => {
  for (const [what, calls] of Object.entries(SENDS)) for (const call of calls) {
    const risk = await loop._operationRisk(...call, scope);
    assert.equal(risk?.risk, "outward", `${what}: ${JSON.stringify(call).slice(0, 160)}`);
    assert.equal(risk.everyday, undefined);
    for (const profile of BUILT_IN_PROFILES) for (const mode of ["assisted", "auto", "locked"]) assert.notEqual(await decide(call, profile, mode), "allow", `${what}, ${profile.id}, ${mode}: ${JSON.stringify(call).slice(0, 160)}`);
  }
});

test("a change nobody else is told of stays a change on this computer", async () => {
  for (const [what, calls] of Object.entries(STAYS)) for (const call of calls) assert.equal((await loop._operationRisk(...call, scope))?.risk, "local-write", `${what}: ${JSON.stringify(call).slice(0, 160)}`);
});

test("calendar --notify and --cal are judged and asked about the same in the os tool and in os-cfg", async () => {
  const { createCommandRegistry } = await import("../src/server/ai/commands/index.js");
  const registry = createCommandRegistry();
  const inOsTool = async (cmd) => { const out = await registry.resolve({ cmd }, {}); assert.ok(out.ops, `${cmd}: ${JSON.stringify(out.result)}`); return [out.ops[0].tool, out.ops[0].args]; };
  const judged = async (call) => {
    const asked = [];
    for (const profile of BUILT_IN_PROFILES) for (const mode of ["assisted", "auto", "locked"]) asked.push(await decide(call, profile, mode) !== "allow");
    return { risk: (await loop._operationRisk(...call, scope))?.risk, asked };
  };
  const expected = { "update alone --title x --notify all": "local-write", "update kept --title x --notify all": "local-write", "update quiet --title x --notify none": "local-write",
    "update quiet --title x --notify all": "outward", "update quiet --title x --notify external_only": "outward", "update quiet --title x": "outward", "update shared --title x --notify none": "outward",
    "update kept --title x --cal online": "outward", "update kept --title x -c online --notify none": "outward", "update quiet --notify none --title --notify": "local-write",
    "delete shared --notify all": "destructive", "delete shared --notify none": "destructive", "delete alone": "destructive" };
  for (const [line, risk] of Object.entries(expected)) {
    const typed = await judged(["run_shell_command", { command: `os-cfg calendar ${line}` }]), said = await judged(await inOsTool(`calendar ${line}`));
    assert.equal(said.risk, risk, `os calendar ${line}`);
    assert.equal(typed.risk, risk, `os-cfg calendar ${line}`);
    if (risk !== "local-write") assert.ok([...typed.asked, ...said.asked].every(Boolean), `${line} ran unasked`);
  }
  // What the shell still fills in, or os-cfg refuses, may move the event or tell the guests.
  for (const line of ["update kept --title $X", "update quiet --notify none --title $X", "update quiet --notify none --colour red", "update quiet --title x --notify none --notify all"]) assert.equal((await judged(["run_shell_command", { command: `os-cfg calendar ${line}` }])).risk, "outward", line);
});

test("every operation of the catalogue that takes people to invite is outward once it names one", async () => {
  const { INVITED_INPUT } = await import("../src/server/ai/permissions/Sends.js");
  const found = [];
  const paths = (schema, at = []) => Object.entries(schema?.properties || {}).flatMap(([name, item]) => [...(INVITED_INPUT.test(name) ? [[...at, name]] : []), ...paths(item, [...at, name])]);
  for (const app of agentSourceSync("apps").apps) for (const item of app.commands || []) for (const at of paths(item.inputSchema)) found.push([item, ["os_semantic_ui", { kind: "command", id: item.id, target: { appId: app.id }, value: at.reduceRight((value, key) => ({ [key]: value }), guests) }]]);
  for (const method of agentSourceSync("rpc").methods) for (const [, name] of String(method.schemaExpression || "").matchAll(/(\w+)\s*:/gu)) if (INVITED_INPUT.test(name)) found.push([method, ["os_rpc_call", { method: method.id, params: { calendarId: "online", eventId: "shared", patch: { [name]: guests } } }]]);
  // The os-cfg commands that change an event, by the methods the catalogue traced for them.
  const { entries } = JSON.parse(fs.readFileSync(path.join(contractsRoot, "catalogue.json"), "utf8"));
  const changing = entries.filter((entry) => entry.source === "command" && entry.calls?.includes("CalendarRpc.updateEvent"));
  assert.ok(changing.length);
  for (const entry of changing) found.push([entry, ["run_shell_command", { command: `os-cfg ${entry.id.slice(4)} shared --title Lunch` }]]);
  assert.ok(found.length >= 5, "the calendar's own are there");
  for (const [item, call] of found) if (item.risk !== "read") assert.notEqual((await loop._operationRisk(...call, scope))?.risk, "local-write", item.id);
});
