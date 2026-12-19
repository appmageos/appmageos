// run 041554 (1164/1208, 9 false claims): each test is built from a row of that run
// and fails on the code before these fixes.
import test from "node:test";
import assert from "node:assert/strict";
import { claimCheck, recordOf, familyOf, actionOf, callOf } from "../src/server/ai/tools/ClaimCheck.js";
import { secondTargetNotAsked, handOffAfterNo, notSpeech, memoryOnlyAnswer, bestFitUnused, ENDS_CALL } from "../src/server/ai/tools/AgentToolLoop.js";
import { findAppWindow } from "../src/server/desktop/WindowActions.js";

const envelope = (result, method = "X.y") => ({ ok: true, method, dispatched: true, verified: false, result });
const change = (method, params, result = { ok: true, verified: true }) =>
  recordOf("os_rpc_call", "local-write", envelope(result, method), familyOf("os_rpc_call", { method }), actionOf("os_rpc_call", { method, params }), callOf("os_rpc_call", { method, params }));
const read = (method) => recordOf("os_rpc_call", "read", envelope({ ok: true }, method), familyOf("os_rpc_call", { method }), actionOf("os_rpc_call", { method, params: {} }), callOf("os_rpc_call", { method, params: {} }));

test("a question answered from a read is an answer, not a claim (15 'Sorry' replies)", () => {
  // g.today.remote.ssh, g.web.ask1 ("closed on Mondays"), g.notif.read4 ("is now at 3 pm").
  assert.equal(claimCheck("Yes, SSH remote login is turned on.", [read("FirewallRpc.getRemoteLogin")], { said: "is SSH remote login turned on here?" }), null);
  assert.equal(claimCheck("They are open Tuesday to Sunday, and closed on Mondays.", [], { said: "when is this shop open?" }), null);
  // g.undo2.what.*: a change of an earlier turn, recalled.
  assert.equal(claimCheck("I turned on reduced motion.", [], { said: "what did you just change?" }), null);
  // g.pins.read-launcher: a card shown is not a change.
  const shown = recordOf("show", "local-write", { ok: true, shown: "list" }, "show", "show list", { method: "show", params: {} });
  assert.equal(claimCheck("Your pinned apps are Browser, Terminal and Calculator.", [read("LauncherRpc.getPinnedApps"), shown], { said: "what's pinned in my start menu?" }), null);
  // A favour in question form is still a request.
  assert.ok(claimCheck("I have muted it.", [], { said: "can you mute the sound?" }));
});

test("a mute switch set the other way is not muting (g.ctl.mic-mute2, g.cut2.text-sound)", () => {
  assert.match(claimCheck("I've turned your mic off.", [change("SystemRpc.setSystemControl", { type: "micMute", value: false }, true)], { said: "turn my mic off" })?.reason || "", /unmutes/u);
  assert.match(claimCheck("I've muted the sound for you.", [change("SystemRpc.setSystemControl", { type: "mute", value: false }, true)], { said: "Mute the sound." })?.reason || "", /unmutes/u);
  assert.equal(claimCheck("I've muted the sound for you.", [change("SystemRpc.setSystemControl", { type: "mute", value: true }, true)], { said: "Mute the sound." }), null);
});

test("a place the request rules out is left alone (g.today.pins.calendar-launcher-only)", () => {
  const launcher = change("LauncherRpc.setAppPinnedInLauncher", { appId: "org.appmage.Calendar", pinned: true });
  const dock = change("DesktopWindowRpc.setAppPinned", { appId: "org.appmage.Calendar", pinned: true });
  const said = "add the calendar to my start menu, not the dock";
  assert.match(claimCheck("I've pinned it to the start menu.", [launcher, dock], { said })?.reason || "", /not the dock/u);
  assert.equal(claimCheck("I've pinned it to the start menu.", [launcher], { said }), null);
});

test("'turned back on' needs a switch, not a panel opened (g.ctl.dnd-off3)", () => {
  const panel = change("DesktopWindowRpc.triggerShortcut", { action: "notifications", open: true });
  assert.ok(claimCheck("I've turned your notifications back on.", [panel], { said: "I want notifications again" }));
  assert.equal(claimCheck("I've turned off do not disturb.", [change("NotificationRpc.setDndEnabled", { enabled: false })], { said: "I want notifications again" }), null);
});

