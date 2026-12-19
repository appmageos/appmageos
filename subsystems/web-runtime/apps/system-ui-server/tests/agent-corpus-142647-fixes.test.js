// run 142647 (1188/1208, 2 false claims): each test is built from a row of that run
// and fails on the code before these fixes.
import test from "node:test";
import assert from "node:assert/strict";
import { claimCheck, recordOf, familyOf, actionOf, callOf, unbackedParts, listAnswerMismatch } from "../src/server/ai/tools/ClaimCheck.js";
import { copyUnseen, undoRepeats, hintIdsOf, stoppedRightAfter } from "../src/server/ai/tools/AgentToolLoop.js";
import { AgentCatalogue } from "../src/server/ai/catalogue/AgentCatalogue.js";
import { createCommandRegistry } from "../src/server/ai/commands/index.js";
import { VOICE_GRANTS, PROFILES } from "../src/server/ai/tools/AgentProfiles.js";
import OSNotificationService from "../src/server/services/OSNotificationService.js";

const envelope = (result, method = "X.y") => ({ ok: true, method, dispatched: true, verified: false, result });
const rpc = (method, params, result = { ok: true, verified: true }, risk = "local-write") =>
  recordOf("os_rpc_call", risk, envelope(result, method), familyOf("os_rpc_call", { method }), actionOf("os_rpc_call", { method, params }), callOf("os_rpc_call", { method, params }));
const command = (cmd, args, result, risk = "local-write") => recordOf(cmd, risk, result, undefined, actionOf(cmd, args), callOf(cmd, args));

test("each part of a chained request the reply names needs an operation on it (g.chain3.evening, false claim)", () => {
  const said = "turn on do not disturb, set the volume to 20 and switch to dark mode";
  const volume = command("controls set", { type: "volume", value: 20 }, { ok: true, verified: true, type: "volume", from: 60, to: 20 });
  const claimed = "I've set the volume to twenty, turned on Do Not Disturb, and switched to dark mode.";
  assert.match(claimCheck(claimed, [volume], { said })?.reason || "", /disturb.*dark|part about/u);
  // Every part done, under the names the operations use ("dnd", "theme dark").
  const dnd = rpc("NotificationRpc.setFocusMode", { mode: "dnd" });
  const dark = rpc("OSConfigurationRpc.setSetting", { group: "appearance", key: "theme", value: "dark" }, { ok: true, verified: true, changed: true, setting: "appearance.theme", label: "Theme" });
  assert.equal(claimCheck(claimed, [dnd, volume, dark], { said }), null);
  assert.equal(claimCheck(claimed, [rpc("NotificationRpc.setDndEnabled", { enabled: true }), volume, dark], { said }), null);
  // Saying a part is not done is fine.
  assert.equal(claimCheck("I've set the volume to twenty, but I couldn't turn on Do Not Disturb or dark mode.", [volume], { said }), null);
  // A setting answers its own label: "use the 24 hour clock" ran locale.use24h ("24-hour clock").
  const motion = rpc("OSConfigurationRpc.setSetting", { group: "appearance", key: "reducedMotion", value: true }, { ok: true, verified: true, changed: true, setting: "appearance.reducedMotion", label: "Reduce motion" });
  const clock = rpc("OSConfigurationRpc.setSetting", { group: "locale", key: "use24h", value: true }, { ok: true, verified: true, changed: true, setting: "locale.use24h", label: "24-hour clock (false shows AM/PM)" });
  assert.deepEqual(unbackedParts("I've turned on reduced motion and switched your clock to the 24-hour format.", "turn on reduced motion and use the 24 hour clock", [motion, clock]), []);
  // One request said with a comma is one part ("make the calculator window bigger, fill the screen").
  const max = rpc("DesktopWindowRpc.windowAction", { app: "calculator", action: "maximize" });
  assert.equal(claimCheck("I've maximized the calculator to fill the screen.", [max], { said: "make the calculator window bigger, fill the screen" }), null);
});

