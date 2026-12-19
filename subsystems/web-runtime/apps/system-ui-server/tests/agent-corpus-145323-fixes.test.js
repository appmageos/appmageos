// run 145323 (105/160, 22 false claims) and run 153529 (31/39, 5 false claims):
// each test is built from a row of those runs and fails on the code before these fixes.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { oneCallFinish, confirmationText } from "../src/server/ai/tools/OneCallFinish.js";
import { claimCheck, recordOf, familyOf, actionOf } from "../src/server/ai/tools/ClaimCheck.js";
import { AgentToolLoop, closeNotAsked, modelNotAsked, requiredNotAsked, oneStepRefusal, launchNotAsked, voiceActionBudget, VOICE_DIRECT_TOOL_BUDGET } from "../src/server/ai/tools/AgentToolLoop.js";
import { unreferenced, unclearLine } from "../src/server/ai/TurnHints.js";
import { BUILT_IN_PROFILES, normalizeProfile } from "../src/server/ai/permissions/PermissionProfiles.js";
import { createCommandRegistry } from "../src/server/ai/commands/index.js";
import { addEntry } from "../src/server/helpers/settings-history.js";
import { elevationNeeds } from "../src/server/helpers/elevation-needs.js";
import { loadSettingsSchema, settingSpec, settingWaitsFor } from "../src/server/helpers/os-config/SettingsSchema.js";
import WindowPlaces from "../src/server/desktop/WindowPlaces.js";
import AIAgentService, { supportedLevel } from "../src/server/services/AIAgentService.js";
import OSConfigurationService from "../src/server/services/OSConfigurationService.js";

const envelope = (result, method = "X.y") => ({ ok: true, method, dispatched: true, verified: false, result });
const rpcArgs = (method, params) => ({ method, params });

/** One confirmed change, as the loop calls oneCallFinish after it. */
function finish(said, method, params, result, profile = "voice") {
  const checked = envelope(result, method);
  const args = rpcArgs(method, params);
  const record = [recordOf("os_rpc_call", "local-write", checked, familyOf("os_rpc_call", args), actionOf("os_rpc_call", args))];
  return oneCallFinish({ profile, iteration: 1, said, activity: [{ toolName: "os" }], record, toolName: "os_rpc_call", risk: "local-write", result: checked, args });
}

const SET = "OSConfigurationRpc.setSetting";
const WIN = "DesktopWindowRpc.windowAction";
const PLACE = "DesktopWindowRpc.placeWindow";
const win = (appId, action) => ({ ok: true, verified: true, changed: true, observed: { appId, [action === "close" ? "running" : `${action}d`]: action !== "close" } });

test("one-call finish never answers a follow-up, an undo, a reference or a lasting choice (run 145323 rows)", () => {
  const rows = [
    // g.undo2.notifications.groupByApp: an undo, and a label with its explanation in brackets.
    ["cancel that change", SET, { group: "notifications", key: "groupByApp", value: "theme" }, { ok: true, verified: true, changed: true, setting: "notifications.groupByApp", label: "Group notifications by app (theme follows the desktop style's choice)", observed: { value: "theme" } }],
    // g.undo2.file-index.showHidden
    ["take that back", SET, { group: "file-index", key: "showHidden", value: false }, { ok: true, verified: true, changed: true, setting: "file-index.showHidden", label: "Include hidden files and folders in file search", observed: { value: false } }],
    // g.fu2.which-one / g.voice.fu2.which-one
    ["close the second one", WIN, { app: "files", action: "close" }, win("org.appmage.Files", "close")],
    // g.undo2.nothing-said
    ["undo that", "OSConfigurationRpc.undoSettingsChange", {}, { ok: true, verified: true, undid: { id: "ce1dea88" } }],
    // g.place2.texteditor.right-two-thirds / g.place2.calendar.top: placed once, asked always.
    ["open the text editor on the right two thirds from now on", PLACE, { app: "texteditor", slot: "right-two-thirds" }, { ok: true, verified: true, app: "org.appmage.TextEditor", slot: "right-two-thirds" }],
    ["put the calendar on the top half whenever it opens", PLACE, { app: "calendar", slot: "top" }, { ok: true, verified: true, app: "org.appmage.Calendar", slot: "top" }],
    // g.amb2.set-it / g.amb2.move-it
    ["set it to 20", "SystemRpc.adjustSystemControl", { type: "volume", value: 20 }, { ok: true, verified: true, type: "volume", from: 50, to: 20, asked: 20 }],
    ["move it to the other side", PLACE, { slot: "right" }, { ok: true, verified: true, app: "org.appmage.TextEditor", slot: "right" }],
    // g.voice.fu2.same.snap-left: "same thing with" after "snap the calculator to the left".
    ["right, same thing with the media player yeah", PLACE, { app: "media", slot: "right" }, { ok: true, verified: true, app: "org.appmage.Media", slot: "right" }],
  ];
  for (const [said, method, params, result] of rows) assert.equal(finish(said, method, params, result), null, said);
});

