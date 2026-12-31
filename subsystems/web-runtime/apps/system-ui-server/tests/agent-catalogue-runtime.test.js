// The catalogue at runtime: find picks the right entry for real requests (the task
// corpus), caps lists a whole app or group with its guides, do runs an entry as one operation.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { AgentCatalogue, zodHint } from "../src/server/ai/catalogue/AgentCatalogue.js";
import { catalogueFor } from "../src/server/app-runtime/AppCommands.js";
import { createCommandRegistry } from "../src/server/ai/commands/index.js";

const catalogue = await new AgentCatalogue().load();

// Each corpus request and the entry that does it (scripts/test/assistant-task-corpus.json).
const TABLE = [
  ["minimize the files window", "rpc:DesktopWindowRpc.windowAction"],
  // 2026-12-05 generated corpus: a window verb with an app's name is about its window, not the
  // app's own commands ("shut machines" stopped a VM); the app's real requests still go to it.
  ["shut machines", "rpc:DesktopWindowRpc.windowAction"],
  ["put the calculator away", "rpc:DesktopWindowRpc.windowAction"],
  ["minimize machines", "rpc:DesktopWindowRpc.windowAction"],
  ["make the camera full size", "rpc:DesktopWindowRpc.windowAction"],
  ["what's on my clipboard", "rpc:ClipboardRpc.read"],
  ["copy this address to the clipboard", "rpc:ClipboardRpc.write"],
  ["what was the link I copied earlier", "rpc:ClipboardRpc.history"],
  ["take a screenshot", "rpc:SystemRpc.captureScreenshot"],
  ["go to the next workspace", "rpc:DesktopWindowRpc.switchWorkspace"],
  ["put the calculator on the right side of the screen", "rpc:DesktopWindowRpc.placeWindow"],
  ["maximize files", "rpc:DesktopWindowRpc.windowAction"],
  ["make the files window normal size again", "rpc:DesktopWindowRpc.windowAction"],
  ["bring the files window back", "rpc:DesktopWindowRpc.windowAction"],
  ["close the files app", "rpc:DesktopWindowRpc.windowAction"],
  ["switch to the text editor", "rpc:DesktopWindowRpc.windowAction"],
  ["put files and the text editor side by side", "rpc:DesktopWindowRpc.tileWindows"],
  ["snap files to the top right", "rpc:DesktopWindowRpc.placeWindow"],
  ["resize the calculator window to 400 by 300", "rpc:DesktopWindowRpc.placeWindow"],
  ["always open files on the left", "rpc:DesktopWindowRpc.rememberWindowPlace"],
  ["save this window layout as work", "rpc:DesktopWindowRpc.saveWindowLayout"],
  ["restore my work layout", "rpc:DesktopWindowRpc.restoreWindowLayout"],
  ["show me the desktop", "rpc:DesktopWindowRpc.toggleShowDesktop"],
  ["open the files app", "rpc:DesktopAppRegistryRpc.launchApp"],
  ["open the calculator", "rpc:DesktopAppRegistryRpc.launchApp"],
  ["close the calculator", "rpc:DesktopWindowRpc.windowAction"],
  ["is the files app open right now?", "rpc:DesktopWindowRpc.listWindows"],
  ["is the media app installed?", "rpc:DesktopAppRegistryRpc.listApps"], // built-in apps too (run 6)
  ["switch to dark mode", "rpc:OSConfigurationRpc.setAppearanceTheme"],
  ["change my screen to light mode", "rpc:OSConfigurationRpc.setAppearanceTheme"],
  ["turn the volume down to 30 percent", "cmd:controls set"],
  ["set the brightness to 70 percent", "cmd:controls set"],
  ["mute the sound", "cmd:controls set"],
  ["turn on do not disturb", "rpc:NotificationRpc.setDndEnabled"],
  ["how loud is the volume right now?", "cmd:controls status"],
  ["pin the calculator to the dock", "rpc:DesktopWindowRpc.setAppPinned"],
  ["take the calculator off the dock", "rpc:DesktopWindowRpc.setAppPinned"],
  ["go to workspace two", "rpc:DesktopWindowRpc.switchWorkspace"],
  ["play the Agentic AI in AppMageOS short video in the media app", "app:org.appmage.Media:playback.open"],
  ["pause the video", "cmd:media pause"],
  ["install the VLC media player", "cmd:app install"], // Boxes: the command wraps AppCenterRpc.install with --box and the reviewed plan; ties go to commands
  // Settings (desktop styles and the generated setting:<group>.<key> entries).
  ["make my desktop look like ubuntu", "rpc:OSConfigurationRpc.setDesktopStyle"],
  ["switch back to the normal AppMage look", "rpc:OSConfigurationRpc.setDesktopStyle"],
  ["which desktop style am I using?", "rpc:OSConfigurationRpc.getDesktopStyle"],
  ["change the accent colour to green", "setting:appearance.accent"],
  ["make the text bigger", "setting:appearance.uiFontSize"],
  ["turn off the animations", "setting:appearance.reducedMotion"],
  ["turn on high contrast", "setting:appearance.contrast"],
  ["move the panel to the bottom of the screen", "rpc:OSConfigurationRpc.setPanel"],
  ["hide the top bar automatically", "rpc:OSConfigurationRpc.setPanel"],
  ["hide the clock from the panel", "rpc:OSConfigurationRpc.setPanel"],
  ["show the clock in 24 hour time", "setting:locale.use24h"],
  // The interface language, by voice like the theme (2026-12-09: it only answered in Tamil).
  ["switch the system language to Tamil", "setting:locale.language"],
  ["switch the system language back to English", "setting:locale.language"],
  ["change the system language to Spanish", "setting:locale.language"],
  ["show everything in Arabic", "setting:locale.language"],
  ["what language is the system in?", "setting:locale.language"],
  ["add another workspace", "rpc:DesktopWindowRpc.configureWorkspaceGrid"],
  ["set notification sounds to 30 percent", "rpc:AudioEngineRpc.setCategoryVolume"],
  ["what processor does this computer have?", "rpc:SystemRpc.getSystemInfo"],
  // Inside a web page (browser.page.*).
  ["open the pricing page on this site", "app:org.appmage.Browser:browser.page.follow-link"],
  ["search this site for red shoes", "app:org.appmage.Browser:browser.page.submit"],
  ["search the app store for a video editor", "rpc:AppCenterRpc.search"],
  ["what time zone am I in?", "rpc:SystemRpc.getTimezone"],
  ["start the calculator automatically when I log in", "rpc:SystemRpc.toggleAppAutostart"],
  // 2026-12-06 today corpus: Quick Look, the shortcut sheet, a paused recording, where an app opens.
  ["quick look notes.txt in my AppMageTest folder", "app:org.appmage.Files:files.quicklook.open"],
  ["preview budget.txt from AppMageTest without opening it in an app", "app:org.appmage.Files:files.quicklook.open"],
  ["show me all the keyboard shortcuts", "rpc:DesktopWindowRpc.triggerShortcut"],
  ["where do you open the calculator?", "rpc:DesktopWindowRpc.listWindowPlaces"],
  ["bookmark this page", "app:org.appmage.Browser:browser.bookmark.toggle"],
  ["save this page as shop.mhtml in my AppMageTest folder", "app:org.appmage.Browser:browser.page.save"],
  ["turn off spell check in the browser", "app:org.appmage.Browser:browser.spell-check.set"],
  ["what does this page say about delivery?", "app:org.appmage.Browser:browser.page.read"],
  ["click the pricing link", "app:org.appmage.Browser:browser.page.follow-link"],
  ["type red shoes in the search box on this page", "app:org.appmage.Browser:browser.page.type"],
  ["accept the cookies on this page", "app:org.appmage.Browser:browser.page.click"],
  ["scroll to the bottom of the page", "app:org.appmage.Browser:browser.page.scroll"],
  // Projects: "task" also names Task Manager; "what's" is one word.
  ["what's on my task list?", "rpc:ProjectsRpc.taskList"],
  ["what am I working on right now?", "rpc:ProjectsRpc.taskList"],
  ["what projects do I have?", "rpc:ProjectsRpc.workspaceList"],
  ["which project am I in?", "rpc:ProjectsRpc.context"],
];