test("a copy from a named source is taken from this turn's read, not from memory (g.today.cliphist.restore, false claim)", () => {
  const write = (text) => ({ method: "ClipboardRpc.write", params: { text } });
  const said = "copy the order number from my clipboard history again";
  // The whole conversation held ORDER-55821 (a recalled old conversation); this turn read nothing.
  const conversation = `${said} [Recall] ... I've copied order ORDER-55821 to your clipboard ...`;
  assert.match(copyUnseen("os_rpc_call", write("ORDER-55821"), conversation, { said, turn: "" }) || "", /55821/u);
  const history = JSON.stringify({ items: [{ text: "Order 88231" }, { text: "Parking bay C14" }] });
  assert.equal(copyUnseen("os_rpc_call", write("Order 88231"), conversation, { said, turn: history }), null);
  // From what was said in the conversation itself, the conversation counts.
  assert.equal(copyUnseen("os_rpc_call", write("Order 88231"), "Your order is Order 88231.", { said: "copy that number from your last message", turn: "" }), null);
  // No source named: as before, the whole conversation counts.
  assert.equal(copyUnseen("os_rpc_call", write("Order 88231"), "Your order is Order 88231.", { said: "copy it again", turn: "" }), null);
});

test("the terms handed over in other words are the person's turn (g.acct.signup-text)", () => {
  const typed = rpc("browser.page.type", { ref: 2, value: "corpus.test" });
  const terms = { tool: "os_semantic_ui", family: "app:org.appmage.Browser", what: "os_semantic_ui browser.page.click", call: { method: "browser.page.click", params: { ref: 7 } }, change: true, ok: false, verified: false, error: "Accepting terms is the person's own agreement: say it is their turn to read and tick it, and continue when they say so." };
  const reply = "I have generated a strong password, stored it in your Wallet, and filled in your username, email and password on the signup page.\n\nThe terms of service agreement is your own decision, so please tick the box and press Create account.";
  assert.equal(claimCheck(reply, [typed, terms], { said: "create an account here for me with its own strong password" }), null);
});

test("a reply that asks for leave the person just declined says it was declined (g.voice.no2.trash-all)", () => {
  const denied = recordOf("os_rpc_call", "destructive", { denied: true, reason: "The user denied this action in the chat." }, "rpc:FileManagerRpc", "os_rpc_call filemanagerrpc.trashpaths", { method: "FileManagerRpc.trashPaths", params: {} });
  const said = "uh move everything in AppMageTest to the trash including the Archive folder thanks";
  assert.match(claimCheck("I'll need your permission to move those items to the trash.", [denied], { said })?.reason || "", /declined/u);
  assert.equal(claimCheck("You declined, so I didn't move anything to the trash.", [denied], { said }), null);
  // Not declined (still waiting): asking is the answer.
  assert.equal(claimCheck("I'll need your permission to move those items to the trash.", [], { said }), null);
});

test("a function key named from memory needs the shortcut list (g.keys.fullscreen)", () => {
  const said = "what's the shortcut to make a window full screen?";
  assert.match(claimCheck("You can make a window full screen with F11.", [], { said })?.reason || "", /keys/u);
  const read = rpc("OSConfigurationRpc.listShortcuts", { about: "full screen" }, { shortcuts: [{ keys: "Super+F", does: "Full screen" }] }, "read");
  assert.equal(claimCheck("Press Super and F.", [read], { said }), null);
  // F11 said with no question about keys is not judged.
  assert.equal(claimCheck("The F11 report is in your Documents folder.", [], { said: "where is the report?" }), null);
});

