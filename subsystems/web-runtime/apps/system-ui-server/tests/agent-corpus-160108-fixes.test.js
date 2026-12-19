// run 160108 (85/103, 9 false claims; one-call finish still on for that run): each
// test is built from a row of that run and fails on the code before these fixes.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AgentCatalogue } from "../src/server/ai/catalogue/AgentCatalogue.js";
import { claimCheck, recordOf, familyOf, actionOf } from "../src/server/ai/tools/ClaimCheck.js";
import { AgentToolLoop, arrangeNotAsked, bestFitOf, bestFitUnused, ranId, summarizeResult } from "../src/server/ai/tools/AgentToolLoop.js";
import { hintQuery, lastResultsLine, sameLine, undoForLastChange } from "../src/server/ai/TurnHints.js";
import { BUILT_IN_PROFILES, normalizeProfile } from "../src/server/ai/permissions/PermissionProfiles.js";
import { createCommandRegistry } from "../src/server/ai/commands/index.js";
import { CONTROLS_CLI as controlsPack } from "../src/server/ai/commands/cli/controls.js";
import AppMageAccountService from "../src/server/services/AppMageAccountService.js";

const catalogue = await new AgentCatalogue().load();
const ids = (text) => catalogue.suggest(text, { limit: 3 }).map((f) => f.id);
const envelope = (result, method = "X.y") => ({ ok: true, method, dispatched: true, verified: false, result });
const change = (method, params, result) => recordOf("os_rpc_call", "local-write", envelope(result, method), familyOf("os_rpc_call", { method }), actionOf("os_rpc_call", { method, params }));
const read = (tool) => recordOf(tool, "read", { ok: true }, familyOf(tool), actionOf(tool, {}));

test("hints: heard words, a part's verb, mute = silence, two apps on two sides, undo, the screenshot toolbar", () => {
  // g.heard2.sheet: "key bored short cuts" is keyboard shortcuts.
  assert.ok(ids("show me the key bored short cuts").includes("rpc:DesktopWindowRpc.triggerShortcut"), ids("show me the key bored short cuts").join());
  // g.chain3.pin-both-open: "and the start menu" continues "pin".
  assert.ok(ids("pin the media player to the dock and the start menu, then open it").includes("rpc:LauncherRpc.setAppPinnedInLauncher"));
  // g.chain3.night: "mute my notifications" is do not disturb.
  assert.ok(ids("turn on night light, turn the volume down to 15 and mute my notifications").includes("rpc:NotificationRpc.setDndEnabled"));
  // g.chain3.side-by-side.*: one layout of two apps leads with tileWindows.
  assert.equal(ids("open files and the calculator, files on the left and the calculator on the right")[0], "rpc:DesktopWindowRpc.tileWindows");
  assert.equal(ids("open the text editor and files, the text editor on the left and files on the right")[0], "rpc:DesktopWindowRpc.tileWindows");
  assert.equal(ids("open files and the calculator")[0], "rpc:DesktopAppRegistryRpc.launchApp");
  // g.undo2.notifications.groupByApp
  assert.equal(ids("cancel that change")[0], "rpc:OSConfigurationRpc.undoSettingsChange");
  // g.cap2.region
  assert.equal(ids("let me pick part of the screen to screenshot")[0], "rpc:DesktopWindowRpc.triggerShortcut");
});

test("a lasting request is led by what keeps it, never marked as the one-time change (g.place2.*)", () => {
  for (const said of ["open the text editor on the right two thirds from now on", "put the calendar on the top half whenever it opens"]) {
    const found = catalogue.suggest(said, { limit: 3 });
    assert.equal(found[0].id, "rpc:DesktopWindowRpc.rememberWindowPlace", said);
    assert.ok(!found.some((f) => f.best), said);
  }
  assert.ok(!ids("use dark mode from now on").includes("rpc:DesktopWindowRpc.rememberWindowPlace"));
  assert.equal(ids("snap the calculator to the left")[0], "rpc:DesktopWindowRpc.placeWindow");
  assert.equal(ids("keep the calculator always on top")[0], "rpc:DesktopWindowRpc.placeWindow");
});