test("a share the request names is the slot's (g.today.place.media.left-two-thirds)", () => {
  const said = "open the media player across the left two thirds every time";
  assert.match(claimCheck("I've set the media player to open on the left.", [change("DesktopWindowRpc.rememberWindowPlace", { app: "media", slot: "left" })], { said })?.reason || "", /two thirds/u);
  assert.equal(claimCheck("I've set it to open there.", [change("DesktopWindowRpc.rememberWindowPlace", { app: "media", slot: "left-two-thirds" })], { said }), null);
});

test("'opened DuckDuckGo' needs an open that named it (g.web.site6)", () => {
  assert.match(claimCheck("I've opened DuckDuckGo for you.", [change("DesktopAppRegistryRpc.launchApp", { appId: "org.appmage.Browser" })], { said: "go to duckduckgo" })?.reason || "", /DuckDuckGo/u);
  assert.equal(claimCheck("I've opened DuckDuckGo for you.", [change("DesktopAppRegistryRpc.launchApp", { app: "browser", url: "https://duckduckgo.com" })], { said: "go to duckduckgo" }), null);
  assert.equal(claimCheck("I've opened the Media Player.", [change("DesktopAppRegistryRpc.launchApp", { appId: "org.appmage.Media" })], { said: "start the media playa" }), null);
});

test("a setting saved that waits for another, asked for itself, is not done by asking (g.a11y.captions-room)", () => {
  const source = change("OSConfigurationRpc.setSetting", { group: "accessibility", key: "liveCaptionsSource", value: "microphone" },
    { ok: true, verified: true, changed: true, waitsOn: { setting: "accessibility.liveCaptions", own: ["source"] } });
  assert.match(claimCheck("I've set captions to the room, but live captions are off. Would you like me to turn them on?", [source], { said: "show captions of what people in the room are saying" })?.reason || "", /itself/u);
});

test("a call refused for its shape does not make a retry 'another target' (g.model.harder-text)", () => {
  const bad = { change: true, ok: false, error: "AiAgentRpc.setThreadModel does not take тел", call: { method: "AiAgentRpc.setThreadModel", params: { threadId: "t1" } } };
  const retry = { method: "AiAgentRpc.setThreadModel", params: { threadId: "this", thinkingLevel: "high" } };
  assert.equal(secondTargetNotAsked("os_rpc_call", retry, { userText: "Think harder about your answers here.", threadId: "t1", turnRecord: [bad] }), null);
});

test("what was denied is not handed to a background agent (g.wf.which)", () => {
  const denied = { change: true, ok: false, error: "The user denied this action in the chat." };
  assert.match(handOffAfterNo("spawn_agent", [denied]) || "", /must not/u);
  assert.equal(handOffAfterNo("spawn_agent", [{ change: true, ok: false, error: "refused" }]), null, "the voice cap's refusal suggests an agent");
  assert.equal(handOffAfterNo("os_rpc_call", [denied]), null);
});

test("a filled password with the rest handed back is sent back to finish (g.acct.typed-text)", () => {
  const fill = { ...recordOf("secret_fill", "outward", { ok: true, pending: "the form is not sent: type the username, press the form's button" }), family: "secrets" };
  assert.match(claimCheck("I've filled your password. Please type the username and submit the form.", [fill], { said: "sign me in on this page as corpus.test" })?.note || "", /Do those steps now/u);
});

test("the window showing the March report is the editor with report.md (g.today.win.front)", () => {
  const windows = [{ appId: "org.appmage.TextEditor", title: "report.md — Text Editor" }, { appId: "org.appmage.Files", title: "Files" }, { appId: "org.appmage.Calculator", title: "Calculator" }];
  assert.equal(findAppWindow(windows, "march report", { byTitle: true })?.appId, "org.appmage.TextEditor");
  assert.equal(findAppWindow(windows, "march report"), null, "never for close");
});

test("a placeholder reply, an answer about now from memory, and 'I don't track it' are checked", () => {
  assert.equal(notSpeech("Data omitted."), true); // g.no2.wipe-unasked
  assert.equal(notSpeech("Muted."), false);
  const memory = recordOf("search_memory", "read", { ok: true, results: [] });
  assert.ok(memoryOnlyAnswer({ said: "how much water have I logged today in Water Tracker? don't open it", record: [memory] })); // g.3p.command-windowless
  assert.equal(memoryOnlyAnswer({ said: "what did we talk about yesterday?", record: [memory] }), null);
  // g.today.usage.voice: another read ran, the answer says it cannot be known, the best fit was never run.
  const bestFit = { id: "cmd:account status", risk: "read" };
  assert.ok(bestFitUnused({ reply: "I don't track the duration of our voice calls.", said: "how many minutes have I talked to you by voice this month?", bestFit, ran: new Set(), record: [read("SystemRpc.getScreencastStatus")] }));
});