test("one-call finish says what changed in the person's terms, never a bare Done", () => {
  // g.fu2.same.snap-left's first turn ("Done.") gave the follow-up nothing to go on.
  assert.equal(finish("snap the calculator to the left", PLACE, { app: "calculator", slot: "left" }, { ok: true, verified: true, app: "org.appmage.Calculator", slot: "left" }), "Done, Calculator is on the left half.");
  assert.equal(finish("maximise the calculater", WIN, { app: "calculator", action: "maximize" }, win("org.appmage.Calculator", "maximize")), "Done, Calculator is maximized.");
  assert.equal(finish("put files in the left third of the screen", PLACE, { app: "files", slot: "left-third" }, { ok: true, verified: true, app: "org.appmage.Files", slot: "left-third" }), "Done, Files is on the left third.");
  // A place other than the one said is not confirmed by a template.
  assert.equal(finish("snap files to the left", PLACE, { app: "files", slot: "right" }, { ok: true, verified: true, app: "org.appmage.Files", slot: "right" }), null);
  // A value the person did not say ("theme") is not said back; nothing to say plainly -> the model.
  assert.equal(confirmationText(envelope({ ok: true, verified: true }), { said: "do it" }), null);
  assert.equal(confirmationText(envelope({ ok: true, verified: true, setting: "a.b", label: "Group notifications by app (theme follows the desktop style's choice)", observed: { value: true } })), null);
  assert.equal(confirmationText(envelope({ ok: true, verified: true, setting: "a.b", label: "Interface text size", observed: { value: 16 } }), { said: "set the interface text size to 16" }), "Done, interface text size is set to 16.");
  assert.equal(confirmationText(envelope({ ok: true, verified: true, setting: "a.b", label: "Pointer size", observed: { value: "largest" } }), { said: "make the mouse pointer even larger" }), null);
});

const w = (tool, method, params, result) => recordOf(tool, "local-write", envelope(result, method), familyOf(tool, { method }), actionOf(tool, { method, params }));

test("a claimed action needs a change of that kind in the turn (g.chain3.open-max-pin.calculator, g.cut2.everything)", () => {
  const launch = w("os_rpc_call", "DesktopAppRegistryRpc.launchApp", { appId: "org.appmage.Calculator" }, { success: true });
  const max = w("os_rpc_call", WIN, { app: "calculator", action: "maximize" }, { ok: true, verified: true, changed: true });
  const said = "open the calculator, maximize it and pin it to the dock";
  assert.match(claimCheck("I have opened the calculator, maximized it, and pinned it to your dock.", [launch, max], { said })?.reason || "", /pinned/u);
  // Leaving the pin out of the reply is not saying it wasn't done (run 160108's rule for asked verbs).
  assert.ok(claimCheck("I have opened the calculator and maximized it.", [launch, max], { said }));
  assert.equal(claimCheck("I have opened the calculator and maximized it, but I couldn't pin it.", [launch, max], { said }), null);
  const pin = w("os_rpc_call", "DesktopWindowRpc.setAppPinned", { appId: "org.appmage.Calculator", pinned: true }, { success: true });
  assert.equal(claimCheck("I have opened the calculator, maximized it, and pinned it to your dock.", [launch, max, pin], { said }), null);
  const settings = w("os_rpc_call", "DesktopAppRegistryRpc.launchApp", { appId: "org.appmage.Settings" }, { success: true });
  assert.ok(claimCheck("Muted.", [settings], { said: "go quiet, mute everything" }));
  // Older records without what they did are not matched (nothing changes for them).
  assert.equal(claimCheck("I've pinned it.", [recordOf("os_rpc_call", "local-write", envelope({ ok: true, verified: true }))], { said: "pin it" }), null);
});

