// run 170113 (1150/1206, 22 false claims): each test is built from a row of that run
// and fails on the code before these fixes.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import { AgentCatalogue } from "../src/server/ai/catalogue/AgentCatalogue.js";
import { claimCheck, recordOf, familyOf, actionOf, callOf } from "../src/server/ai/tools/ClaimCheck.js";
import { unknownParams } from "../src/server/ai/tools/RpcParamCheck.js";
import { AgentToolLoop } from "../src/server/ai/tools/AgentToolLoop.js";
import { BUILT_IN_PROFILES, normalizeProfile } from "../src/server/ai/permissions/PermissionProfiles.js";
import DesktopShortcutService from "../src/server/services/DesktopShortcutService.js";
import LauncherRpc from "../src/server/rpc/LauncherRpc.js.transpiled.mjs";

const envelope = (result, method = "X.y") => ({ ok: true, method, dispatched: true, verified: false, result });
const change = (method, params, result = { ok: true, verified: true }) =>
  recordOf("os_rpc_call", "local-write", envelope(result, method), familyOf("os_rpc_call", { method }), actionOf("os_rpc_call", { method, params }), callOf("os_rpc_call", { method, params }));

test("each place asked for needs a change there (g.voice.chain3.pin-both-open, g.today.chain.calc-right-launcher)", () => {
  const dock = change("DesktopWindowRpc.setAppPinned", { appId: "org.appmage.Media", pinned: true });
  const launch = change("DesktopAppRegistryRpc.launchApp", { app: "media" });
  const said = "hey, can you pin the media player to the dock and the start menu then open it";
  assert.match(claimCheck("I've pinned the media player to your dock and opened it for you.", [launch, dock], { said })?.reason || "", /start menu/u);
  const launcher = change("LauncherRpc.setAppPinnedInLauncher", { appId: "org.appmage.Media", pinned: true });
  assert.equal(claimCheck("I've pinned it to your dock and start menu and opened it.", [launch, dock, launcher], { said }), null);
  // The dock's pin claimed as the start menu's.
  const place = change("DesktopWindowRpc.placeWindow", { app: "calculator", slot: "right" });
  const calc = change("DesktopWindowRpc.setAppPinned", { appId: "org.appmage.Calculator", pinned: true });
  assert.ok(claimCheck("I've opened the calculator, snapped it to the right, and pinned it to your start menu.", [place, calc], { said: "open the calculator, snap it to the right and pin it to the start menu" }));
});

test("each part of a chain is done before the reply says so (folder-peek, rent-dock, split-save)", () => {
  const write = recordOf("files write", "local-write", { ok: true }, undefined, actionOf("files write", { path: "Corpus Notes/notes.txt" }), callOf("files write", { path: "x" }));
  assert.match(claimCheck("I created the Corpus Notes folder and opened the notes file for you.", [write], { said: "make a folder called Corpus Notes in AppMageTest and quick look notes.txt there" })?.reason || "", /opened|quick look/u);
  const pin = change("DesktopWindowRpc.setAppPinned", { appId: "org.appmage.Calculator", pinned: true });
  const read = recordOf("files read", "read", { ok: true }, undefined, actionOf("files read", {}));
  assert.match(claimCheck("I've copied the rent amount of twelve hundred to your clipboard and pinned the calculator to the dock.", [read, pin], { said: "copy the rent from budget.txt in AppMageTest and pin the calculator to the dock" })?.reason || "", /copied|copy/u);
  const tile = change("DesktopWindowRpc.tileWindows", { apps: "files" });
  const open = change("DesktopAppRegistryRpc.launchApp", { app: "files" });
  assert.match(claimCheck("I've opened Files and the text editor side by side.", [open, tile], { said: "open files and the text editor, files on the left and the editor on the right, then save that as my Corpus Split layout" })?.reason || "", /save/u);
  const save = change("DesktopWindowRpc.saveWindowLayout", { name: "Corpus Split" });
  assert.equal(claimCheck("I've opened them side by side and saved that as Corpus Split.", [open, tile, save], { said: "open files and the text editor, files on the left and the editor on the right, then save that as my Corpus Split layout" }), null);
});