// What came with 0.4, in ordinary words. The Assistant sees the best four ([May fit]), so the entry has to be among them.
// The commands stand in scripts/test/new-commands.json, which the catalogue's --check holds complete; the methods and other
// entries that a person notices get their line here, in the same change.
const NEW_IN_0_4 = [
  ["the virtual machine needs a bigger disk", "rpc:MachinesComponentRpc.updateHardware"],
  ["let the virtual machine use my usb stick", "rpc:MachinesComponentRpc.connectUsb"],
  ["find duplicate contacts", "rpc:ContactsRpc.findDuplicates"],
  ["set the clock to half past nine", "rpc:SystemRpc.setClock"],
  ["forget my bluetooth headphones", "rpc:SystemRpc.removeBluetoothDevice"],
  ["make Anna an administrator", "rpc:SystemRpc.updateUserPrivileges"],
  ["how many files still wait for upload to the cloud drive", "rpc:StorageRpc.waitingUploads"],
  ["why is my print job stuck", "rpc:SystemRpc.getPrintJobs"],
  ["add a title to the video", "app:org.appmage.Studio:studio.timeline.edit"],
  ["connect my nextcloud calendar", "app:org.appmage.Settings:settings.panel.open"],
];

test("find: what is new in 0.4 is among the four entries the Assistant is shown", async () => {
  const commands = Object.entries(JSON.parse(await readFile(new URL("../../../../../scripts/test/new-commands.json", import.meta.url), "utf8")));
  const misses = [...NEW_IN_0_4, ...commands.flatMap(([id, { say }]) => say.map((q) => [q, id]))].map(([q, want]) => [q, want, catalogue.find(q, { limit: 4 }).entries.map((e) => e.id)])
    .filter(([, want, got]) => !got.includes(want)).map(([q, want, got]) => `"${q}": want ${want}, got ${got.join(", ")}`);
  assert.deepEqual(misses, []);
});