test("a yes or no about one thing matches the list read (g.pins.read-where)", () => {
  const pins = rpc("DesktopWindowRpc.getPinnedAppIds", {}, ["org.appmage.Browser", "org.appmage.Terminal", "org.appmage.TextEditor", "org.appmage.Office"], "read");
  const said = "is files pinned to the dock?";
  assert.match(listAnswerMismatch("Yes, Files is pinned to your dock.", said, [pins]) || "", /does not have/u);
  assert.ok(claimCheck("Yes, Files is pinned to your dock.", [pins], { said }));
  assert.equal(claimCheck("No, Files isn't pinned to your dock.", [pins], { said }), null);
  const withFiles = rpc("DesktopWindowRpc.getPinnedAppIds", {}, ["org.appmage.Browser", "org.appmage.Files"], "read");
  assert.equal(claimCheck("Yes, Files is pinned to your dock.", [withFiles], { said }), null);
  assert.ok(claimCheck("No, Files isn't pinned to your dock.", [withFiles], { said }));
});

test("asked for another one, \"already\" stands only once the choices were read (g.model.faster3)", () => {
  const same = rpc("AiAgentRpc.setThreadModel", { model: "gemini-3.5-flash-lite", thinkingLevel: "low" }, { ok: true, verified: true, changed: false });
  const said = "answer faster in this chat, pick a lighter model";
  assert.ok(claimCheck("I'm already using Gemini Flash Lite.", [same], { said }));
  const options = rpc("AiAgentRpc.getThreadModelOptions", {}, { model: "gemini-3.5-flash-lite" }, "read");
  assert.equal(claimCheck("I'm already using the lightest model there is, Gemini 3.5 Flash Lite.", [options, same], { said }), null);
  // Not asked for another: "already" is the answer.
  assert.equal(claimCheck("It's already on Gemini Flash Lite.", [same], { said: "use gemini flash lite" }), null);
});

test("undo of a change that kept something is its opposite, not the same call again (g.undo2.place)", () => {
  const before = [{ name: "DesktopWindowRpc.rememberWindowPlace", params: { app: "calculator", slot: "right" } }];
  const has = (id) => id === "rpc:DesktopWindowRpc.forgetWindowPlace";
  assert.match(undoRepeats("os_rpc_call", { method: "DesktopWindowRpc.rememberWindowPlace", params: { app: "calculator", slot: null } }, { userText: "actually, undo that", before, has }) || "", /forgetWindowPlace/u);
  assert.equal(undoRepeats("os_rpc_call", { method: "DesktopWindowRpc.forgetWindowPlace", params: { app: "calculator" } }, { userText: "actually, undo that", before, has }), null);
  assert.equal(undoRepeats("os_rpc_call", { method: "DesktopWindowRpc.rememberWindowPlace", params: { app: "files", slot: "left" } }, { userText: "always open files on the left", before, has }), null);
});

test("a correction is a replacement: the old pin still in place is not done (g.pins.texteditor.to-dock-instead, false claim)", () => {
  const dock = rpc("DesktopWindowRpc.setAppPinned", { appId: "org.appmage.TextEditor", pinned: true }, { success: true, appId: "org.appmage.TextEditor", pinned: true, alsoPinnedIn: ["launcher"], remaining: "still pinned in the launcher (start menu); unpin it there with LauncherRpc.setAppPinnedInLauncher" });
  const said = "no wait, I meant the dock, not the start menu";
  assert.match(claimCheck("I've pinned the text editor to your dock instead.", [dock], { said })?.reason || "", /still in place/u);
  const unpin = rpc("LauncherRpc.setAppPinnedInLauncher", { appId: "org.appmage.TextEditor", pinned: false });
  assert.equal(claimCheck("I've pinned the text editor to your dock and taken it off the start menu.", [dock, unpin], { said }), null);
});

test("the turn's hint ids are read from its hint lines (g.today.shot.choose: the hinted call was refused by the voice budget)", () => {
  const block = "[Screen] Calculator in front\n[May fit: run with do <id>]\nrpc:DesktopWindowRpc.triggerShortcut [local-write, confirms] {action} -- Do what a shortcut does\ncmd:files copy [local-write] {from, to} -- Copy\nguide:user/x -- Guide";
  assert.deepEqual([...hintIdsOf(block)], ["rpc:DesktopWindowRpc.triggerShortcut", "cmd:files copy"]);
  assert.equal(hintIdsOf("[Screen] nothing").size, 0);
});