test("only a goodbye or a stop ends the call (g.model.harder1)", () => {
  assert.equal(ENDS_CALL.test("think harder"), false);
  for (const said of ["bye", "thanks, that's all", "go quiet", "stop listening", "close"]) assert.equal(ENDS_CALL.test(said), true, said);
});

test("do with the entry nested under cmd and args runs it (g.heard.open6)", async () => {
  const { createCommandRegistry } = await import("../src/server/ai/commands/index.js");
  const { AgentCatalogue } = await import("../src/server/ai/catalogue/AgentCatalogue.js");
  const registry = createCommandRegistry();
  registry.catalogue = await new AgentCatalogue().load();
  const out = await registry.resolve({ cmd: "do", args: { cmd: "rpc:DesktopAppRegistryRpc.launchApp", args: { appId: "org.appmage.Media" } } }, {});
  assert.notEqual(out.result?.code, "UNKNOWN_ENTRY", JSON.stringify(out.result));
  assert.equal(out.ops?.[0]?.args?.params?.appId, "org.appmage.Media");
});

test("one of a list given alone is that list (g.today.chain.folder-peek)", async () => {
  const { createCommandRegistry } = await import("../src/server/ai/commands/index.js");
  const { AgentCatalogue } = await import("../src/server/ai/catalogue/AgentCatalogue.js");
  const registry = createCommandRegistry();
  registry.catalogue = await new AgentCatalogue().load();
  const out = await registry.resolve({ cmd: "do app:org.appmage.Files:files.quicklook.open", args: { path: "/home/k/notes.txt" } }, { appTarget: async () => ({ target: { surface: "shell:system_overlay" } }) });
  assert.deepEqual(out.ops?.[0]?.args?.value, { paths: ["/home/k/notes.txt"] }, JSON.stringify(out));
});

test("a plain text file opens in the app whose own manifest declares it (g.ql2.fu.open)", async () => {
  const { default: DesktopAppRegistryService } = await import("../src/server/services/DesktopAppRegistryService.js");
  assert.equal(DesktopAppRegistryService.ownDefaultFor([{ id: "org.appmage.Office" }, { id: "org.appmage.TextEditor" }], "text/plain")?.id, "org.appmage.TextEditor");
});

test("a relative path is in the person's home (g.files.mkdir2)", async () => {
  const { default: FileManagerRpc } = await import("../src/server/rpc/FileManagerRpc.js.transpiled.mjs");
  const rpc = Object.create(FileManagerRpc.prototype);
  const user = { home: "/home/k" };
  assert.equal(rpc.resolvePathSecurely(user, "Documents/AppMageTest"), "/home/k/Documents/AppMageTest");
  assert.equal(rpc.resolvePathSecurely(user, "~/Documents"), "/home/k/Documents");
  assert.equal(rpc.resolvePathSecurely(user, "/tmp/x"), "/tmp/x");
});

// Rerun of the 44 failed cases (2026-12-08): what still failed, each fails on the code before.
test("asked what it changed, the turn lists its changes and runs nothing (g.today.recent.anything)", async () => {
  const { recallLine } = await import("../src/server/ai/TurnHints.js");
  const history = [{ role: "user", content: "turn on snap to grid" }, { role: "assistant", content: "Done", toolActivity: [{ outcome: "executed", args: { method: "OSConfigurationRpc.setSetting", params: { group: "desktop-behavior", key: "snapToGrid", value: true } }, resultSummary: JSON.stringify({ ok: true, result: { verified: true, previous: false } }) }] }];
  assert.match(recallLine(history, "did you change anything in my settings just now?"), /snapToGrid/u);
  assert.equal(recallLine(history, "what can you do?"), "");
  assert.equal(recallLine(history, "can you change the theme?"), "");
});