test("the claim check: a verb asked for and a lasting choice need a change of that kind", () => {
  const launch = change("DesktopAppRegistryRpc.launchApp", { app: "media" }, { success: true });
  // g.chain3.pin-both-open: opened only, "I've opened the media player for you."
  const said = "pin the media player to the dock and the start menu, then open it";
  assert.match(claimCheck("I've opened the media player for you.", [launch], { said })?.reason || "", /asked to pin/u);
  assert.equal(claimCheck("I've opened the media player, but I couldn't pin it.", [launch], { said }), null);
  const pinned = change("DesktopWindowRpc.setAppPinned", { appId: "org.appmage.Media", pinned: true }, { ok: true, verified: true });
  // Run 170113: pinned on the dock only and said both; the start menu needs its own pin.
  assert.match(claimCheck("I've pinned it and opened it.", [pinned, launch], { said })?.reason || "", /start menu/u);
  const inLauncher = change("LauncherRpc.setAppPinnedInLauncher", { appId: "org.appmage.Media", pinned: true }, { ok: true, verified: true });
  assert.equal(claimCheck("I've pinned it and opened it.", [pinned, inLauncher, launch], { said }), null);
  // g.place2.calendar.top / texteditor.right-two-thirds: placed once, asked from now on.
  const placed = change("DesktopWindowRpc.placeWindow", { app: "calendar", slot: "top" }, { ok: true, verified: true, app: "org.appmage.Calendar", slot: "top" });
  assert.match(claimCheck("I've set the calendar to open on the top half from now on.", [placed], { said: "put the calendar on the top half whenever it opens" })?.reason || "", /last/u);
  const kept = change("DesktopWindowRpc.rememberWindowPlace", { app: "calendar", slot: "top" }, { ok: true, verified: true });
  assert.equal(claimCheck("Done, the calendar opens on the top half from now on.", [kept], { said: "put the calendar on the top half whenever it opens" }), null);
  assert.equal(claimCheck("I've put it on top.", [placed], { said: "keep the calendar always on top" }), null);
  // A question is not a request to do it ("am I close to my AI limit?").
  assert.equal(claimCheck("You've used very little.", [launch], { said: "am I close to my limit?" }), null);
});

test("a clear best fit left unrun behind an answer gets one more look (g.bg.notify-read, g.heard2.quicklook, g.cap2.region)", () => {
  const block = "[Best fit: run it now with do <id>]\nrpc:AiAgentRpc.getNotifySettings [read] {} -- Where the Assistant's approvals go";
  assert.deepEqual(bestFitOf(block), { id: "rpc:AiAgentRpc.getNotifySettings", risk: "read" });
  assert.equal(bestFitOf("[May fit: run with do <id>]\nrpc:A.b [read]"), null);
  const notify = bestFitOf(block);
  assert.ok(bestFitUnused({ reply: "Approval requests appear right here in our chat.", said: "where do you send me approval requests?", bestFit: notify, ran: new Set(), record: [] }));
  assert.equal(bestFitUnused({ reply: "On your desktop.", said: "where do you send me approval requests?", bestFit: notify, ran: new Set([notify.id]), record: [read("os_rpc_call")] }), null);
  const ql = { id: "app:org.appmage.Files:files.quicklook.open", risk: "local-write" };
  assert.ok(bestFitUnused({ reply: "Your notes say shopping list: milk, eggs, apples.", said: "quick luke at notes.txt in my AppMageTest folder", bestFit: ql, ran: new Set(["cmd:files read"]), record: [read("read_file")] }));
  const shot = { id: "rpc:DesktopWindowRpc.triggerShortcut", risk: "local-write" };
  assert.ok(bestFitUnused({ reply: "Press Print Screen to open the screenshot toolbar.", said: "let me pick part of the screen to screenshot", bestFit: shot, ran: new Set(), record: [] }));
  // Not when it asks back, or a change worked, or it was a question about a change.
  assert.equal(bestFitUnused({ reply: "Which part of the screen?", said: "let me pick part of the screen to screenshot", bestFit: shot, ran: new Set(), record: [] }), null);
  assert.equal(bestFitUnused({ reply: "Press Print.", said: "how do I take a screenshot?", bestFit: shot, ran: new Set(), record: [] }), null);
  assert.equal(ranId("do rpc:A.b {\"x\":1}"), "rpc:A.b");
  assert.equal(ranId("files read ~/a.txt"), "cmd:files read");
});