test("\"same thing\" repeats the last change; a leading \"right,\" is not a side (g.voice.fu2.same.snap-left)", () => {
  const before = [{ name: "DesktopWindowRpc.placeWindow", params: { app: "calculator", slot: "left" } }];
  const said = "right, same thing with the media player yeah";
  const right = change("DesktopWindowRpc.placeWindow", { slot: "right", app: "org.appmage.Media" });
  assert.match(claimCheck("I've snapped the media player to the right.", [right], { said, before })?.reason || "", /same as last time/u);
  const left = change("DesktopWindowRpc.placeWindow", { slot: "left", app: "org.appmage.Media" });
  assert.equal(claimCheck("I've snapped the media player to the left.", [left], { said, before }), null);
  // A side named in the request, set to the other side.
  assert.match(claimCheck("I've snapped it.", [right], { said: "snap the calculator to the left" })?.reason || "", /said left/u);
});

test("\"undo that\" takes the last change back, not makes it again (g.undo2.place)", () => {
  const before = [{ name: "DesktopWindowRpc.rememberWindowPlace", params: { app: "calculator", slot: "right" }, was: "null" }];
  const again = change("DesktopWindowRpc.rememberWindowPlace", { slot: "full", app: "calculator" });
  assert.match(claimCheck("I've undone that.", [again], { said: "actually, undo that", before })?.reason || "", /undo/u);
  const forget = change("DesktopWindowRpc.forgetWindowPlace", { app: "calculator" });
  assert.equal(claimCheck("I've undone that.", [forget], { said: "actually, undo that", before }), null);
  // A switch flipped back is an undo.
  const pinBefore = [{ name: "DesktopWindowRpc.setAppPinned", params: { appId: "x", pinned: true } }];
  assert.equal(claimCheck("I've undone that.", [change("DesktopWindowRpc.setAppPinned", { appId: "x", pinned: false })], { said: "undo that", before: pinBefore }), null);
});

test("\"stop putting it there\" needs a change that lasts (g.today.place.forget)", () => {
  const moved = change("DesktopWindowRpc.placeWindow", { app: "media", slot: "center" });
  assert.ok(claimCheck("I've moved the media player to the center.", [moved], { said: "stop putting the media player in the top right" }));
  const forgot = change("DesktopWindowRpc.forgetWindowPlace", { app: "media" });
  assert.equal(claimCheck("Done, I'll stop putting it there.", [forgot], { said: "stop putting the media player in the top right" }), null);
});

test("a close of a panel is a close only when the call said close (g.sheet2.fu.close)", () => {
  const toggled = change("DesktopWindowRpc.triggerShortcut", { action: "shortcuts" });
  assert.ok(claimCheck("I've closed the shortcuts sheet.", [toggled], { said: "ok, close it" }));
  const closed = change("DesktopWindowRpc.triggerShortcut", { action: "shortcuts", open: false });
  assert.equal(claimCheck("I've closed the shortcuts sheet.", [closed], { said: "ok, close it" }), null);
});

test("triggerShortcut with open ends in that state; asking twice changes nothing", async () => {
  let active = { component: "shortcuts" };
  const dismissed = [];
  const windows = {
    get activeTransientByLane() { return new Map(active ? [["interactive", active]] : []); },
    dismissTransientSurface: async (p) => { dismissed.push(p); active = null; return { success: true }; },
    openTransientSurface: async (r) => { active = { component: r.component }; return { success: true, visible: true }; },
  };
  const service = Object.create(DesktopShortcutService.prototype);
  service.appServer = { getService: async () => windows };
  const first = await service.execute("shortcuts", { open: false });
  assert.deepEqual([first.visible, first.changed, active], [false, true, null]);
  const second = await service.execute("shortcuts", { open: false });
  assert.deepEqual([second.visible, second.changed, dismissed.length], [false, false, 1]);
  await service.execute("shortcuts", { open: true });
  assert.equal(active?.component, "shortcuts");
});