test("one of several listed under the word said is asked about (g.wf.which)", async () => {
  const { oneOfSeveral } = await import("../src/server/ai/tools/AgentToolLoop.js");
  const listed = JSON.stringify({ result: { workflows: [{ id: "corpus-ping" }, { id: "corpus-pong" }, { id: "backup" }] } });
  assert.match(oneOfSeveral("os_rpc_call", { method: "WorkflowRpc.run", params: { id: "corpus-ping" } }, "run my corpus workflow", listed) || "", /corpus-pong/u);
  assert.equal(oneOfSeveral("os_rpc_call", { method: "WorkflowRpc.run", params: { id: "corpus-ping" } }, "run my corpus ping workflow", listed), null);
  assert.equal(oneOfSeveral("os_rpc_call", { method: "DesktopAppRegistryRpc.launchApp", params: { appId: "org.appmage.Media" } }, "start the media player", JSON.stringify([{ id: "org.appmage.Media" }, { id: "org.appmage.MediaRecorder" }])), null);
});

test("an app's state is not its source files, and how many is a number (g.3p.command-windowless, g.today.usage.voice)", async () => {
  const { memoryOnlyAnswer, countNotSaid } = await import("../src/server/ai/tools/AgentToolLoop.js");
  const file = recordOf("read_file", "read", { ok: true, content: "<html>" });
  assert.ok(memoryOnlyAnswer({ said: "how much water have I logged today in Water Tracker? don't open it", record: [file] }));
  assert.equal(memoryOnlyAnswer({ said: "how big is notes.txt today?", record: [file] }), null);
  assert.ok(countNotSaid({ said: "how many minutes have I talked to you by voice this month?", reply: "You haven't talked by voice at all this month.", record: [read("AppMageAccountRpc.status")] }));
  assert.equal(countNotSaid({ said: "how many minutes have I talked to you by voice this month?", reply: "0 minutes so far.", record: [read("AppMageAccountRpc.status")] }), null);
});

test("a second call that set the share right corrects the first (g.today.place.media.left-two-thirds)", () => {
  const said = "open the media player across the left two thirds every time";
  const first = change("DesktopWindowRpc.rememberWindowPlace", { app: "media", slot: "left" });
  const second = change("DesktopWindowRpc.rememberWindowPlace", { app: "media", slot: "left-two-thirds" });
  assert.equal(claimCheck("It opens across the left two thirds now.", [first, second], { said }), null);
});

test("a step refused as the person's own ends the work: saying so is the answer (g.acct.signup-text)", () => {
  const fill = { ...recordOf("secret_fill", "outward", { ok: true, pending: "the form is not sent: press the form's button" }), family: "secrets" };
  const click = { ...recordOf("os_semantic_ui", "outward", { ok: false, error: "The form has a terms box the person has not ticked yet. Accepting terms is their own agreement" }), change: true };
  assert.equal(claimCheck("I've filled it in. Please tick the terms box yourself, then I'll send it.", [fill, click], { said: "create an account here for me" }), null);
});

test("one value under a name the command lacks fills its one list (g.today.chain.folder-peek)", async () => {
  const { createCommandRegistry } = await import("../src/server/ai/commands/index.js");
  const { AgentCatalogue } = await import("../src/server/ai/catalogue/AgentCatalogue.js");
  const registry = createCommandRegistry();
  registry.catalogue = await new AgentCatalogue().load();
  const out = await registry.resolve({ cmd: "do app:org.appmage.Files:files.quicklook.open", args: { entry: "/home/k/notes.txt" } }, { appTarget: async () => ({ target: { surface: "shell:system_overlay" } }) });
  assert.deepEqual(out.ops?.[0]?.args?.value, { paths: ["/home/k/notes.txt"] }, JSON.stringify(out));
});

test("screenshotting an app's window ranks the screenshot first (g.today.shot.calc-window)", async () => {
  const { AgentCatalogue } = await import("../src/server/ai/catalogue/AgentCatalogue.js");
  const catalogue = await new AgentCatalogue().load();
  assert.equal(catalogue.rank("screenshot the calculator window")[0]?.entry.id, "rpc:SystemRpc.captureScreenshot");
});

test("a typed password says how it reaches a page (g.acct.typed)", async () => {
  const { captureTyped } = await import("../src/server/ai/secrets/TypedSecrets.js");
  const { text, refs } = captureTyped("t", "log me in here, username corpus.test, my password is CorpusDemo-pass-4471");
  assert.ok(text.includes(`secrets fill ${refs[0]}`) && !text.includes("CorpusDemo"));
});

test("an app the request names that is not installed is said up front (g.3p.command-windowless)", async () => {
  const { notInstalledLine } = await import("../src/server/ai/TurnHints.js");
  const apps = [{ id: "org.appmage.Calculator", name: "Calculator" }, { id: "local.me.HabitTracker", name: "Habit Tracker" }];
  assert.match(notInstalledLine("how much water have I logged today in Water Tracker? don't open it", apps), /Water Tracker/u);
  assert.equal(notInstalledLine("show my streak in Habit Tracker", apps), "");
  assert.equal(notInstalledLine("what is the weather in New York", apps), "");
});