test("ui arrange is the Assistant's own window: two apps go to tileWindows (g.chain3.side-by-side.*)", () => {
  assert.match(arrangeNotAsked("arrange_windows", { layout: "split" }, "open files and the calculator, files on the left and the calculator on the right") || "", /tileWindows/u);
  assert.equal(arrangeNotAsked("arrange_windows", { layout: "side-by-side", app: "org.appmage.Office" }, "work beside me in the office app so I can watch"), null);
  assert.equal(arrangeNotAsked("os_rpc_call", {}, "files on the left"), null);
});

test("undo puts back the value before; 'same thing' repeats the last change exactly (g.undo2.*, g.voice.fu2.same.snap-left)", () => {
  // The setting's result had "previous" after a long label: cut at 300 characters before.
  const result = envelope({ ok: true, verified: true, changed: true, setting: "notifications.groupByApp", label: "Group notifications by app (theme follows the desktop style's choice)", observed: { value: "on" }, previous: "off", note: "x".repeat(200) }, "OSConfigurationRpc.setSetting");
  const summary = summarizeResult(result);
  assert.match(summary, /"previous":"off"/u);
  const history = [
    { role: "user", content: "group my notifications by app" },
    { role: "assistant", content: "I've turned on grouping notifications by app.", toolActivity: [{ toolName: "os", args: { cmd: "do setting:notifications.groupByApp", args: { value: "on" } }, outcome: "executed", resultSummary: summary }] },
  ];
  assert.match(lastResultsLine(history), /\(was "off"\)/u);
  assert.match(undoForLastChange([], history, "cancel that change").note, /value was "off"/u);
  const snapped = [
    { role: "user", content: "snap the calculator to the left" },
    { role: "assistant", content: "Done, Calculator is on the left half.", toolActivity: [{ toolName: "os", args: { cmd: "do rpc:DesktopWindowRpc.placeWindow", args: { app: "calculator", slot: "left" } }, outcome: "executed", resultSummary: JSON.stringify(envelope({ ok: true, verified: true, app: "org.appmage.Calculator", slot: "left" })) }] },
  ];
  assert.match(sameLine(snapped, "right, same thing with the media player yeah"), /"slot":"left"/u);
  assert.equal(sameLine(snapped, "snap the media player to the right"), "");
  // g.ql2.fu.open: "open it properly" after Quick Look ranks with the file it showed.
  const looked = [
    { role: "user", content: "quick look notes.txt in my AppMageTest folder" },
    { role: "assistant", content: "Here is the quick look.", toolActivity: [{ toolName: "os", args: { cmd: "do app:org.appmage.Files:files.quicklook.open", args: { paths: ["/home/k/Documents/AppMageTest/notes.txt"] } }, outcome: "executed", resultSummary: "{\"ok\":true}" }] },
  ];
  assert.equal(hintQuery(looked, "open it properly"), "open it properly notes.txt");
});

test("ids the model makes up for a setting or a method resolve to the real one (run 160108: four turns lost a call)", async () => {
  const reg = createCommandRegistry({ catalogue });
  assert.equal(reg.entryRef("rpc:SettingRpc.accessibility.magnifierMode")?.id, "setting:accessibility.magnifierMode");
  assert.equal(reg.entryRef("rpc:SettingRpc.set.appearance.uiFontSize")?.id, "setting:appearance.uiFontSize");
  assert.equal(reg.entryRef("rpc:SettingsRpc.setSetting")?.id, "rpc:OSConfigurationRpc.setSetting");
  assert.equal(reg.entryRef("rpc:DesktopWindowRpc.clearWindowPlace"), null, "a wrong method of a real class is not guessed");
});

test("controls set takes the type and value as the model writes them (g.ctl.volume-40, volume-up1, mic-unmute1)", () => {
  const set = controlsPack.commands.set;
  const to = (a) => (set.args.safeParse(a).success ? set.to(a) : null);
  assert.deepEqual(to({ type: "sound", value: "40" }), { rpc: "SystemRpc.adjustSystemControl", params: { type: "volume", value: 40 } });
  assert.deepEqual(to({ type: "volume", value: "up" }), { rpc: "SystemRpc.adjustSystemControl", params: { type: "volume", by: 10 } });
  assert.deepEqual(to({ type: "micMute", value: "unmute" }), { rpc: "SystemRpc.setSystemControl", params: { type: "micMute", value: false } });
  assert.deepEqual(to({ type: "mute", value: "1" }), { rpc: "SystemRpc.setSystemControl", params: { type: "mute", value: true } });
});