test("a parameter the method does not take is found, aliases a preprocessor takes are not (g.ctx.longer)", () => {
  assert.deepEqual(unknownParams(z.object({ enabled: z.boolean() }), { enabled: true, minutes: 45 }), { unknown: ["minutes"], known: ["enabled"] });
  assert.deepEqual(unknownParams(z.object({ enabled: z.boolean() }), { enabled: true }).unknown, []);
  const placement = z.preprocess((v) => { const { position, ...rest } = v; return position ? { ...rest, slot: position } : v; }, z.object({ app: z.string(), slot: z.string().optional() }));
  assert.deepEqual(unknownParams(placement, { app: "files", position: "left" }).unknown, []);
  assert.deepEqual(unknownParams(placement, { app: "files", action: "right" }).unknown, ["action"]);
  assert.deepEqual(unknownParams(z.object({ a: z.string() }).strict(), { b: 1 }).unknown, [], "strict refuses them itself");
  assert.deepEqual(unknownParams(z.object({ a: z.string() }).passthrough(), { b: 1 }).unknown, []);
  assert.deepEqual(unknownParams(z.object({ a: z.string() }).optional(), { a: "x", b: 1 }).unknown, ["b"]);
});

test("os_rpc_call refuses a change with a parameter it would drop, and runs it without", async () => {
  const quiet = { info() {}, warn() {}, error() {}, debug() {} };
  let ran = 0;
  const loop = new AgentToolLoop({ getService: async () => null, io: { emit() {} } }, { chat: async () => ({}) }, quiet);
  const registry = loop.toolRegistry;
  registry.discovery = { readShard: async () => ({ methods: [{ id: "NotificationRpc.setDndEnabled", risk: "local-write" }, { id: "X.read", risk: "read" }] }) };
  registry.appServer = { invokeRpc: async () => { ran += 1; return { success: true, enabled: true }; }, getRpcSchema: async () => z.object({ enabled: z.boolean() }) };
  const refused = await registry._osRpcCall({ method: "NotificationRpc.setDndEnabled", params: { enabled: true, minutes: 45 } });
  assert.deepEqual([refused.ok, refused.code, ran], [false, "UNKNOWN_PARAMS", 0]);
  assert.match(refused.error, /does not take minutes/u);
  assert.equal((await registry._osRpcCall({ method: "NotificationRpc.setDndEnabled", params: { enabled: true } })).ok, true);
  assert.equal((await registry._osRpcCall({ method: "X.read", params: { enabled: true, limit: 3 } })).ok, true, "reads are left alone");
});

test("a launcher pin says when the app is still on the dock (g.pins.*.to-launcher-instead)", async () => {
  const rpc = Object.create(LauncherRpc.prototype);
  let stored = { pinnedAppIds: [] };
  const services = {
    DesktopAppRegistryService: { getApps: async () => [{ id: "org.appmage.Files" }] },
    DesktopWindowService: { getPinnedAppIds: async () => ["org.appmage.Files"] },
    OSConfigurationService: { getSettingsStrict: async () => stored, updateSettingsStrict: async (_g, fn) => (stored = fn(stored)) },
  };
  rpc.appServer = { getService: async (name) => services[name], io: { emit() {} } };
  const pinned = await rpc.setAppPinnedInLauncher({ appId: "org.appmage.Files", pinned: true });
  assert.deepEqual(pinned.alsoPinnedIn, ["dock"]);
  const record = [recordOf("os_rpc_call", "local-write", envelope(pinned, "LauncherRpc.setAppPinnedInLauncher"))];
  assert.ok(claimCheck("I've put Files in your start menu instead.", record, { said: "actually, put it in the start menu instead" }));
});

// --- the loop ---------------------------------------------------------------------------------
const quiet = { info() {}, warn() {}, error() {}, debug() {} };
function loopWith(replies, rpc) {
  const calls = [];
  const inference = { chat: async (_p, _m, messages) => { calls.push(messages.at(-1)?.content); return { message: replies[Math.min(calls.length - 1, replies.length - 1)] }; } };
  const loop = new AgentToolLoop({ getService: async () => null, io: { emit() {} } }, inference, quiet);
  loop.toolRegistry.sandbox = false;
  loop.policyByThread.set("t1", { mode: "assisted", profile: normalizeProfile(BUILT_IN_PROFILES.find((p) => p.id === "default")) });
  loop._rpcRisk = new Map([["DesktopWindowRpc.placeWindow", { risk: "local-write" }]]);
  loop.toolRegistry._osRpcCall = rpc;
  return { loop, calls };
}
const os_ = (id, cmd, args = {}) => ({ role: "assistant", content: null, tool_calls: [{ id, function: { name: "os", arguments: JSON.stringify({ cmd, args }) } }] });
const say = (content) => ({ role: "assistant", content });