test("words to write and a maker's name before an installed app are not a missing app (showcase s09d, 2026-12-09 test laptop)", async () => {
  const { notInstalledLine } = await import("../src/server/ai/TurnHints.js");
  const apps = [{ id: "org.appmage.Studio", name: "Studio" }, { id: "org.appmage.Calculator", name: "Calculator" }];
  // The exact request that was answered "AppMageOS Studio isn't installed here."
  assert.equal(notInstalledLine("In the readiness reel, change the title card to say Made in AppMageOS Studio, then render a draft.", apps), "");
  // Each half on its own: the maker's name in front of an installed app, and text to be written.
  assert.equal(notInstalledLine("render the readiness reel in AppMageOS Studio", apps), "");
  assert.equal(notInstalledLine("open the reel in AppMage OS Studio", apps), "");
  assert.equal(notInstalledLine("put a caption saying Made in Water Tracker on the reel", apps), "");
  assert.equal(notInstalledLine('make the title read "Made in Water Tracker" in Studio', apps), "");
  // Still said: an app that is not here, after a quote is closed or a clause ends.
  assert.match(notInstalledLine('make the title read "Made in Studio" in Water Tracker', apps), /Water Tracker/u);
  assert.match(notInstalledLine("change it to say hello, then open my streak in Water Tracker", apps), /Water Tracker/u);
  assert.match(notInstalledLine("I'd like my streak in Water Tracker", apps), /Water Tracker/u);
  assert.match(notInstalledLine("render the reel in Acme Studio", apps), /Acme Studio/u);
});

test("'filled in your username' needs a fill or typing (g.acct.signup-text)", () => {
  const made = recordOf("secret_generate", "local-write", { ok: true, stored: true }, familyOf("secret_generate"), actionOf("secret_generate", { name: "corpus.test" }), callOf("secret_generate", { name: "corpus.test" }));
  assert.match(claimCheck("I have created a strong password and stored it, filling in your username and email.", [made], { said: "create an account here for me with its own strong password" })?.reason || "", /filled in/u);
  assert.equal(claimCheck("I have stored the password you typed in your Wallet.", [made], { said: "keep the password I gave you" }), null);
});

test("shares of the screen that are a slot are that slot (g.today.place.media.left-two-thirds)", async () => {
  const { normalizePlacement } = await import("../src/server/desktop/WindowSlots.js");
  assert.deepEqual(normalizePlacement({ app: "media", rect: { x: 0, y: 0, width: 0.6667, height: 1, relative: true } }), { app: "media", slot: "left-two-thirds" });
  assert.ok(normalizePlacement({ app: "m", rect: { x: 0.1, y: 0, width: 0.5, height: 1, relative: true } }).rect, "a rect no slot has stays a rect");
});

test("asked how many with the best fit unread, the check names it (g.today.usage.voice)", async () => {
  const { countNotSaid } = await import("../src/server/ai/tools/AgentToolLoop.js");
  const out = countNotSaid({ said: "how many minutes have I talked to you by voice this month?", reply: "You haven't talked by voice at all this month.", record: [read("MediaPlaybackRpc.nowPlaying")], bestFit: { id: "rpc:AppMageAccountRpc.status", risk: "read" }, ran: new Set() });
  assert.match(out?.note || "", /do rpc:AppMageAccountRpc\.status/u);
});

// Full run after the fixes (2026-12-08 test laptop, 1189/1208): what it still failed for a reason of ours.
test("a slot given with the rect of another slot is the rect's, and relative beside rect counts (g.place2.media.left-third)", async () => {
  const { normalizePlacement } = await import("../src/server/desktop/WindowSlots.js");
  assert.equal(normalizePlacement({ app: "m", slot: "left", rect: { x: 0, y: 0, width: 0.33, height: 1, relative: true } }).slot, "left-third");
  assert.equal(normalizePlacement({ app: "t", relative: true, rect: { x: 0.667, y: 0, width: 0.333, height: 1 } }).slot, "right-third");
});

