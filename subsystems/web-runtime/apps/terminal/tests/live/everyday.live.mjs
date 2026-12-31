// Terminal, every job as a person does it: tabs, the find bar, settings, zoom, another window, copy and paste, typing.
// Each job is also done the Assistant's way, has a failure case and is looked at after opening again. Only tabs of this
// run are typed into and closed; what was typed is read back from files in a folder of its own. The settings are put
// back, and so are the words that were on the clipboard.
// Run: just test-apps-live --instance <n> --app org.appmage.Terminal
import assert from "node:assert/strict";
import { chown, mkdtemp, readFile, rm, stat } from "node:fs/promises";
import path from "node:path";
import { LiveApp } from "./live-app.mjs";

const app = new LiveApp({ uid: process.argv[2], appId: "org.appmage.Terminal", name: "Terminal" });
const word = `tl${Date.now().toString(36)}`;
const { home } = await app.rpc("FileManagerRpc.getUserDirectories");
const folder = await mkdtemp(path.join(home, "appmage-live-terminal-"));
await chown(folder, Number(app.uid), (await stat(home)).gid);
app.cleanup(() => rm(folder, { recursive: true, force: true }));

const read = async (id, input = {}) => { const now = await app.assistant("app.state.read", { id, input }); return now.value ?? now; };
const state = () => read("terminal.state");
const tabs = async () => (await state()).sessions;
const front = async () => (await state()).activeSessionId;
const key = (name, more = {}) => ({ action: "key", selector: "body", key: name, ...more });
const both = { ctrl: true, shift: true };
const keys = (...steps) => app.person(steps);
const pause = (ms) => ({ action: "sleep", ms });
const TAB = (id) => `.oas-tab[data-tab-id=${JSON.stringify(id)}]`;
const SCREEN = ".xterm-screen", FIND = ".otp-search input";
const visible = async (selector) => (await app.person([{ action: "eval", code: `return [...document.querySelectorAll(${JSON.stringify(selector)})].some((e) => e.getClientRects().length);` }]))[0];
/** Types a line into the tab in front, as a person does: a click into it, then the keys. */
const say = async (line) => { await app.person([{ action: "click", selector: SCREEN }]); app.used.real += 1; await app.hands.do([{ text: line }, { key: "Enter" }, { wait: 0.4 }]); };
const written = (name, what) => app.until(async () => (await readFile(path.join(folder, name), "utf8").catch(() => "")).trim() || null, what || `${name} was not written`, 15_000);
/** What the shell of the tab in front answers. */
let asked = 0;
const answer = async (command) => { const name = `answer${asked += 1}`; await say(`${command} > ${folder}/${name}`); return written(name); };
const made = new Set();
const newTab = async (open) => {
  const known = new Set((await tabs()).map((tab) => tab.id));
  await open();
  const tab = await app.until(async () => (await tabs()).find((item) => !known.has(item.id)), "No new tab came");
  made.add(tab.id);
  await app.until(async () => (await state()).ready && (await front()) === tab.id, "The new tab is not in front");
  await app.person([pause(1500)]);
  return tab.id;
};
const asking = async () => (await read("terminal.request")).request;
const refused = (command, input) => assert.rejects(app.assistant(command, input), `${command} took ${JSON.stringify(input)}`);
/** One entry of the open menu, which the desktop draws above the window. */
const entry = (text) => app.overlay([{ action: "click", selector: ".os-context-menu .menu-item-left span, .os-context-menu .menu-item-left", words: text, timeout: 10_000 }, pause(300)]);
const plus = () => newTab(async () => { await app.person([{ action: "click", selector: ".oas-add-tab-button" }]); await entry("Local terminal"); });
/** The window's own menu: first the group, when it is in one, then the entry. */
const menu = async (...way) => { await app.person([{ action: "click", selector: ".oas-menu-button" }]); for (const text of way) await entry(text); };
/** Right-click on a tab, then the entry with this text. */
const tabMenu = async (id, text) => {
  await app.person([{ action: "contextmenu", selector: TAB(id), at: [12, 12] }]);
  await app.overlay([{ action: "click", selector: ".os-context-menu [data-i18n]", words: text, timeout: 10_000 }]);
};
const pinned = async (id) => !(await visible(`.oas-tab-row[data-tab-id=${JSON.stringify(id)}] .oas-tab-close, ${TAB(id)} .oas-tab-close`));
const rename = async (title) => {
  await keys(key("r", both));
  await app.overlay([{ action: "type", selector: ".oud-input", value: title }, { action: "click", selector: '.oud-actions [data-action="confirm"]' }]);
};
const titleOf = async (id) => (await tabs()).find((tab) => tab.id === id)?.title;
const columns = async () => Number((await answer("stty size")).split(" ")[1]);
const windows = () => app.windows();
/** A second window closes again; the first keeps the keyboard. */
const closeOthers = async (first) => {
  for (const item of (await windows()).filter((one) => one.id !== first.id)) await app.rpc("DesktopWindowRpc.performAction", { id: item.id, action: "close" });
  await app.until(async () => (await windows()).length === 1, "The second window did not close");
  await app.rpc("DesktopWindowRpc.performAction", { id: first.id, action: "focus" });
};