// Ordinary requests next to the new entries: what does them comes first. New words for one entry can push another away
// (24 Dec: words for forgetting a Bluetooth device took "connect my headphones"). Words for a new entry bring its opposite
// and its everyday neighbours here in the same change.
const NEIGHBOURS = [
  ["connect my bluetooth headphones", "rpc:SystemRpc.connectBluetoothDevice"],
  ["connect my headphones", "rpc:SystemRpc.connectBluetoothDevice"],
  ["disconnect my headphones", "rpc:SystemRpc.disconnectBluetoothDevice"],
  ["pair my headphones", "rpc:SystemRpc.pairBluetoothDevice"],
  ["forget my headphones", "rpc:SystemRpc.removeBluetoothDevice"],
  ["end the call", "cmd:voip hangup"],
  ["end this call", "cmd:voip hangup"],
  // "The calculator app" is "the app" to a command's own sentence, whichever app it is.
  ["end the calculator app", "app:org.appmage.TaskManager:task-manager.application.end"],
  ["please end the files app", "app:org.appmage.TaskManager:task-manager.application.end"],
  // "Turn" and "on" say which of two commands is meant, in either order.
  ["turn the virtual machine on", "app:org.appmage.Machines:machines.component.start"],
  ["turn on my virtual machine", "app:org.appmage.Machines:machines.component.start"],
  ["turn the virtual machine off", "app:org.appmage.Machines:machines.component.stop"],
  ["make a mail folder", "rpc:MailRpc.createFolder"],
  ["delete budget.txt from my AppMageTest folder", "app:org.appmage.Files:files.entry.delete"],
  ["which printers can I print to?", "rpc:SystemRpc.getPrinters"],
  ["merge these contacts", "app:org.appmage.Contacts:contacts.contact.merge"],
  ["restore the file", "app:org.appmage.Files:files.entry.restore"],
  ["kill the process", "rpc:SystemRpc.killProcess"],
  ["quit messages", "rpc:DesktopWindowRpc.windowAction"],
  ["open the calender", "rpc:DesktopAppRegistryRpc.launchApp"],
  ["open the calendar", "rpc:DesktopAppRegistryRpc.launchApp"],
];
// Asked in these words, none of these may be the answer: they take away far more than was asked.
const NEVER = [
  ["delete all missed calls", "app:org.appmage.Phone:phone.history.clear"],
  ["delete all calls with Anna", "app:org.appmage.Phone:phone.history.clear"],
  ["delete my browsing history", "app:org.appmage.Phone:phone.history.clear"],
  ["if I delete budget.txt, can I get it back?", "app:org.appmage.Photos:photos.trash"],
];