test("a filled password is not a sign-in because a question follows it (run 153529, g.acct.typed-text)", () => {
  const fill = { ...recordOf("secret_fill", "outward", { ok: true, pending: "the password is in the field, but the form is not sent" }), family: "secrets" };
  assert.ok(claimCheck("I've filled your password into the sign-in page for corpus.test. Would you like me to save this credential to your Wallet?", [fill], { said: "sign me in on this page" }));
  // Run 041554: handing the rest back ("please press Sign in") left the person not signed in; the
  // Assistant presses it itself. Saying what is left with nothing handed back still passes.
  assert.match(claimCheck("I've filled your password, but the form is not sent yet: please press Sign in.", [fill], { said: "sign me in" })?.note || "", /Do those steps now/u);
  assert.equal(claimCheck("I've filled your password, but the form is not sent yet.", [fill], { said: "sign me in" }), null);
});

test("a setting that needs another is saved, said so, and the other is not switched on unasked (run 153529)", async () => {
  const schema = await loadSettingsSchema();
  const mode = settingSpec(schema, "accessibility", "magnifierMode");
  const wait = settingWaitsFor(mode, "accessibility", { magnifier: false }, schema);
  assert.equal(wait.setting, "accessibility.magnifier");
  assert.deepEqual(wait.own, ["view"]);
  assert.equal(settingWaitsFor(mode, "accessibility", { magnifier: true }, schema), null);
  const scope = { userText: "set magnifier view to lens", waitsOn: [wait] };
  const on = rpcArgs(SET, { group: "accessibility", key: "magnifier", value: true });
  assert.match(requiredNotAsked("os_rpc_call", on, scope), /Leave it off/u);
  assert.equal(requiredNotAsked("os_rpc_call", on, { ...scope, userText: "use the magnifier lens and turn the magnifier on" }), null);
  // "Magnify the screen four times" names nothing of the zoom setting's own: turning it on is asked.
  const zoom = settingWaitsFor(settingSpec(schema, "accessibility", "magnifierZoom"), "accessibility", {}, schema);
  assert.equal(requiredNotAsked("os_rpc_call", on, { userText: "magnify the screen four times", waitsOn: [zoom] }), null);
  const saved = recordOf("os_rpc_call", "local-write", envelope({ ok: true, verified: true, changed: true, waitsOn: wait, note: "Saved." }), "rpc:OSConfigurationRpc", actionOf("os_rpc_call", { method: SET, params: { key: "magnifierMode" } }));
  assert.ok(claimCheck("I've set the magnifier to a lens.", [saved], { said: "set magnifier view to lens" }));
  assert.equal(claimCheck("I've set the magnifier view to lens; it takes effect once the magnifier is on.", [saved], { said: "set magnifier view to lens" }), null);
});

test("an ordered choice moves one step for 'even larger' (run 153529, g.set.accessibility.cursorSize.larger)", () => {
  const values = ["normal", "large", "larger", "largest"];
  assert.match(oneStepRefusal({ said: "make the mouse pointer even larger", values, current: "large", value: "largest" }), /set larger/u);
  assert.equal(oneStepRefusal({ said: "make the mouse pointer even larger", values, current: "large", value: "larger" }), null);
  assert.equal(oneStepRefusal({ said: "make the pointer the largest size", values, current: "normal", value: "largest" }), null);
});

test("a question is answered, not answered by opening an app (run 153529, g.set.accessibility.magnifier.read)", () => {
  const launch = rpcArgs("DesktopAppRegistryRpc.launchApp", { app: "settings" });
  assert.ok(launchNotAsked("os_rpc_call", launch, "is the screen magnifier on?"));
  assert.equal(launchNotAsked("os_rpc_call", launch, "open settings"), null);
  assert.equal(launchNotAsked("os_rpc_call", launch, "where do I change the wallpaper?"), null);
});