const wordsBefore = await app.rpc("ClipboardRpc.read").then((now) => now?.text ?? null, () => null);
let before = null, first, second, third;
try {
  // ── tabs ──
  await app.test("A new tab with the plus button, and one with the keyboard", { job: ["new-tab", "shared-new-tab"], way: "person" }, async () => {
    await app.openFromLauncher();
    before = (await state()).settings;
    app.whileOpen(() => app.assistant("terminal.settings.set", before));
    first = await plus();
    second = await newTab(() => keys(key("t", both)));
    assert.notEqual(first, second);
  });
  await app.test("Type a command and press Enter", { job: "type-shell-input", way: "person" }, async () => {
    assert.equal(await answer(`echo typed-${word}`), `typed-${word}`);
  });
  await app.test("Rename a tab, then give it its own title back", { job: ["rename-tab", "reset-tab-title"], way: "person" }, async () => {
    await rename(`Name ${word}`);
    await app.until(async () => (await titleOf(second)) === `Name ${word}`, "The tab has another name");
    await menu("Reset Automatic Title");
    await app.until(async () => !(await tabs()).find((tab) => tab.id === second).titleLocked, "The title is still the person's");
  });
  await app.test("Choose a tab with a click and with the keyboard", { job: ["select-tab", "shared-select-tab"], way: "person" }, async () => {
    await app.person([{ action: "click", selector: TAB(first), at: [30, 12] }]);
    await app.until(async () => (await front()) === first, "The first tab is not in front");
    await keys(key("PageDown", { ctrl: true }));
    await app.until(async () => (await front()) === second, "The next tab is not in front");
  });
  await app.test("Find a tab by its name", { job: "search-tabs", way: "person" }, async () => {
    await app.person([{ action: "click", selector: TAB(first), at: [30, 12] }]);
    await rename(`Wanted ${word}`);
    await app.person([{ action: "click", selector: TAB(second), at: [30, 12] }]);
    await keys(key("a", both));
    await app.person([pause(500)]);
    app.used.real += 1;
    await app.hands.do([{ text: `Wanted ${word}` }, { wait: 0.6 }, { key: "Enter" }]);
    await app.until(async () => (await front()) === first, "The tab that was looked for is not in front");
  });
  await app.test("Drag a tab to another place", { job: "reorder-tabs", way: "person" }, async () => {
    const at = async (id) => (await tabs()).findIndex((tab) => tab.id === id);
    const was = [await at(first), await at(second)];
    assert.ok(was[0] < was[1]);
    await app.person([{ action: "drag", selector: TAB(first), onto: TAB(second), from: [30, 12], to: [-6, 12] }]);
    await app.until(async () => (await at(first)) > (await at(second)), "The tab is where it was");
  });
  await app.test("Pin a tab and close the others", { job: ["pin-tab", "close-several-tabs", "close-tab"], way: "person" }, async () => {
    const own = (await tabs()).filter((tab) => !made.has(tab.id)).map((tab) => tab.id);
    for (const id of own) if (!(await pinned(id))) { await tabMenu(id, "Pin Tab"); app.whileOpen(() => app.assistant("app.tab.pin.set", { tabId: id, pinned: false }).catch(() => {})); }
    await tabMenu(first, "Pin Tab");
    await app.until(() => pinned(first), "The tab is not pinned");
    third = await plus();
    await tabMenu(third, "Close Other Tabs");
    await app.until(async () => !(await tabs()).some((tab) => tab.id === second), "The other tab is still there");
    const left = (await tabs()).map((tab) => tab.id);
    assert.ok(left.includes(first) && left.includes(third), "the pinned tab stays");
    await tabMenu(first, "Unpin Tab");
    await app.person([{ action: "click", selector: TAB(third), at: [30, 12] }]);
    await keys(key("w", both));
    await app.until(async () => !(await tabs()).some((tab) => tab.id === third), "The tab is still there");
  });
  await app.test("A tab whose program runs asks before it closes", { job: ["close-tab", "close-several-tabs"], way: "failure" }, async () => {
    const id = await plus();
    await say("sleep 900");
    await keys(key("w", both));
    await app.overlay([{ action: "click", selector: '.oud-actions [data-action="cancel"]' }]);
    await app.person([pause(800)]);
    assert.ok((await tabs()).some((tab) => tab.id === id), "it closed although the answer was Cancel");
    await refused("terminal.tab.close", { sessionId: id });
    await app.hands.do([{ key: "Control+c" }, { wait: 0.5 }]);
    await app.assistant("terminal.tab.close", { sessionId: id });
    await refused("app.tabs.close-scope", { tabId: "none", scope: "others" });
  });

  // ── what is on the screen ──
  await app.test("Find a word on the screen and close the find bar", { job: ["find-open", "find-text"], way: "person" }, async () => {
    third = await plus();
    await say(`echo Needle${word}`);
    await keys(key("f", both));
    await app.until(async () => (await state()).searchOpen, "The find bar did not open");
    await app.person([{ action: "type", selector: FIND, value: `Needle${word}` }, key("Enter"), pause(500)]);
    assert.equal(await visible(FIND), true);
    await keys(key("Escape"));
    await app.until(async () => !(await state()).searchOpen, "The find bar stays open");
  });
  await app.test("Copy a word and paste it into a command", { job: ["copy-selection", "paste-clipboard"], way: "person" }, async () => {
    await say(`clear; echo Copied${word}`);
    await app.person([pause(500), { action: "doubleclick", selector: SCREEN, at: [30, 8] }, key("c", both), pause(700)]);
    assert.equal((await app.rpc("ClipboardRpc.read"))?.text?.trim(), `Copied${word}`);
    app.used.real += 1;
    await app.hands.do([{ text: "echo " }, { key: "Control+Shift+v" }, { wait: 0.8 }, { text: ` > ${folder}/pasted` }, { key: "Enter" }]);
    assert.equal(await written("pasted"), `Copied${word}`);
  });
  await app.test("Clear what was on the screen", { job: "clear-scrollback", way: "person" }, async () => {
    await say(`echo Gone${word}`);
    await say("seq 1 200");
    await keys(key("k", both));
    await app.person([pause(500)]);
    assert.equal((await app.assistant("terminal.find", { query: `Gone${word}` })).found, false);
    assert.equal(await answer(`echo alive`), "alive");
  });
  await app.test("Make the text larger, smaller, and as it was", { job: "zoom", way: "person" }, async () => {
    const was = await columns();
    await menu("Zoom In");
    await menu("Zoom In");
    const large = await columns();
    assert.ok(large < was, `${large} columns instead of fewer than ${was}`);
    await menu("Zoom Out");
    assert.ok((await columns()) > large, "it did not get smaller");
    await menu("Reset Zoom");
    assert.equal(await columns(), was);
  });
  await app.test("Change what happens on closing, the layout and the way of drawing", { job: "change-settings", way: "person" }, async () => {
    const wanted = before.closeBehavior === "restore-fresh" ? ["Keep sessions until logout", "keep-until-logout"] : ["Restore fresh shells", "restore-fresh"];
    await menu("When closing a window", wanted[0]);
    await app.until(async () => (await state()).settings.closeBehavior === wanted[1], "Closing is set as before");
    await menu("Tab layout", "Vertical");
    await app.until(async () => (await state()).settings.tabsOrientation === "vertical", "The tabs are still on top");
    await menu("Tab layout", "Horizontal");
    await app.until(async () => (await state()).settings.tabsOrientation === "horizontal", "The tabs are still at the side");
  });
  await app.test("Open another window", { job: "new-window", way: "person" }, async () => {
    const [mine] = await windows();
    await keys(key("n", both));
    await app.until(async () => (await windows()).length === 2, "No second window came");
    await closeOthers(mine);
  });
  await app.test("Read which tabs there are", { job: "read-state", way: "person" }, async () => {
    const [shown] = await app.person([{ action: "eval", code: 'return [...document.querySelectorAll(".oas-tab")].map((tab) => tab.dataset.tabId);' }]);
    assert.deepEqual(shown, (await tabs()).map((tab) => tab.id));
  });

  // ── the Assistant's way ──
  await app.test("The Assistant opens, names, moves, chooses and closes tabs", { job: ["new-tab", "shared-new-tab", "rename-tab", "reset-tab-title", "reorder-tabs", "select-tab", "shared-select-tab", "search-tabs", "pin-tab", "close-several-tabs", "close-tab", "read-state"], way: "assistant" }, async () => {
    const a = await newTab(() => app.assistant("terminal.new-tab"));
    const b = await newTab(() => app.assistant("app.tab.new"));
    await app.assistant("terminal.tab.rename", { sessionId: a, title: `Agent ${word}` });
    const found = await read("terminal.tabs", { query: `agent ${word}` });
    assert.deepEqual(found.matches.map((tab) => tab.id), [a]);
    await app.assistant("terminal.tab.reset-title", { sessionId: a });
    await app.assistant("terminal.tab.move", { sessionId: b, index: 0 });
    assert.equal((await tabs())[0].id, b);
    await app.assistant("terminal.tab.select", { sessionId: a });
    assert.equal(await front(), a);
    await app.assistant("app.tab.select", b);
    assert.equal(await front(), b);
    for (const { id } of await tabs()) if (id !== a) { await app.assistant("app.tab.pin.set", { tabId: id, pinned: true }); }
    const kept = (await tabs()).map((tab) => tab.id);
    await app.assistant("app.tabs.close-scope", { tabId: b, scope: "others" });
    assert.deepEqual((await tabs()).map((tab) => tab.id), kept.filter((id) => id !== a), "only the tab without a pin closed");
    for (const { id } of await tabs()) await app.assistant("app.tab.pin.set", { tabId: id, pinned: false });
    await app.assistant("terminal.tab.close", { sessionId: b });
    assert.ok(!(await tabs()).some((tab) => tab.id === b));
  });
  await app.test("The Assistant types, finds, clears and zooms", { job: ["type-shell-input", "find-open", "find-text", "clear-scrollback", "zoom"], way: "assistant" }, async () => {
    const id = await newTab(() => app.assistant("terminal.new-tab"));
    await app.assistant("terminal.input.send", { sessionId: id, text: `echo By${word} | tee ${folder}/agent`, enter: true, confirm: true });
    assert.equal(await written("agent"), `By${word}`);
    await app.assistant("terminal.find.set-open", { open: true });
    assert.equal((await state()).searchOpen, true);
    assert.equal((await app.assistant("terminal.find", { query: `By${word}` })).found, true);
    await app.assistant("terminal.find.set-open", { open: false });
    await app.assistant("terminal.scrollback.clear");
    for (const direction of ["in", "out", "reset"]) await app.assistant("terminal.zoom", { direction });
  });
  await app.test("The Assistant changes settings and opens a window", { job: ["change-settings", "new-window"], way: "assistant" }, async () => {
    const [mine] = await windows();
    const { restoreLastSession } = (await state()).settings;
    await app.assistant("terminal.settings.set", { restoreLastSession: !restoreLastSession });
    assert.equal((await state()).settings.restoreLastSession, !restoreLastSession);
    await app.assistant("terminal.settings.set", { restoreLastSession });
    await app.assistant("terminal.window.new");
    await app.until(async () => (await windows()).length === 2, "No second window came");
    await closeOthers(mine);
  });
  await app.test("The Assistant asks to copy and to paste, and a person allows it", { job: ["copy-selection", "paste-clipboard"], way: "assistant" }, async () => {
    await say(`clear; echo Asked${word}`);
    await app.person([pause(500), { action: "doubleclick", selector: SCREEN, at: [30, 8] }]);
    const allow = async (command) => {
      await app.assistant(command);
      assert.equal((await asking())?.status, "awaiting-human");
      await app.person([{ action: "click", selector: ".ota-allow" }]);
      await app.until(async () => (await asking())?.status === "completed", "The request was allowed and not carried out");
    };
    await allow("terminal.selection.copy.request");
    assert.equal((await app.rpc("ClipboardRpc.read"))?.text?.trim(), `Asked${word}`);
    await app.hands.do([{ text: "echo " }]);
    await allow("terminal.clipboard.paste.request");
    await say(` > ${folder}/allowed`);
    assert.equal(await written("allowed"), `Asked${word}`);
  });

  // ── what must not happen ──
  await app.test("A copy that a person refuses leaves the clipboard as it is", { job: ["copy-selection", "paste-clipboard"], way: "failure" }, async () => {
    const was = (await app.rpc("ClipboardRpc.read"))?.text;
    await say(`clear; echo Never${word}`);
    await app.person([pause(500), { action: "doubleclick", selector: SCREEN, at: [30, 8] }]);
    for (const command of ["terminal.selection.copy.request", "terminal.clipboard.paste.request"]) {
      await app.assistant(command);
      await app.person([{ action: "click", selector: ".ota-deny" }]);
      await app.until(async () => (await asking())?.status === "cancelled", "The refusal is not kept");
    }
    assert.equal((await app.rpc("ClipboardRpc.read"))?.text, was);
  });
  await app.test("Unknown tabs, profiles and settings change nothing", { job: ["new-tab", "select-tab", "rename-tab", "reset-tab-title", "reorder-tabs", "change-settings", "zoom", "type-shell-input", "find-open", "find-text", "search-tabs", "pin-tab", "shared-select-tab", "read-state", "new-window", "clear-scrollback"], way: "failure" }, async () => {
    const was = await state(), none = crypto.randomUUID();
    await refused("terminal.new-tab", { profile: `none-${word}` });
    await refused("terminal.new-tab", { box: `none-${word}` });
    await refused("terminal.tab.select", { sessionId: none });
    await refused("app.tab.select", { tabId: none });
    await refused("terminal.tab.rename", { sessionId: none, title: "x" });
    await refused("terminal.tab.reset-title", { sessionId: none });
    await refused("terminal.tab.move", { sessionId: was.activeSessionId, index: 60 });
    await refused("terminal.settings.set", { closeBehavior: "explode" });
    await refused("terminal.zoom", { direction: "sideways" });
    await refused("terminal.input.send", { text: `echo no > ${folder}/no`, enter: true, confirm: false });
    await refused("terminal.find.set-open", { open: "maybe" });
    await refused("terminal.window.new", { more: 1 });
    await refused("terminal.scrollback.clear", { more: 1 });
    await refused("app.tab.pin.set", { tabId: none, pinned: true });
    assert.equal((await app.assistant("terminal.find", { query: `nowhere-${word}` })).found, false);
    assert.equal((await read("terminal.tabs", { query: `nowhere-${word}` })).total, 0);
    await assert.rejects(app.assistant("app.state.read", { id: "terminal.state", input: { more: 1 } }));
    const now = await state();
    assert.deepEqual([now.sessions, now.settings, now.activeSessionId], [was.sessions, was.settings, was.activeSessionId]);
    assert.equal(await readFile(path.join(folder, "no"), "utf8").catch(() => null), null);
  });

  // ── opened again ──
  await app.test("Kept until log out: closed and opened again, the tabs, the names and the settings are there", { job: ["read-state", "rename-tab", "reorder-tabs", "change-settings", "new-tab", "select-tab", "search-tabs"], way: "reopen" }, async () => {
    await app.assistant("terminal.settings.set", { closeBehavior: "keep-until-logout", restoreLastSession: true });
    const id = await plus();
    await rename(`Kept ${word}`);
    await say(`KEPT=${word}`);
    const was = await tabs();
    await app.close();
    await app.openFromLauncher();
    const now = await app.until(async () => { const all = await tabs(); return all.some((tab) => tab.id === id) && all; }, "The tab that was kept is not back");
    // A tab opened while the setting was another one keeps its own way and may be gone; the others stand as they stood.
    assert.deepEqual(now.map((tab) => tab.title), was.filter((tab) => now.some((one) => one.id === tab.id)).map((tab) => tab.title));
    assert.equal((await state()).settings.closeBehavior, "keep-until-logout");
    await app.person([{ action: "click", selector: TAB(now.find((tab) => tab.title === `Kept ${word}`).id), at: [30, 12] }, pause(1000)]);
    assert.equal(await answer("echo $KEPT"), word, "it is another shell");
    made.add(id);
  });
  await app.test("Everything else works in the window that was opened again", { job: ["type-shell-input", "find-open", "find-text", "clear-scrollback", "zoom", "copy-selection", "paste-clipboard", "new-window", "reset-tab-title", "pin-tab", "close-tab", "close-several-tabs", "shared-new-tab", "shared-select-tab"], way: "reopen" }, async () => {
    const [mine] = await windows(), kept = (await tabs()).find((tab) => tab.title === `Kept ${word}`).id;
    await menu("Reset Automatic Title");
    await app.until(async () => !(await tabs()).find((tab) => tab.id === kept).titleLocked, "The title is still the person's");
    await say(`clear; echo Again${word}`);
    await app.person([pause(500), { action: "doubleclick", selector: SCREEN, at: [30, 8] }, key("c", both), pause(700)]);
    app.used.real += 1;
    await app.hands.do([{ text: "echo " }, { key: "Control+Shift+v" }, { wait: 0.8 }, { text: ` > ${folder}/again` }, { key: "Enter" }]);
    assert.equal(await written("again"), `Again${word}`);
    await keys(key("f", both));
    await app.until(async () => (await state()).searchOpen, "The find bar did not open");
    await app.person([{ action: "type", selector: FIND, value: `Again${word}` }, key("Escape")]);
    await keys(key("k", both));
    const was = await columns();
    await menu("Zoom In");
    assert.ok((await columns()) < was);
    await menu("Reset Zoom");
    await keys(key("n", both));
    await app.until(async () => (await windows()).length === 2, "No second window came");
    await closeOthers(mine);
    const last = await plus();
    await app.person([{ action: "click", selector: TAB(kept), at: [30, 12] }]);
    await app.until(async () => (await front()) === kept, "The tab is not in front");
    await tabMenu(kept, "Pin Tab");
    await app.until(() => pinned(kept), "The tab is not pinned");
    await tabMenu(kept, "Close Tabs to Right");
    await app.until(async () => !(await tabs()).some((tab) => tab.id === last), "The tab to the right is still there");
    await tabMenu(kept, "Unpin Tab");
    const one = await plus();
    await keys(key("w", both));
    await app.until(async () => !(await tabs()).some((tab) => tab.id === one), "The tab is still there");
  });
  app.notRun("A new tab is refused", { job: "shared-new-tab", way: "failure" }, "The command takes nothing, so there is nothing it could refuse");
} finally {
  if (app.target) for (const tab of await tabs().catch(() => [])) if (made.has(tab.id)) await app.assistant("terminal.tab.close", { sessionId: tab.id, endProgram: true }).catch(() => {});
  if (wordsBefore !== null) app.cleanup(() => app.rpc("ClipboardRpc.write", { text: wordsBefore }));
  await app.finish();
}