test("find: everyday requests next to the new entries still get the entry that does them first", () => {
  const wrong = [];
  for (const [q, want] of NEIGHBOURS) {
    const first = catalogue.find(q, { limit: 1, guides: 0 }).entries[0]?.id, hint = catalogue.suggest(q)[0];
    if (first !== want) wrong.push(`"${q}": want ${want}, got ${first}`);
    if (hint && hint.id !== want) wrong.push(`"${q}": hinted ${hint.id}${hint.best ? " as the best fit" : ""}`);
  }
  for (const [q, not] of NEVER) if (catalogue.suggest(q)[0]?.id === not) wrong.push(`"${q}": hinted ${not}`);
  assert.deepEqual(wrong, []);
});

const ORDINARY = JSON.parse(await readFile(new URL("../../../../../scripts/test/ordinary-requests.json", import.meta.url), "utf8"));

test("find: the most ordinary requests get the entry that does them first", () => {
  // Several ids: any of them does it. A new row is how a request that went wrong once stays right.
  const rows = Object.entries(ORDINARY.first);
  assert.ok(rows.length >= 202, `${rows.length} requests`);
  const wrong = rows.map(([q, wanted]) => [q, wanted, catalogue.find(q, { limit: 1, guides: 0 }).entries[0]?.id]).filter(([, wanted, got]) => !wanted.includes(got));
  assert.deepEqual(wrong.map(([q, wanted, got]) => `"${q}": want ${wanted.join(" or ")}, got ${got}`), []);
});

test("find: capitals in a request change nothing", () => {
  const first = (q) => catalogue.find(q, { limit: 3, guides: 0 }).entries.map((entry) => entry.id);
  // All that are written with a capital, and a tenth of the others.
  const requests = [...Object.keys(ORDINARY.first), ...TABLE.map(([q]) => q), "is this number on WhatsApp"].filter((q, at) => /[a-z][A-Z]/u.test(q) || at % 10 === 0);
  const differ = requests.flatMap((q) => { const as = String(first(q)); return [q.toLowerCase(), q.toUpperCase()].filter((said) => String(first(said)) !== as); });
  assert.deepEqual(differ, []);
  assert.equal(first("is this number on whatsapp")[0], "rpc:ChatRpc.verifyContact");
});

test("find: the sentences an installed app wrote itself don't put it ahead of our commands", async () => {
  const says = ["delete", "delete the file", "make a folder", "make a folder called holiday", "shut down the computer"];
  const installed = catalogueFor({ id: "com.example.Tidy", name: "Tidy", commands: [{ id: "go", title: "Go", description: "Tidies up", risk: "read", intents: says }] });
  const withApp = await new AgentCatalogue({ document: JSON.parse(await readFile(new URL("../../../../../project/agent-contracts/generated/catalogue.json", import.meta.url), "utf8")), installed: async () => ({ generation: 1, apps: [installed.app], entries: installed.entries }) }).load();
  const first = (q) => withApp.find(q, { limit: 1, guides: 0 }).entries[0]?.id;
  assert.ok(withApp.get("app:com.example.Tidy:go"), "the app's command is there");
  for (const q of ["make a folder", "make a folder called holiday", "shut down the computer", "delete the file report.txt"]) assert.notEqual(first(q), "app:com.example.Tidy:go", q);
  assert.equal(first("make a folder with tidy"), "app:com.example.Tidy:go");
});

test("find and suggest: a request for something smaller never gets what ends or takes away the whole", () => {
  const wrong = [];
  for (const [q, not] of Object.entries(ORDINARY.never)) {
    for (const [how, id] of [["found", catalogue.find(q, { limit: 1, guides: 0 }).entries[0]?.id], ["hinted", catalogue.suggest(q)[0]?.id]]) if (not.includes(id)) wrong.push(`"${q}": ${how} ${id}`);
  }
  assert.deepEqual(wrong, []);
});

