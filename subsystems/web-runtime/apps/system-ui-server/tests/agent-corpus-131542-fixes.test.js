// 2026-12-07 corpus run 131542: misheard words and one-word requests found nothing
// or the wrong thing, an address to copy had no hint, "bigger" lost the request it followed, a
// clear-all ran for one notification, the conversation's model changed for background agents,
// a zoom was "done" with the magnifier off, a filled password was "signed in", a schema shown by
// name was sent wrapped in that name, and a window could not be named by what it shows.
import fs from "node:fs";
import test from "node:test";
import assert from "node:assert/strict";
import { AgentCatalogue } from "../src/server/ai/catalogue/AgentCatalogue.js";
import * as turnHints from "../src/server/ai/TurnHints.js";
import * as toolLoop from "../src/server/ai/tools/AgentToolLoop.js";
import { claimCheck, recordOf } from "../src/server/ai/tools/ClaimCheck.js";
import * as settingsSchema from "../src/server/helpers/os-config/SettingsSchema.js";
import { findAppWindow, windowAction } from "../src/server/desktop/WindowActions.js";
import { createCommandRegistry } from "../src/server/ai/commands/index.js";
import { VOICE_GRANTS } from "../src/server/ai/tools/AgentProfiles.js";
import * as agentSources from "../../../../../scripts/lib/agent-sources.mjs";

const catalogue = await new AgentCatalogue().load();
const top = (text) => catalogue.suggest(text, { limit: 4 }).map((f) => f.id);

test("misheard words, a one-word request and a thing to act on still find the right entry", () => {
  assert.ok(top("turn on do not disturbe").includes("rpc:NotificationRpc.setDndEnabled"), "disturbe");
  assert.equal(top("turn on the screen reeder")[0], "setting:accessibility.screenReader");
  assert.equal(top("screenshot")[0], "rpc:SystemRpc.captureScreenshot");
  assert.equal(top("can you copy 221B Baker Street for me")[0], "rpc:ClipboardRpc.write");
  // Names stay as said: a short or unknown word is not "corrected" into another.
  assert.equal(top("open openstreetmap in the browser")[0], "rpc:DesktopAppRegistryRpc.launchApp");
});

test("requests from the run rank their entry first", () => {
  assert.equal(top("what did I just copy?")[0], "rpc:ClipboardRpc.read");
  assert.equal(top("let background agents think harder, use high thinking")[0], "rpc:AiAgentRpc.setBackgroundModel");
  assert.equal(top("bring up the window where the march report is open")[0], "rpc:DesktopWindowRpc.windowAction");
  assert.equal(top("magnify the screen four times")[0], "setting:accessibility.magnifierZoom");
  assert.ok(top("make the screen colours normal again").includes("cmd:controls set"), "night light is a screen colour too");
});

test("'bigger' alone continues the request before it", () => {
  const history = [{ role: "user", content: "turn on the magnifier" }, { role: "assistant", content: "I've turned on the magnifier." }];
  const query = turnHints.hintQuery(history, "bigger");
  assert.match(query, /magnifier/u);
  assert.equal(top(query)[0], "setting:accessibility.magnifierZoom");
  assert.equal(turnHints.hintQuery(history, "make the text bigger"), "make the text bigger");
});

test("a clear-all is refused when the person named one thing", () => {
  const allNotAsked = (...a) => toolLoop.allNotAsked(...a);
  const clear = { method: "NotificationRpc.clearAll", params: {} };
  assert.match(allNotAsked("os_rpc_call", clear, "dismiss the backup complete notification"), /one notification/u);
  assert.equal(allNotAsked("os_rpc_call", clear, "clear my notifications"), null);
  assert.equal(allNotAsked("os_rpc_call", clear, "clear all of it"), null);
  assert.equal(allNotAsked("os_rpc_call", { method: "NotificationRpc.dismiss", params: { id: "9" } }, "dismiss the backup notification"), null);
});

test("a request about background agents never changes this conversation's model", () => {
  const ask = "let background agents think harder, use high thinking";
  assert.match(toolLoop.modelNotAsked("os_rpc_call", { method: "AiAgentRpc.setThreadModel", params: { thinkingLevel: "high" } }, ask), /setBackgroundModel/u);
  assert.equal(toolLoop.modelNotAsked("os_rpc_call", { method: "AiAgentRpc.setThreadModel", params: { thinkingLevel: "high" } }, "think harder in this chat"), null);
});