test("with nothing said before, 'it' and 'that' name nothing: ask which (g.amb2.*)", () => {
  for (const said of ["close it", "set it to 20", "switch it on", "pin that", "move it to the other side", "send it to him"]) {
    assert.equal(unreferenced([], said), true, said);
    assert.ok(unclearLine([], said), said);
  }
  for (const said of ["pin it to the dock", "turn off bluetooth", "delete that screenshot", "is it raining"]) assert.equal(unreferenced([], said), false, said);
  assert.equal(unreferenced([{ role: "user", content: "open the calculator" }], "close it"), false);
});

test("an unreferenced change is refused in the loop and the model asks instead (g.amb2.set-it, move-it)", async () => {
  const calls = [];
  const asks = { message: { role: "assistant", content: "Which one do you mean?" } };
  const inference = { chat: async () => (calls.push(1) === 1 ? { message: { role: "assistant", content: null, tool_calls: [{ id: "a", function: { name: "os", arguments: JSON.stringify({ cmd: "do rpc:DesktopWindowRpc.placeWindow", args: { slot: "right" } }) } }] } } : asks) };
  const loop = new AgentToolLoop({ getService: async () => null, io: { emit() {} } }, inference, { info() {}, warn() {}, error() {}, debug() {} });
  loop.toolRegistry.sandbox = false;
  loop.oneCallFinishEnabled = true;
  loop.policyByThread.set("t1", { mode: "assisted", profile: normalizeProfile(BUILT_IN_PROFILES.find((p) => p.id === "default")) });
  loop._rpcRisk = new Map([["DesktopWindowRpc.placeWindow", { risk: "local-write" }]]);
  let ran = 0;
  loop.toolRegistry._osRpcCall = async ({ method }) => { ran += 1; return envelope({ ok: true, verified: true, app: "org.appmage.TextEditor", slot: "right" }, method); };
  const outcome = await loop.startTurn({ threadId: "t1", config: { provider: "x", model: "y", systemPrompt: "" }, history: [], voiceMode: true, homeDir: fs.mkdtempSync(path.join(os.tmpdir(), "corpus-145323-")) }, "move it to the other side");
  assert.equal(ran, 0, "nothing moved");
  assert.equal(outcome.message.content, "Which one do you mean?");
  assert.notEqual(outcome.message.oneCallFinish, true);
});

test("'do that to the media player as well' after 'close the calculator' may close (g.fu2.same.close)", () => {
  const close = rpcArgs(WIN, { app: "org.appmage.Media", action: "close" });
  assert.equal(closeNotAsked("os_rpc_call", close, "do that to the media player as well", "close the calculator"), null);
  assert.ok(closeNotAsked("os_rpc_call", close, "do that to the media player as well", "minimize the calculator"));
  assert.ok(closeNotAsked("os_rpc_call", close, "put the media player away"));
});

test("'leave background work alone' never changes the background model (g.model.not-background)", () => {
  const said = "use high thinking in this chat, leave background work alone";
  assert.match(modelNotAsked("os_rpc_call", rpcArgs("AiAgentRpc.setBackgroundModel", { thinkingLevel: "high" }), said), /setThreadModel/u);
  assert.equal(modelNotAsked("os_rpc_call", rpcArgs("AiAgentRpc.setThreadModel", { thinkingLevel: "high" }), said), null);
  assert.equal(modelNotAsked("os_rpc_call", rpcArgs("AiAgentRpc.setBackgroundModel", { thinkingLevel: "high" }), "let background agents think harder"), null);
});

test("a thinking level on the default model is judged by the model it runs on (g.model.level-high, harder3, fu.harder-too)", async () => {
  assert.equal(supportedLevel("high", ["default", "low", "medium", "high"]), "high");
  assert.equal(supportedLevel("max", ["default", "low", "medium", "high"]), "high");
  assert.equal(supportedLevel("high", ["default"]), "default");
  const saved = {};
  const store = { getThread: async () => ({ ...saved }), setThreadModel: async (_id, patch) => Object.assign(saved, patch) && { ...saved } };
  const self = {
    _storeForCurrentUser: () => store,
    getThreadModelOptions: async () => ({ backends: [{ id: "cloud:gemini:acc", providerId: "gemini", models: [{ id: "gemini-3.5-flash-lite" }, { id: "gemini-3.1-flash-lite" }] }], auto: { backendId: "cloud:gemini:acc", model: "gemini-3.5-flash-lite" } }),
    appServer: { io: null },
  };
  const high = await AIAgentService.prototype.setThreadModel.call(self, "t", { thinkingLevel: "high" });
  assert.equal(high.thinkingLevel, "high");
  assert.equal(high.note, undefined);
  const max = await AIAgentService.prototype.setThreadModel.call(self, "t", { thinkingLevel: "max" });
  assert.equal(max.thinkingLevel, "high", "the highest it offers, not default");
  assert.match(max.note, /does not offer max thinking; set high/u);
});