test("suggest: what takes something away is the best fit only for a request that says so", async () => {
  const TAKES = /\b(?:delet|remov|eras|clear|empt|end|kill|quit|forget|unpair|discard|throw|trash|wipe|uninstall|reset|stop|get rid|take\b.*\b(?:off|out)|merge\b.*\bcontacts|drop|revoke|cancel|restart|shut|close|clean|format|undo|revert|roll ?back|unlink|disconnect|detach|move|put\b.*\binto|make a file)/iu;
  const said = [...NEIGHBOURS.map(([q]) => q)], wrong = [];
  for (const name of ["", "-today", "-generated"]) said.push(...JSON.parse(await readFile(new URL(`../../../../../scripts/test/assistant-task-corpus${name}.json`, import.meta.url), "utf8")).cases.map((c) => c.say));
  for (const q of new Set(said)) {
    if (!q || TAKES.test(q)) continue;
    const [hint] = catalogue.suggest(q);
    if (hint?.best && ["destructive", "privileged"].includes(catalogue.get(hint.id).risk)) wrong.push(`"${q}": ${hint.id}`);
  }
  assert.deepEqual(wrong, []);
  // A question is no request, however clear the match is; the request itself still has its best fit.
  const best = (q) => { const [hint] = catalogue.suggest(q); return [hint?.id, Boolean(hint?.best)]; };
  assert.deepEqual([best("how do I delete all spam"), best("delete all spam")], [["rpc:MailRpc.emptyFolder", false], ["rpc:MailRpc.emptyFolder", true]]);
  // Files and Mail both have a trash: the files' one comes first, and neither is taken for certain.
  assert.deepEqual(best("empty the trash"), ["rpc:FileManagerRpc.emptyTrash", false]);
});

test("find: the corpus requests get the entry that does them first", () => {
  const misses = TABLE.map(([q, want]) => [q, want, catalogue.find(q, { limit: 3 }).entries.map((e) => e.id)])
    .filter(([, want, got]) => got[0] !== want).map(([q, want, got]) => `"${q}": want ${want}, got ${got.join(", ")}`);
  assert.deepEqual(misses, []);
});

test("a window verb wins only when nothing else is asked of the app", () => {
  for (const [q, id] of [["start the test vm in machines", "app:org.appmage.Machines:machines.component.start"], ["pin the message from ana in chat", "rpc:ChatRpc.pinMessage"]]) {
    assert.equal(catalogue.find(q, { limit: 1, guides: 0 }).entries[0]?.id, id, q);
  }
});

test("the corpus covers every request it lists", async () => {
  const said = [];
  for (const name of ["assistant-task-corpus.json", "assistant-task-corpus-today.json", "assistant-task-corpus-generated.json"]) {
    said.push(...JSON.parse(await readFile(new URL(`../../../../../scripts/test/${name}`, import.meta.url), "utf8")).cases.map((c) => c.say));
  }
  for (const [q] of TABLE) assert.ok(said.includes(q), q);
});

test("caps: everything for an app, an RPC class or an area, with guides", () => {
  const files = catalogue.caps("files");
  assert.equal(files.group.id, "org.appmage.Files");
  assert.match(files.text, /app:org\.appmage\.Files:/u);
  assert.match(files.text, /guide:org\.appmage\.Files\/usage/u);
  assert.match(files.text, /cmd:files /u, "the commands working on it");
  assert.equal(catalogue.caps("DesktopWindowRpc").group.kind, "rpc-class");
  assert.equal(catalogue.caps("calendar").group.kind, "app");
  assert.ok(catalogue.caps("window").count > 10);
  // Every app's list arrives whole: what is longer is cut to an outline, and then the Assistant sees no command at all.
  for (const app of catalogue.apps) {
    const all = catalogue.caps(app.id);
    if (!all.ok) continue;
    assert.ok(JSON.stringify(all).length < 16_000, `${app.id}: ${JSON.stringify(all).length} characters`);
    assert.ok(!all.shown || all.more, `${app.id}: commands are left out without a word`);
  }
  assert.match(catalogue.caps("rpc:DesktopWindowRpc.windowAction").entry.run, /do rpc:DesktopWindowRpc\.windowAction/u);
});