test("a setting that shows only while another is on is not done while that one is off", async () => {
  const schema = await settingsSchema.loadSettingsSchema();
  const zoom = settingsSchema.settingSpec(schema, "accessibility", "magnifierZoom");
  const waits = (...a) => settingsSchema.settingWaitsOn(...a);
  assert.match(waits(zoom, "accessibility", { magnifier: false }, schema), /accessibility\.magnifier\) is off/u);
  assert.equal(waits(zoom, "accessibility", { magnifier: true }, schema), null);
  const set = recordOf("os_rpc_call", "local-write", { ok: true, dispatched: true, verified: false, result: { ok: true, verified: true, changed: true, pending: waits(zoom, "accessibility", {}, schema) } });
  assert.ok(claimCheck("I've set the magnifier zoom to four times.", [set], { said: "magnify the screen four times" }));
  const on = recordOf("os_rpc_call", "local-write", { ok: true, dispatched: true, verified: false, result: { ok: true, verified: true, changed: true } });
  assert.equal(claimCheck("I've magnified the screen four times.", [set, on], { said: "magnify the screen four times" }), null);
});

test("a password filled into a form not sent is not a sign-in, whatever ran after it unconfirmed", () => {
  const fill = { ...recordOf("secret_fill", "outward", { ok: true, pending: "the form is not sent" }), family: "secrets" };
  const shell = recordOf("run_shell_command", "local-write", { success: true });
  const focus = recordOf("os_rpc_call", "local-write", { ok: true, dispatched: true, result: { ok: true, verified: true, changed: false } });
  assert.ok(claimCheck("I've filled your password and signed you in.", [fill, shell, focus], { said: "sign me in" }));
  const click = recordOf("os_semantic_ui", "local-write", { ok: true, verified: true });
  assert.equal(claimCheck("I've signed you in.", [fill, click], { said: "sign me in" }), null);
});

test("a window is found by what its title shows, but never closed that way", async () => {
  const windows = [{ id: "a", appId: "org.appmage.TextEditor", title: "report.md — Editor" }, { id: "b", appId: "org.appmage.Files", title: "Files" }];
  assert.equal(findAppWindow(windows, "report.md", { byTitle: true })?.id, "a");
  assert.equal(findAppWindow(windows, "report.md"), null);
  const sent = [];
  const live = { listWindows: async () => windows.map((w) => ({ ...w, active: sent.some((s) => s.id === w.id) })), performWindowAction: async (p) => { sent.push(p); } };
  const focused = await windowAction(live, { app: "report.md", action: "focus" }, { settleMs: 0, sleep: async () => {} });
  assert.equal(focused.ok, true);
  assert.equal((await windowAction(live, { app: "report.md", action: "close" }, { settleMs: 0 })).code, "NO_WINDOW");
});

test("a schema written as a name is shown as what that name is", () => {
  const namedSchema = (...a) => agentSources.namedSchema(...a);
  const source = "const patch = z.object({ showCursor: z.boolean().optional(), // shown in captures\n delay: z.number() }).strict();\nexport default 1;";
  assert.equal(namedSchema("patch", source), "z.object({ showCursor: z.boolean().optional(), delay: z.number() }).strict()");
  assert.equal(namedSchema("z.any()", source), "z.any()");
  assert.match(String(catalogue.get("rpc:CaptureRpc.setSettings").schema), /showCursor: z\.boolean/u);
});

test("a command that runs the Assistant's own tool offers no lookalike on a call", async () => {
  const registry = createCommandRegistry({ catalogue });
  const refused = (await registry.resolve({ cmd: "secrets generate example" }, { grants: VOICE_GRANTS })).result;
  assert.equal(refused.code, "NOT_GRANTED");
  assert.equal(refused.instead, undefined, JSON.stringify(refused.instead));
});

test("setting values carry the words people use, in the catalogue", () => {
  assert.match(catalogue.get("setting:accessibility.colorFilter").description, /grayscale-inverted \(inverted black and white\)/u);
  assert.match(catalogue.get("setting:accessibility.liveCaptionsSource").description, /microphone \(people in the room/u);
});

test("a schema named inside another one is written out: the Assistant sees the fields, not a name of our code", async () => {
  const { expandedSchema } = await import("../../../../../scripts/lib/input-shapes.mjs");
  const file = {
    patch: "z.object({ title: z.string(), when: zone })", zone: "z.string().max(64)", LIMIT: "20",
  };
  const constants = (name) => (file[name] ? { expression: file[name], constants } : null);
  assert.equal(expandedSchema("z.object({ id: z.string().max(LIMIT), patch: patch.optional(), zone })", constants),
    "z.object({ id: z.string().max(LIMIT), patch: z.object({ title: z.string(), when: z.string().max(64) }).optional(), zone: z.string().max(64) })");
  assert.equal(expandedSchema("z.object({ patch: z.string() })", constants), "z.object({ patch: z.string() })", "a field's own name is not a schema");
  const methods = JSON.parse(fs.readFileSync(new URL("../../../../../project/agent-contracts/generated/catalogue.json", import.meta.url), "utf8")).sources.rpc.methods;
  for (const id of ["CalendarRpc.updateEvent", "CalendarRpc.createEvent"]) assert.match(methods.find((method) => method.id === id).schemaExpression, /attendees/u, id);
});