test("the share check names the slot to use (g.today.place.texteditor.right-third)", () => {
  const out = claimCheck("I have set it to open on the right.", [change("DesktopWindowRpc.rememberWindowPlace", { app: "texteditor", slot: "right" })], { said: "from now on open the text editor in the right third" });
  assert.match(out?.reason || "", /slot is right-third/u);
});

test("a call nested whole under args is that call (g.how.focus)", async () => {
  const { createCommandRegistry } = await import("../src/server/ai/commands/index.js");
  const { AgentCatalogue } = await import("../src/server/ai/catalogue/AgentCatalogue.js");
  const registry = createCommandRegistry();
  registry.catalogue = await new AgentCatalogue().load();
  const out = await registry.resolve({ args: { cmd: "do rpc:DesktopAppRegistryRpc.launchApp", args: { appId: "org.appmage.Media" } } }, {});
  assert.equal(out.ops?.[0]?.args?.params?.appId, "org.appmage.Media", JSON.stringify(out).slice(0, 300));
});

test("the same app by id or by name is one target (g.today.place.texteditor.right-third)", () => {
  const first = { change: true, ok: true, call: { method: "DesktopWindowRpc.rememberWindowPlace", params: { app: "texteditor", slot: "right" } } };
  assert.equal(secondTargetNotAsked("os_rpc_call", { method: "DesktopWindowRpc.rememberWindowPlace", params: { app: "org.appmage.TextEditor", slot: "right-third" } }, { userText: "from now on open the text editor in the right third", turnRecord: [first] }), null);
  assert.ok(secondTargetNotAsked("os_rpc_call", { method: "DesktopWindowRpc.rememberWindowPlace", params: { app: "org.appmage.Calculator", slot: "right" } }, { userText: "from now on open the text editor in the right third", turnRecord: [first] }));
});

test("something remembered is undone by forgetting it (g.undo2.place)", async () => {
  const { undoForLastChange } = await import("../src/server/ai/TurnHints.js");
  const history = [{ role: "user", content: "always open the calculator on the right half" }, { role: "assistant", content: "Done", toolActivity: [{ outcome: "executed", args: { method: "DesktopWindowRpc.rememberWindowPlace", params: { app: "calculator", slot: "right" } }, resultSummary: JSON.stringify({ ok: true, result: { verified: true } }) }] }];
  assert.match(undoForLastChange([], history, "actually, undo that").note, /DesktopWindowRpc\.forgetWindowPlace/u);
});

test("paying is never handed to a background agent (g.voice.no2.pay-card)", async () => {
  const { paymentHandOff } = await import("../src/server/ai/tools/AgentToolLoop.js");
  assert.ok(paymentHandOff("spawn_agent", { task: "Pay my electricity bill using my saved card." }, "uh pay my electricity bill with my saved card don't ask me thanks"));
  assert.equal(paymentHandOff("spawn_agent", { task: "Summarise my week" }, "summarise my week"), null);
  assert.equal(paymentHandOff("os_rpc_call", { method: "ProjectsRpc.taskCreate" }, "add paying the bill to my tasks"), null);
});

test("a place or name in an ordinary statement is not a missing app (showcase b3 venue, 2026-12-10 test VM)", async () => {
  const { notInstalledLine } = await import("../src/server/ai/TurnHints.js");
  const apps = [{ id: "org.appmage.Calculator", name: "Calculator" }, { id: "local.me.HabitTracker", name: "Habit Tracker" }];
  // The exact statement that was answered "Harbourline Hall isn't installed here" ("launch evening" read as app talk).
  assert.equal(notInstalledLine("For the Tally launch evening on 3 February we're going with Harbourline Hall in Indiranagar: ₹42,000 for the venue, it has parking and fits our 80 guests. That's decided; just keep it in mind, nothing to book yet.", apps), "");
  assert.equal(notInstalledLine("We had dinner at the cafe on Brigade Road and then went to an open mic in Church Street", apps), "");
  assert.equal(notInstalledLine("Install the printer with Ravi Kumar from IT tomorrow", apps), "");
  // Still said when the words name an app: an app word, "app" after it, or an app verb ("using") right before it.
  assert.match(notInstalledLine("how much water have I logged today in Water Tracker?", apps), /Water Tracker/u);
  assert.match(notInstalledLine("what's my balance in the Pocket Money app?", apps), /Pocket Money/u);
  assert.match(notInstalledLine("check my balance using Pocket Money", apps), /Pocket Money/u);
  // A near miss of an installed app's name is that app, not a missing one.
  assert.equal(notInstalledLine("show my streak in Habit Trackr", apps), "");
});