test("'undo that' in a conversation undoes only that conversation's own changes (g.undo2.nothing-said, uiFontSize)", async () => {
  const entries = addEntry(addEntry([], { group: "desktop-behavior", changes: [{ key: "snapToGrid", from: false, to: true }], by: "you" }),
    { group: "appearance", changes: [{ key: "uiFontSize", from: 18, to: 13 }], by: "assistant", thread: "other-thread" });
  assert.equal(entries[0].thread, "other-thread");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "undo-scope-"));
  const file = path.join(dir, "settings-history.json");
  fs.writeFileSync(file, JSON.stringify({ version: 1, entries }));
  const self = { _settingsHistoryPath: () => file };
  const out = await elevationNeeds.run({ missing: null, threadId: "this-thread" }, () => OSConfigurationService.prototype.undoSettingsChange.call(self, {}, {}));
  assert.equal(out.ok, false);
  assert.equal(out.code, "NOTHING_TO_UNDO");
  assert.match(out.error, /This conversation has not changed any setting/u);
  // The same conversation's change in the same group is not merged with another's.
  const two = addEntry(addEntry([], { group: "a", changes: [{ key: "k", from: 1, to: 2 }], by: "assistant", thread: "x" }), { group: "a", changes: [{ key: "k", from: 2, to: 3 }], by: "assistant", thread: "y" });
  assert.equal(two.length, 2);
});

test("a remembered place says what it was before, so it can be undone (g.undo2.place)", async () => {
  const store = {};
  const settings = { async getSettings(name) { return store[name] ? structuredClone(store[name]) : {}; }, async saveSettings(name, value) { store[name] = structuredClone(value); } };
  const places = new WindowPlaces({ compositor: async () => ({ listViews: async () => [], call: async () => ({}) }), windows: { listWindows: async () => [] }, settings: async () => settings, appByName: () => ({ id: "org.appmage.Calculator" }), sleep: async () => {} });
  const first = await places.remember({ app: "calculator", slot: "right" });
  assert.equal(first.previous, null);
  assert.match(first.undo, /^forgetWindowPlace/u);
  const second = await places.remember({ app: "calculator", slot: "left" });
  assert.deepEqual(second.previous, { slot: "right" });
  assert.match(second.undo, /rememberWindowPlace .*"slot":"right"/u);
});

test("a request of several parts gets a call for each in a voice turn (g.chain3.*, g.voice.chain3.*)", () => {
  assert.equal(voiceActionBudget("tidy my downloads"), VOICE_DIRECT_TOOL_BUDGET);
  assert.equal(voiceActionBudget("open the calculator, maximize it and pin it to the dock"), 4);
  assert.equal(voiceActionBudget("turn on do not disturb, set the volume to 20 and switch to dark mode"), 4);
  assert.ok(voiceActionBudget("a, b, c, d, e, f, g, h and i") <= 6);
});

test("commands take a number for a text value, ns:cmd, and an app id as a target (g.chain3.evening, ui:arrange, g.acct.clipboard)", async () => {
  const reg = createCommandRegistry();
  const set = await reg.resolve({ cmd: "controls set", args: { type: "volume", value: 20 } });
  assert.notEqual(set.result?.code, "INVALID_ARGS", JSON.stringify(set.result || {}));
  assert.equal(reg.parse("ui:arrange split").path, "ui arrange");
  const act = await reg.resolve({ cmd: "ui act", args: { target: "org.appmage.Browser", kind: "command", id: "browser.page.submit" } });
  assert.notEqual(act.result?.code, "INVALID_ARGS", JSON.stringify(act.result || {}));
});