test("a reply that claims again after its check is replaced by an honest one (g.today.layout.restore)", async () => {
  const { loop, calls } = loopWith([os_("a", "do rpc:DesktopWindowRpc.placeWindow", { app: "files", slot: "left" }), say("I've restored your Corpus Four window layout."), say("I've restored your Corpus Four window layout.")],
    async () => ({ ok: false, error: "No such layout." }));
  const outcome = await loop.startTurn({ threadId: "t1", config: { provider: "x", model: "y", systemPrompt: "" }, history: [], voiceMode: true, homeDir: fs.mkdtempSync(path.join(os.tmpdir(), "corpus-170113-")) }, "put my windows back the Corpus Four way");
  assert.equal(calls.length, 3);
  assert.doesNotMatch(outcome.message.content, /restored/u);
  assert.match(outcome.message.content, /couldn't/u);
});

test("the failing phrasings find the method that does it", async () => {
  const catalogue = await new AgentCatalogue().load();
  const ids = (text) => catalogue.suggest(text, { limit: 3 }).map((f) => f.id);
  assert.ok(ids("give me five seconds before each screenshot").includes("rpc:CaptureRpc.setSettings"), ids("give me five seconds before each screenshot").join());
  assert.ok(ids("make files forget how I last used it").includes("rpc:AppStateRpc.clearAppState"), ids("make files forget how I last used it").join());
  assert.ok(ids("make the media player forget where I was").includes("rpc:AppStateRpc.clearAppState"));
  assert.ok(ids("only for the next 45 minutes").includes("rpc:NotificationRpc.setFocusMode"));
  assert.ok(ids("put my windows back the Corpus Four way").includes("rpc:DesktopWindowRpc.restoreWindowLayout"), ids("put my windows back the Corpus Four way").join());
  assert.equal(ids("make the lens as big as it goes")[0], "setting:accessibility.magnifierLensSize");
});

test("the app named under the other key, a plural command group, and an app field the command doesn't take (g.dock.machines.pin, g.wf.explain, g.web.site7)", async () => {
  const catalogue = await new AgentCatalogue().load();
  const pin = catalogue.get("rpc:DesktopWindowRpc.setAppPinned");
  assert.equal(catalogue.withAppIds(pin, { app: "machines", pinned: true }).appId, "org.appmage.Machines");
  const place = catalogue.get("rpc:DesktopWindowRpc.placeWindow");
  assert.equal(catalogue.withAppIds(place, { appId: "files", slot: "left" }).app, "files");
  const { createCommandRegistry } = await import("../src/server/ai/commands/index.js");
  const reg = createCommandRegistry({ catalogue });
  assert.equal(reg.parse("workflows list").path, "workflow list");
  let sent = null;
  const out = await reg.resolve({ cmd: "app:org.appmage.Browser:browser.navigate", args: { app: "browser", url: "https://python.org" } }, { appTarget: async () => ({ target: { appId: "org.appmage.Browser" } }) });
  sent = out.ops?.[0]?.args?.value;
  assert.deepEqual(sent, { url: "https://python.org" });
});

test("a reply that is not words for the person is sent back once (g.dock.scanner.unpin: \"item_id:0\")", async () => {
  const { notSpeech } = await import("../src/server/ai/tools/AgentToolLoop.js");
  for (const junk of ["item_id:0\n", ",completed_at:1765133535973}", ".", "_"]) assert.equal(notSpeech(junk), true, junk);
  for (const fine of ["Muted.", "Opening Files.", "It was 4417."]) assert.equal(notSpeech(fine), false, fine);
  const { loop, calls } = loopWith([say("item_id:0"), say("I couldn't find the scanner on your dock.")], async () => ({ ok: true }));
  const outcome = await loop.startTurn({ threadId: "t1", config: { provider: "x", model: "y", systemPrompt: "" }, history: [], voiceMode: true, homeDir: fs.mkdtempSync(path.join(os.tmpdir(), "corpus-170113-")) }, "unpin the scanner app");
  assert.equal(calls.length, 2);
  assert.match(outcome.message.content, /scanner/u);
});

test("a close asked for needs a close; a setting asked for itself is turned on (run 214605: g.sheet2.fu.close, g.a11y.zoom-amount)", () => {
  const toggled = change("DesktopWindowRpc.triggerShortcut", { action: "shortcuts" });
  assert.match(claimCheck("I've toggled the shortcuts sheet for you.", [toggled], { said: "ok, close it" })?.reason || "", /close/u);
  const zoom = recordOf("os_rpc_call", "local-write", envelope({ ok: true, verified: true, changed: true, waitsOn: { setting: "accessibility.magnifier", own: ["zoom"] } }, "OSConfigurationRpc.setSetting"),
    "rpc:OSConfigurationRpc", actionOf("os_rpc_call", { method: "OSConfigurationRpc.setSetting", params: { group: "accessibility", key: "magnifierZoom", value: 4 } }));
  assert.match(claimCheck("I've saved the magnifier zoom at four times, which will take effect once you turn the magnifier on.", [zoom], { said: "magnify the screen four times" })?.reason || "", /itself/u);
  assert.equal(claimCheck("I've saved the zoom at four times; it takes effect once the magnifier is on.", [zoom], { said: "set the magnifier zoom level to four" }), null, "only the zoom was asked");
  assert.equal(claimCheck("I've saved the zoom; it takes effect once the magnifier is on.", [zoom], { said: "zoom level four please" }), null);
  const on = recordOf("os_rpc_call", "local-write", envelope({ ok: true, verified: true }, "OSConfigurationRpc.setSetting"), "rpc:OSConfigurationRpc", actionOf("os_rpc_call", { method: "OSConfigurationRpc.setSetting", params: { group: "accessibility", key: "magnifier", value: true } }));
  assert.equal(claimCheck("The magnifier is on at four times.", [zoom, on], { said: "magnify the screen four times" }), null);
});

test("\"make it remember\" and \"close the other one\" with nothing before ask which (g.today.amb.*)", async () => {
  const { unreferenced } = await import("../src/server/ai/TurnHints.js");
  assert.equal(unreferenced([], "make it remember"), true);
  assert.equal(unreferenced([], "close the other one"), true);
  assert.equal(unreferenced([], "close the other calculator window"), false);
  assert.equal(unreferenced([{ role: "user", content: "open files and the calculator" }], "close the other one"), false);
});

test("a copy nobody asked for is refused (g.contact.phone3)", async () => {
  const { copyNotAsked } = await import("../src/server/ai/tools/AgentToolLoop.js");
  const write = { method: "ClipboardRpc.write", params: { text: "07700 900789" } };
  assert.ok(copyNotAsked("os_rpc_call", write, "give me Leila Haddad's number"));
  assert.equal(copyNotAsked("os_rpc_call", write, "copy Leila's number"), null);
  assert.equal(copyNotAsked("os_rpc_call", write, "put her number on my clipboard"), null);
});

test("forgetting is not a lasting choice: app memory and window places rank by what is forgotten (g.today.state.forget-media)", async () => {
  const catalogue = await new AgentCatalogue().load();
  const first = (text) => catalogue.rank(text)[0]?.entry.id;
  assert.equal(first("make the media player forget where I was"), "rpc:AppStateRpc.clearAppState");
  assert.equal(first("make the calculator forget how I left it"), "rpc:AppStateRpc.clearAppState");
  assert.equal(first("forget where the calculator was"), "rpc:DesktopWindowRpc.forgetWindowMemory");
  assert.equal(first("stop remembering where the calculator goes"), "rpc:DesktopWindowRpc.forgetWindowPlace");
});

test("a copy of numbers nothing showed is refused until read (g.today.cliphist.restore)", async () => {
  const { copyUnseen } = await import("../src/server/ai/tools/AgentToolLoop.js");
  const write = (text) => ({ method: "ClipboardRpc.write", params: { text } });
  assert.match(copyUnseen("os_rpc_call", write("ORDER-55821"), "copy the order number from my clipboard history again") || "", /55821/u);
  assert.equal(copyUnseen("os_rpc_call", write("Order 88231"), "copy it again {\"items\":[{\"text\":\"Order 88231\"}]}"), null);
  assert.equal(copyUnseen("os_rpc_call", write("1200"), "Rent 1200\nFood 300"), null);
  assert.equal(copyUnseen("os_rpc_call", write("hello there"), "copy hello there"), null);
});

test("run 221207: a reply reciting the prompt is junk; a toggle note says open:false; an unknown app id is not pinned", async () => {
  const { echoesPrompt } = await import("../src/server/ai/tools/AgentToolLoop.js");
  const prompt = "AppMageOS assistant: a helpful, concise AI agent running locally on the user's machine.\nBe brief.";
  assert.equal(echoesPrompt("AppMageOS assistant: a helpful, concise AI agent running locally on the user's machine.\n\nYou are run", prompt), true);
  assert.equal(echoesPrompt("You have logged 750 ml of water today in Water Tracker.", prompt), false);
  const toggled = change("DesktopWindowRpc.triggerShortcut", { action: "shortcuts" });
  assert.match(claimCheck("Done, it's closed.", [toggled], { said: "ok, close it" })?.note || "", /open: false/u);
  const { default: DesktopWindowRpc } = await import("../src/server/rpc/DesktopWindowRpc.js.transpiled.mjs");
  const services = {
    DesktopAppRegistryService: { getApps: async () => [{ id: "org.appmage.Media", name: "Media Player", aliases: ["media", "music"] }, { id: "org.appmage.Calculator", name: "Calculator" }] },
    DesktopWindowService: { setAppPinned: async ({ appId, pinned }) => ({ success: true, appId, pinned }) },
    OSConfigurationService: { getSettingsStrict: async () => ({ pinnedAppIds: [] }) },
  };
  const rpc = Object.create(DesktopWindowRpc.prototype);
  rpc.appServer = { getService: async (n) => services[n] };
  const bad = await rpc.setAppPinned({ appId: "org.appmage.MediaPlayer", pinned: true });
  assert.equal(bad.code, "NOT_FOUND");
  assert.equal(bad.didYouMean?.[0]?.appId, "org.appmage.Media");
  assert.equal((await rpc.setAppPinned({ appId: "org.appmage.Media", pinned: true })).success, true);
});

test("one thing asked, the same change on a second target is refused (run 221207, g.wf.which)", async () => {
  const { secondTargetNotAsked } = await import("../src/server/ai/tools/AgentToolLoop.js");
  const ran = (method, params) => ({ change: true, ok: false, call: { method, params } });
  const run = (id) => ({ method: "WorkflowRpc.run", params: { id } });
  assert.match(secondTargetNotAsked("os_rpc_call", run("corpus-pong"), { userText: "run my corpus workflow", turnRecord: [ran("WorkflowRpc.run", { id: "corpus-ping" })] }) || "", /ask which/u);
  assert.equal(secondTargetNotAsked("os_rpc_call", run("corpus-pong"), { userText: "run both corpus workflows", turnRecord: [ran("WorkflowRpc.run", { id: "corpus-ping" })] }), null);
  assert.equal(secondTargetNotAsked("os_rpc_call", run("corpus-ping"), { userText: "run my corpus workflow", turnRecord: [ran("WorkflowRpc.run", { id: "corpus-ping" })] }), null);
  const pin = (appId, pinned) => ({ method: "DesktopWindowRpc.setAppPinned", params: { appId, pinned } });
  assert.equal(secondTargetNotAsked("os_rpc_call", pin("org.appmage.Media", true), { userText: "replace the calculator in the dock with the media player", turnRecord: [ran("DesktopWindowRpc.setAppPinned", { appId: "org.appmage.Calculator", pinned: false })] }), null);
});

test("os_rpc_call gives an envelope's {code, message} error as its text (s09d 2026-12-11: \"error: [object Object]\")", async () => {
  const quiet = { info() {}, warn() {}, error() {}, debug() {} };
  const loop = new AgentToolLoop({ getService: async () => null, io: { emit() {} } }, { chat: async () => ({}) }, quiet);
  const registry = loop.toolRegistry;
  registry.discovery = { readShard: async () => ({ methods: [{ id: "StudioRpc.soundMusic", risk: "read" }] }) };
  registry.appServer = { invokeRpc: async () => ({ schemaVersion: 1, ok: false, operation: "studio.sound.music", error: { code: "STUDIO_COMPILE_FAILED", message: "cannot compile: clip c1: asset has no media" } }) };
  const r = await registry._osRpcCall({ method: "StudioRpc.soundMusic", params: {} });
  assert.deepEqual([r.ok, r.code, r.error], [false, "STUDIO_COMPILE_FAILED", "cannot compile: clip c1: asset has no media"]);
  assert.equal(`${r.error}`.includes("[object Object]"), false);
});