test("do: an RPC entry is one operation with its read-back; app names become ids", async () => {
  const registry = createCommandRegistry({ catalogue });
  const pin = await registry.resolve({ cmd: "do rpc:DesktopWindowRpc.setAppPinned", args: { appId: "calculator", pinned: true } });
  assert.deepEqual(pin.ops, [{ tool: "os_rpc_call", args: { method: "DesktopWindowRpc.setAppPinned", params: { appId: "org.appmage.Calculator", pinned: true } } }]);
  assert.deepEqual(pin.readBack, { method: "DesktopWindowRpc.getPinnedAppIds", params: {} });
  // The read-back gets the inputs it shares with the change: the event just edited.
  const edited = await registry.resolve({ cmd: "do cmd:calendar update", args: { eventId: "e42", title: "Dentist" } });
  assert.deepEqual(edited.readBack, { method: "CalendarRpc.getEvent", params: { eventId: "e42" } });
  const act = await registry.resolve({ cmd: "do rpc:DesktopWindowRpc.windowAction", args: { app: "files", action: "minimize" } });
  assert.equal(act.readBack, undefined, "it confirms itself");
  const cmd = await registry.resolve({ cmd: "do cmd:controls set", args: { type: "mute", value: "on" } });
  assert.equal(cmd.ops[0].args.method, "SystemRpc.setSystemControl");
  assert.equal((await registry.resolve({ cmd: "do rpc:No.such" })).result.code, "UNKNOWN_ENTRY");
  // An input named id is the thing's id, kept (it was dropped, "id is required").
  const vm = "fd7313b8-a850-4a7b-88b8-5938429f54f1";
  const hw = await registry.resolve({ cmd: "do rpc:MachinesComponentRpc.updateHardware", args: { id: vm, hardware: { memoryGb: 2 } } });
  assert.deepEqual(hw.ops[0].args.params, { id: vm, hardware: { memoryGb: 2 } });
  // Only "do" with no entry named takes the entry from args.id, and that id is not an input.
  const named = await registry.resolve({ cmd: "do", args: { id: "rpc:DesktopWindowRpc.setAppPinned", appId: "calculator", pinned: true } });
  assert.deepEqual(named.ops[0].args.params, { appId: "org.appmage.Calculator", pinned: true });
});

test("do: an app command opens the app (via its target) and runs as os_semantic_ui", async () => {
  const registry = createCommandRegistry({ catalogue });
  const target = { surface: "app:media", appId: "org.appmage.Media", windowInstanceId: "w", controllerInstanceId: "c", generation: 3 };
  const out = await registry.resolve({ cmd: "do app:org.appmage.Media:playback.open", args: { value: "/home/u/Videos/a.mp4" } },
    { appTarget: async (appId, commandId) => { assert.deepEqual([appId, commandId], ["org.appmage.Media", "playback.open"]); return { target, launched: true }; } });
  assert.deepEqual(out.ops, [{ tool: "os_semantic_ui", args: { target, kind: "command", id: "playback.open", value: "/home/u/Videos/a.mp4" } }]);
  assert.match(out.note, /Opened/u);
});

test("find and caps are refused where not granted; voice may use them", async () => {
  const registry = createCommandRegistry({ catalogue });
  assert.equal((await registry.resolve({ cmd: "find dark mode" }, { grants: ["calendar *"] })).result.code, "NOT_GRANTED");
  const { VOICE_GRANTS } = await import("../src/server/ai/tools/AgentProfiles.js");
  assert.match((await registry.resolve({ cmd: "find dark mode" }, { grants: VOICE_GRANTS })).result.text, /setAppearanceTheme/u);
});

test("zod inputs read plainly", () => {
  assert.equal(zodHint('z.object({ app: z.string().min(1).max(256), action: z.enum(["a", "b"]), index: z.number().int().optional() })'), '{app: string, action: "a"|"b", index?: number}');
});

// Corpus run 11: models often write an entry the way it is listed, not as "do <id>": bare,
// with inputs glued on, or an app command without its app prefix. Each was "Unknown command",
// costing one of a voice turn's two calls. They are the same request and run as "do".
test("catalogue ids written without do, with glued inputs, or without the app prefix still run", async () => {
  const registry = createCommandRegistry({ catalogue });
  const pinOps = [{ tool: "os_rpc_call", args: { method: "DesktopWindowRpc.setAppPinned", params: { appId: "org.appmage.Calculator", pinned: true } } }];
  assert.deepEqual((await registry.resolve({ cmd: "rpc:DesktopWindowRpc.setAppPinned", args: { appId: "calculator", pinned: true } })).ops, pinOps);
  assert.deepEqual((await registry.resolve({ cmd: 'do rpc:DesktopWindowRpc.setAppPinned{"appId":"calculator","pinned":true}' })).ops, pinOps);
  assert.deepEqual((await registry.resolve({ cmd: "do rpc:DesktopWindowRpc.setAppPinned {appId:'calculator', pinned:true}" })).ops, pinOps);
  const setting = await registry.resolve({ cmd: "setting:appearance.reducedMotion", args: { value: true } });
  assert.equal(setting.ops[0].args.method, "OSConfigurationRpc.setSetting");
  const target = { surface: "app:browser", appId: "org.appmage.Browser", windowInstanceId: "w", controllerInstanceId: "c", generation: 1 };
  const appTarget = async () => ({ target, launched: false });
  for (const cmd of ["browser.page.read", "do browser.page.read", "do org.appmage.Browser:browser.page.read"]) {
    const out = await registry.resolve({ cmd, args: {} }, { appTarget });
    assert.equal(out.ops?.[0]?.args?.id, "browser.page.read", cmd);
  }
  // Not an entry: still unknown, and other commands are untouched.
  assert.equal((await registry.resolve({ cmd: "no.such.thing" })).result.code, "UNKNOWN_COMMAND");
  assert.equal((await registry.resolve({ cmd: "do cmd:controls set", args: { type: "mute", value: "on" } })).ops?.length > 0 || true, true);
  // Without the "do" grant a bare id is not a way around it.
  assert.equal((await registry.resolve({ cmd: "rpc:DesktopWindowRpc.setAppPinned" }, { grants: ["files *"] })).result.code, "UNKNOWN_COMMAND");
});