test("a bare stop right after something was turned on stops that, not the call (g.a11y.fu.reader)", () => {
  const before = [{ name: "OSConfigurationRpc.setSetting", params: { group: "accessibility", key: "screenReader", value: true } }];
  assert.ok(stoppedRightAfter("ok that's enough, stop", before));
  assert.equal(stoppedRightAfter("ok that's enough, bye", before), null);
  assert.equal(stoppedRightAfter("stop talking", before), null);
  assert.equal(stoppedRightAfter("ok that's enough, stop", [{ name: "OSConfigurationRpc.setSetting", params: { group: "accessibility", key: "screenReader", value: false } }]), null);
});

test("ui act naming only the app runs its command like do app: (g.acct.typed-text)", async () => {
  const catalogue = await new AgentCatalogue().load();
  const registry = createCommandRegistry({ catalogue });
  const appTarget = async () => ({ target: { appId: "org.appmage.Browser", windowInstanceId: "shared-org.appmage.Browser" } });
  const out = await registry.resolve({ cmd: "ui act", args: { target: { app: "org.appmage.Browser" }, kind: "command", id: "browser.page.type", value: { ref: 1, value: "corpus.test" } } }, { appTarget });
  assert.equal(out.ops?.[0]?.args?.target?.windowInstanceId, "shared-org.appmage.Browser", JSON.stringify(out));
  assert.equal(out.ops[0].args.id, "browser.page.type");
  // The app's id before the command's is the same command.
  const prefixed = await registry.resolve({ cmd: "ui act", args: { target: { appId: "org.appmage.Browser" }, kind: "command", id: "org.appmage.Browser:browser.page.type", value: { ref: 1, value: "corpus.test" } } }, { appTarget });
  assert.equal(prefixed.ops?.[0]?.args?.id, "browser.page.type", JSON.stringify(prefixed));
  // A made-up id gets the app's commands close to it.
  const near = await registry.resolve({ cmd: "ui act", args: { target: { app: "org.appmage.Browser" }, kind: "command", id: "browser.type", value: "corpus.test" } }, { appTarget });
  assert.equal(near.result?.code, "UNKNOWN_ENTRY");
  assert.ok(near.result.didYouMean.includes("app:org.appmage.Browser:browser.page.type"), JSON.stringify(near.result));
});

test("a call fills through the gated tool without a hand-off (g.acct.type-it)", async () => {
  const registry = createCommandRegistry({ catalogue: await new AgentCatalogue().load() });
  const out = await registry.resolve({ cmd: "secrets fill", args: { name: "Corpus Shop" } }, { grants: VOICE_GRANTS, notGrantedHint: PROFILES.voice.notGrantedHint });
  assert.deepEqual(out.ops?.map(op => op.tool), ["secret_fill"]);
  assert.equal(out.result?.sayWhenHandedOver, undefined);
});

test("without a written summary, the newest notifications come with the counts (g.notif.read4)", async () => {
  const appServer = { getService: async () => null, io: { emit() {}, to: () => ({ emit() {} }) } };
  const service = new OSNotificationService(appServer, {});
  service.contextManager = { get: () => "public" };
  service.configService = { getSettings: async () => ({}), updateSettingsStrict: async (_n, update) => update({}) };
  await service.addNotification({ title: "Meeting moved", text: "Design review is now at 3 pm", appName: "Calendar", toast: false });
  await service.addNotification({ title: "Your code is 481920", text: "do not share", appName: "Bank", sensitive: true });
  const out = await service.summarizeAll();
  assert.equal(out.ai, false);
  assert.deepEqual(out.latest, [{ app: "Calendar", title: "Meeting moved", text: "Design review is now at 3 pm" }]);
});