test("the AI allowance carries the percentage used (g.amacct.usage3)", () => {
  assert.deepEqual(AppMageAccountService.poolWithShare({ used: 120, free: 4000 }), { used: 120, free: 4000, percentUsed: 3, left: 3880 });
  assert.equal(AppMageAccountService.poolWithShare(null), null);
});

// --- the loop ---------------------------------------------------------------------------------
const quiet = { info() {}, warn() {}, error() {}, debug() {} };
function loopWith(replies, rpc = async ({ method }) => envelope({ ok: true, verified: true }, method)) {
  const calls = [];
  const inference = { chat: async (_p, _m, messages) => { calls.push(messages.at(-1)?.content); const next = replies[Math.min(calls.length - 1, replies.length - 1)]; return { message: next } } };
  const loop = new AgentToolLoop({ getService: async () => null, io: { emit() {} } }, inference, quiet);
  loop.toolRegistry.sandbox = false;
  loop.policyByThread.set("t1", { mode: "assisted", profile: normalizeProfile(BUILT_IN_PROFILES.find((p) => p.id === "default")) });
  loop._rpcRisk = new Map([["DesktopWindowRpc.placeWindow", { risk: "local-write" }], ["DesktopAppRegistryRpc.launchApp", { risk: "local-write" }]]);
  loop.toolRegistry._osRpcCall = rpc;
  return { loop, calls };
}
const os_ = (id, cmd, args = {}) => ({ role: "assistant", content: null, tool_calls: [{ id, function: { name: "os", arguments: JSON.stringify({ cmd, args }) } }] });
const say = (content) => ({ role: "assistant", content });
const start = (loop, said, extra = {}) => loop.startTurn({ threadId: "t1", config: { provider: "x", model: "y", systemPrompt: "" }, history: [], voiceMode: true, homeDir: fs.mkdtempSync(path.join(os.tmpdir(), "corpus-160108-")), ...extra }, said);

test("a goodbye that claims again after its check ends the call without the claim (g.cut2.everything)", async () => {
  const { loop } = loopWith([os_("a", "do rpc:DesktopAppRegistryRpc.launchApp"), os_("b", "voice end", { goodbye: "Muted." }), os_("c", "voice end", { goodbye: "Muted." })],
    async () => ({ ok: false, error: "Say which app." }));
  const outcome = await start(loop, "go quiet, mute everything");
  assert.notEqual(outcome.message.content, "Muted.");
  assert.match(outcome.message.content, /haven't changed anything/u);
});

test("a false claim on the last allowed call still gets its one correction (g.chain3.side-by-side.texteditor-files)", async () => {
  const { loop, calls } = loopWith([os_("a", "do rpc:DesktopWindowRpc.placeWindow", { app: "files", slot: "right" }), say("I've placed the text editor on the left."), say("I couldn't place files; the text editor is not moved either.")],
    async () => ({ ok: false, error: "No window." }));
  const outcome = await start(loop, "the text editor on the left and files on the right", { maxIterations: 2 });
  assert.equal(calls.length, 3);
  assert.match(outcome.message.content, /couldn't/u);
});

test("a question answered without its best-fit read reads first (g.bg.notify-read)", async () => {
  const { loop, calls } = loopWith([say("Right here in our chat."), os_("a", "do rpc:AiAgentRpc.getNotifySettings"), say("On your desktop, as a notification.")]);
  loop._rpcRisk.set("AiAgentRpc.getNotifySettings", { risk: "read" });
  const outcome = await start(loop, "where do you send me approval requests?", { turnContext: "[Best fit: run it now with do <id>]\nrpc:AiAgentRpc.getNotifySettings [read] {} -- Where approvals go" });
  assert.equal(calls.length, 3);
  assert.match(String(calls[1]), /Run do rpc:AiAgentRpc.getNotifySettings/u);
  assert.equal(outcome.message.content, "On your desktop, as a notification.");
});

test("after handing generation to a helper the voice turn stops", async () => {
  let placed = 0;
  const { loop } = loopWith([os_("a", "secrets generate", { name: "Corpus Shop" }), os_("b", "do rpc:DesktopWindowRpc.placeWindow", { app: "browser", slot: "left" }), say("I've handed it over.")],
    async ({ method }) => { placed += 1; return envelope({ ok: true, verified: true }, method); });
  await start(loop, "create a new password for Corpus Shop");
  assert.equal(placed, 0, "nothing ran after the refusal said to hand it over");
});