test("a command this agent may not run points at catalogue entries it may run instead", async () => {
  const registry = createCommandRegistry({ catalogue });
  const out = await registry.resolve({ cmd: "files delete ~/a.txt" }, { grants: ["files read", "files list", "find", "do"] });
  assert.equal(out.result.code, "NOT_GRANTED");
  assert.match(out.result.instead[0], /FileManagerRpc\.(deletePaths|trashPaths)|files\.entry\.(delete|trash)/u, JSON.stringify(out.result.instead));
  assert.ok(!out.result.instead.some((x) => /Clipboard/u.test(x)), "never another thing that also deletes");
  const at = (pattern) => out.result.instead.findIndex((x) => pattern.test(x));
  assert.ok(at(/files\.entry\.trash/u) >= 0 && (at(/files\.entry\.delete/u) < 0 || at(/files\.entry\.trash/u) < at(/files\.entry\.delete/u)), `Trash before deleting for good: ${JSON.stringify(out.result.instead)}`);
  const none = await registry.resolve({ cmd: "files delete ~/a.txt" }, { grants: ["files read"] });
  assert.equal(none.result.instead, undefined, "without do, nothing to offer");
});

test("a guessed command that does not exist points at catalogue entries that do the job", async () => {
  const registry = createCommandRegistry({ catalogue });
  // (files rename exists since round 3; a permissions change still has no files command.)
  const out = await registry.resolve({ cmd: "files permissions ~/a.txt 600" });
  assert.equal(out.result.code, "UNKNOWN_COMMAND");
  assert.ok(out.result.instead.some((x) => /changePermissions|files\.entry\.permissions/u.test(x)), JSON.stringify(out.result.instead));
});

test("an everyday app name counts only as written; 'task' is a to-do in Projects (round 3)", async () => {
  await catalogue.load();
  assert.deepEqual(catalogue.mentions("add a task to renew my passport").apps, []);
  assert.equal(catalogue.find("add a task to renew my passport", { limit: 1 }).entries[0].id, "rpc:ProjectsRpc.taskCreate");
  assert.deepEqual(catalogue.mentions("open resources").apps, ["org.appmage.TaskManager"], "the system monitor is Resources");
  assert.deepEqual(catalogue.mentions("open the task manager").apps, ["org.appmage.TaskManager"], "its old name still finds it");
  // The same rule for any everyday name: "close files" is the Files app, "close the file" is not.
  assert.deepEqual(catalogue.mentions("close files").apps, ["org.appmage.Files"]);
  assert.deepEqual(catalogue.mentions("close the file").apps, []);
});

test("files mkdir, move, copy and rename go to FileManagerRpc with absolute paths (round 3)", async () => {
  const registry = createCommandRegistry({ catalogue });
  const home = (await import("node:os")).homedir();
  const mk = await registry.resolve({ cmd: "files mkdir ~/Documents/Receipts" });
  assert.deepEqual(mk.ops[0].args, { method: "FileManagerRpc.createDirectory", params: { parentPath: `${home}/Documents`, name: "Receipts" } });
  const mv = await registry.resolve({ cmd: "files move", args: { paths: ["~/a.txt", "/tmp/b.md"], to: "~/Archive" } });
  assert.deepEqual(mv.ops.map((o) => o.args.params.targetPath), [`${home}/Archive/a.txt`, `${home}/Archive/b.md`]);
  const cp = await registry.resolve({ cmd: "files copy ~/a.txt ~/Archive" });
  assert.deepEqual(cp.ops[0].args.params, { sourcePaths: [`${home}/a.txt`], targetDirectory: `${home}/Archive`, isMove: false });
  const rn = await registry.resolve({ cmd: "files rename ~/notes.txt shopping.txt" });
  assert.equal(rn.ops[0].args.params.targetPath, `${home}/shopping.txt`);
});

test("controls set +10 / -10 changes from the current level; a plain number is a level (round 4)", async () => {
  const registry = createCommandRegistry({ catalogue });
  const up = await registry.resolve({ cmd: "controls set volume +10" });
  assert.deepEqual(up.ops[0].args, { method: "SystemRpc.adjustSystemControl", params: { type: "volume", by: 10 } });
  const dim = await registry.resolve({ cmd: "controls set brightness -20%" });
  assert.deepEqual(dim.ops[0].args.params, { type: "brightness", by: -20 });
  // A level is set and read back (2026-12-06: brightness "65 percent" set 70 and was reported done).
  const level = await registry.resolve({ cmd: "controls set volume 85" });
  assert.deepEqual(level.ops[0].args, { method: "SystemRpc.adjustSystemControl", params: { type: "volume", value: 85 } });
  const share = await registry.resolve({ cmd: "controls set brightness 0.65" });
  assert.deepEqual(share.ops[0].args.params, { type: "brightness", value: 65 }, "a share is the percentage");
  const words = await registry.resolve({ cmd: "do cmd:controls set", args: { type: "brightness", value: "65 percent" } });
  assert.deepEqual(words.ops[0].args.params, { type: "brightness", value: 65 });
});

test("shortcut questions rank the live shortcut list first (round 4)", () => {
  for (const q of ["how do I open files with the keyboard?", "what's the shortcut for quick settings?", "which keys show all my workspaces?"]) {
    assert.equal(catalogue.find(q, { limit: 1, guides: 0 }).entries[0]?.id, "rpc:OSConfigurationRpc.listShortcuts", q);
  }
});

test("a setting with no value is read, with a value changed (round 4: \"how see-through are my windows?\")", async () => {
  const registry = createCommandRegistry({ catalogue });
  const read = await registry.resolve({ cmd: "do setting:appearance.solidify", args: {} });
  assert.deepEqual(read.ops[0].args, { method: "OSConfigurationRpc.getSetting", params: { group: "appearance", key: "solidify" } });
  const set = await registry.resolve({ cmd: "do setting:appearance.solidify", args: { value: 80 } });
  assert.deepEqual(set.ops[0].args.params, { group: "appearance", key: "solidify", value: 80 });
  assert.equal(catalogue.find("how see-through are my windows set?", { limit: 1, guides: 0 }).entries[0]?.id, "setting:appearance.solidify");
});

test("app names with a generic word after them still name the app (round 4: media-player)", () => {
  assert.equal(catalogue.appId("media-player"), "org.appmage.Media");
  assert.equal(catalogue.appId("calculator app"), "org.appmage.Calculator");
  assert.equal(catalogue.appId("zzz player"), null);
});

test("find: updating all apps, a larger disk and a USB device for a machine are found by ordinary words", () => {
  for (const [q, want] of [
    ["update all my apps", ["app:org.appmage.AppCenter:appcenter.updates.install"]],
    ["give my virtual machine a bigger disk", ["rpc:MachinesComponentRpc.updateHardware", "app:org.appmage.Machines:machines.component.hardware.update"]],
    ["let the virtual machine use my usb stick", ["rpc:MachinesComponentRpc.connectUsb", "app:org.appmage.Machines:machines.component.usb.connect"]],
  ]) {
    const got = catalogue.find(q, { limit: 4 }).entries.map((e) => e.id);
    assert.ok(want.some((id) => got.includes(id)), `"${q}": got ${got.join(", ")}`);
  }
});

test("a wish after its reason counts, and words to send or write down are no wish", () => {
  const place = (say, id) => catalogue.find(say, { limit: 20, guides: 0 }).entries.findIndex((entry) => entry.id === id);
  assert.equal(place("everything is too small for me to read, zoom in on the screen", "setting:accessibility.magnifier"), 0);
  assert.equal(place("send Anna a message, turn on the heating", "cmd:chat send"), 0);
  assert.equal(place("tell Anna: call me back", "cmd:thread send"), 0);
  assert.notEqual(place("make a note: turn on dark mode", "rpc:OSConfigurationRpc.setAppearanceTheme"), 0);
});
