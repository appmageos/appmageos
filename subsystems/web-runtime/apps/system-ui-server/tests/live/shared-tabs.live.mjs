// Pin Tab, Close Other Tabs and Close Tabs to Right in one app that has tabs; the app is a parameter, because the
// shared window does these for all of them. A person uses the right-click menu of a tab, the Assistant the shared
// commands. Where closing a tab can lose something, that is tried too: the Assistant is refused, a person is asked and
// chooses Cancel. Tabs that were open before are pinned while this runs, so nothing closes them, and unpinned after.
// Run: just test-app-script <instance> <uid> system-ui-server/tests/live/shared-tabs.live.mjs org.appmage.Files
import assert from "node:assert/strict";
import { chown, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import { LiveApp } from "./live-app.mjs";

const PIN = "pin-tab", CLOSE = "close-several-tabs", ONE_PIXEL = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
let app, server;

/** A picture of our own in a folder of our own among the person's files. */
const picture = async () => {
  const { home } = await app.rpc("FileManagerRpc.getUserDirectories"), own = await mkdtemp(path.join(home, "appmage-live-tabs-"));
  app.cleanup(() => rm(own, { recursive: true, force: true }));
  const file = path.join(own, "picture.png");
  await writeFile(file, Buffer.from(ONE_PIXEL, "base64"));
  for (const made of [own, file]) await chown(made, Number(app.uid), (await stat(home)).gid);
  return file;
};
const page = async () => {
  if (!server) {
    server = createServer((_request, response) => response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }).end('<!doctype html><title>A page</title><style>body{margin:0}textarea{width:100vw;height:95vh}</style><form><textarea name="note" aria-label="Note"></textarea></form>'));
    await new Promise((done, failed) => { server.once("error", failed); server.listen(0, "127.0.0.1", done); });
    app.cleanup(() => new Promise((done) => { server.closeAllConnections(); server.close(done); }));
  }
  return `http://127.0.0.1:${server.address().port}/${crypto.randomUUID().slice(0, 8)}`;
};

/** Giving work up names the document it is about, as the app's own list of its tabs says it. */
const giveUp = async (owner, tabId, list) => {
  const read = await app.assistant("app.state.read", { id: list }), all = read.value ?? read;
  const { document } = (all.tabs ?? all).find((tab) => tab.id === tabId);
  await app.assistant(`${owner}.tab.close`, { tabId, discardChanges: true, document });
};

/**
 * name: as typed in the launcher. open(number): a new tab in front (default: the shared New Tab command).
 * work(id): unsaved work in the tab in front; left out where closing a tab loses nothing. assistantWork(id): the same,
 * where it matters that the Assistant did it. send(id): it sends that work off. drop(id): closes that tab
 * and gives the work up. panel: Cancel in the app's own question, which only a person may press.
 */
const APPS = {
  "org.appmage.Files": { name: "Files" },
  "org.appmage.Machines": { name: "Machines" },
  "org.appmage.Studio": { name: "Studio" },
  "org.appmage.TextEditor": { name: "Text Editor", work: () => app.assistant("text-editor.append-plain-text", { text: "not saved" }), drop: (tabId) => giveUp("text-editor", tabId, "text-editor.state") },
  "org.appmage.Draw": { name: "Draw", work: () => app.assistant("draw.element.add", { element: { type: "rect", x: 20, y: 20, w: 60, h: 40 } }), drop: (tabId) => giveUp("draw", tabId, "draw.tabs") },
  "org.appmage.Office": { name: "Office", open: () => app.assistant("office.writer.new", {}), work: () => app.until(() => app.assistant("office.writer.append-plain-text", "not saved"), "The document did not load"), drop: (id) => answerFor(id, "discard") },
  "org.appmage.Terminal": { name: "Terminal", work: (sessionId) => app.assistant("terminal.input.send", { sessionId, text: "sleep 900", enter: true, confirm: true }), drop: (sessionId) => app.assistant("terminal.tab.close", { sessionId, endProgram: true }) },
  "org.appmage.Photos": { name: "Photos", work: async () => {   // an opened picture takes the place of the empty tab in front
    const filePath = await picture();
    await app.assistant("photos.folder.show", { folderPath: path.dirname(filePath) }); await app.assistant("photos.folder.open", { filePath });
    await app.assistant("photos.transform", { kind: "flipX" });
  }, drop: (id) => answerFor(id, "discard") },
  "org.appmage.Browser": { name: "Browser", panel: '.obtp[data-kind="script-dialog"] .obtp-btn:first-child', open: async () => app.assistant("browser.tab.new", { url: await page() }), work: async (tabId) => {
    await app.until(async () => (await app.assistant("browser.page.read", { tabId })).elements?.length, "The page did not load");
    await app.typeWithRealKeys("not sent");
    const field = (await app.assistant("browser.page.read", { tabId })).elements.find((item) => item.text === "Note");
    assert.equal(field?.value, "not sent", "the keys did not reach the page");
  }, assistantWork: (tabId) => app.until(() => app.assistant("browser.page.type", { tabId, text: "Note", value: "not sent" }), "The page did not load"), send: async (tabId) => {
    await app.assistant("browser.page.submit", { tabId, text: "Note" });
    await app.until(async () => (await app.assistant("browser.page.read", { tabId })).url.includes("note=not+sent"), "The form was not sent");
  }, drop: async (id) => {
    await menu(id, "Close Tab");
    await app.clickWithRealMouse('.obtp[data-kind="script-dialog"] .obtp-btn:last-child');
  } }
};

const [uid, appId] = process.argv.slice(2);
const about = APPS[appId];
if (!about) throw new Error(`Name one app with tabs: ${Object.keys(APPS).join(", ")}`);
app = new LiveApp({ uid, appId, name: about.name });

const TAB = (id) => `.oas-tab[data-tab-id=${JSON.stringify(id)}]`;
/** What the window shows: every tab, and whether it has a close button (a pinned one has none). */
const tabs = async () => (await app.person([{ action: "eval", code: 'return [...document.querySelectorAll(".oas-tab")].map((tab) => ({ id: tab.dataset.tabId, pinned: !tab.closest(".oas-tab-row").querySelector(".oas-tab-close") }));' }]))[0];
const ids = async () => (await tabs()).map((tab) => tab.id);
const shows = (wanted, what) => app.until(async () => JSON.stringify((await ids()).filter((id) => !before.includes(id)).sort()) === JSON.stringify([...wanted].sort()), what, 10_000);
const pin = (tabId, pinned) => app.assistant("app.tab.pin.set", { tabId, pinned });
const close = (tabId, scope) => app.assistant("app.tabs.close-scope", { tabId, scope });
let before = [], unpinAfter = [];

async function newTab() {
  const known = await ids();
  await (about.open ? about.open() : app.assistant("app.tab.new"));
  return app.until(async () => (await ids()).find((id) => !known.includes(id)), "No new tab came");
}
/** Right-click on a tab, then the entry with this text. */
async function menu(id, text) {
  await app.person([{ action: "contextmenu", selector: TAB(id), at: [12, 12] }]);
  await app.overlay([{ action: "click", selector: ".os-context-menu [data-i18n]", words: text, timeout: 10_000 }]);
}
const question = about.panel || '.oud [data-action="cancel"]';
const press = (selector) => about.panel ? app.clickWithRealMouse(selector) : app.overlay([{ action: "wait", selector, state: "visible", timeout: 10_000 }, { action: "click", selector }]);
/** Closes one tab as a person does and answers its question. */
async function answerFor(id, answer) {
  await menu(id, "Close Tab");
  await app.overlay([{ action: "wait", selector: question, state: "visible", timeout: 10_000 }, { action: "click", selector: `.oud [data-action="${answer}"], .oud .oud-danger` }]);
}
async function start() {
  await app.openFromLauncher();
  await app.until(async () => (await tabs()).length > 0 || about.open, "The window shows no tab");
  const now = await tabs();
  before = now.map((tab) => tab.id);
  unpinAfter = now.filter((tab) => !tab.pinned).map((tab) => tab.id);
  for (const id of unpinAfter) await pin(id, true);
}
const giveBack = async () => {
  const mine = (await tabs()).filter((tab) => !before.includes(tab.id));
  for (const tab of mine) if (tab.pinned) await pin(tab.id, false);
  if (mine.length && before.length) await close(before[0], "others");
  for (const id of unpinAfter) if ((await ids()).includes(id)) await pin(id, false);
};

try {
  let a, b, c;
  await app.test("Pin and unpin a tab from its menu", { job: PIN, way: "person" }, async () => {
    await start();
    a = await newTab();
    await menu(a, "Pin Tab");
    await app.until(async () => (await tabs()).find((tab) => tab.id === a)?.pinned, "The tab is not pinned", 10_000);
    await menu(a, "Unpin Tab");
    await app.until(async () => (await tabs()).find((tab) => tab.id === a)?.pinned === false, "The tab is still pinned", 10_000);
  });
  await app.test("Close Other Tabs and Close Tabs to Right from the menu", { job: CLOSE, way: "person" }, async () => {
    b = await newTab(); c = await newTab();
    const [first, , last] = (await ids()).filter((id) => [a, b, c].includes(id));
    await menu((await ids()).filter((id) => [a, b, c].includes(id))[1], "Close Tabs to Right");
    await app.until(async () => !(await ids()).includes(last), "The tab on the right is still open", 10_000);
    assert.ok((await ids()).includes(first), "the tab on the left stays");
    c = await newTab();
    await menu(c, "Close Other Tabs");
    await shows([c], "Other tabs are still open, or too many were closed");
    a = c;
  });
  await app.test("The Assistant pins a tab, and it stays when the others are closed", { job: PIN, way: "assistant" }, async () => {
    b = await newTab();
    await pin(b, true);
    assert.equal((await tabs()).find((tab) => tab.id === b).pinned, true);
    assert.ok(!(await close(a, "others")).closedIds.includes(b));
    await pin(b, false);
    assert.equal((await tabs()).find((tab) => tab.id === b).pinned, false);
  });
  await app.test("The Assistant closes the tabs to the right, then the others", { job: CLOSE, way: "assistant" }, async () => {
    c = await newTab();
    const mine = (await ids()).filter((id) => [a, b, c].includes(id));
    assert.deepEqual((await close(mine[0], "right")).closedIds, mine.slice(1));
    await shows([mine[0]], "The tabs to the right are still open");
    b = await newTab();
    assert.deepEqual((await close(b, "others")).closedIds, [mine[0]]);
    await shows([b], "The others are still open");
    a = b;
  });
  await app.test("A tab that is not there is not pinned", { job: PIN, way: "failure" }, async () => {
    const now = await tabs();
    await assert.rejects(pin("no-such-tab", true));
    assert.deepEqual(await tabs(), now);
  });
  for (const work of [about.work, about.assistantWork].filter((item, number) => item || !number)) await app.test(!work ? "The tabs changed meanwhile: nothing is closed" : `A tab with unsaved work${work === about.assistantWork ? " the Assistant filled in" : ""}: the Assistant is refused, a person is asked, Cancel keeps it`, { job: CLOSE, way: "failure" }, async () => {
    if (!work) {
      const now = await ids();
      await assert.rejects(app.assistant("app.tabs.close-scope", { tabId: a, scope: "others", expectedTabIds: [a, "gone"] }));
      assert.deepEqual(await ids(), now);
      return;
    }
    const others = await ids();
    let kept = await newTab();
    try {
      await work(kept);
      kept = (await ids()).find((id) => !others.includes(id)) ?? kept; // an opened picture takes the place of the empty tab
      // A program needs a moment to run, a page to say that something was typed.
      await new Promise((done) => setTimeout(done, 1500));
      await assert.rejects(close(a, "others"), "the Assistant closed a tab with unsaved work");
      assert.ok((await ids()).includes(kept), "the tab stays");
      // The Browser asks the person already now; that question is answered first.
      if (about.panel) await press(question);
      await app.until(async () => (await app.overlay([{ action: "count", selector: question }]))[0] === 0, "The question did not go");
      await menu(a, "Close Other Tabs");
      await press(question);
      await app.until(async () => (await app.overlay([{ action: "count", selector: question }]))[0] === 0, "The question did not go");
      assert.ok((await ids()).includes(kept), "Cancel keeps the tab");
    } catch (error) {
      // What went wrong first is the result, not that the tab can't be given up any more.
      if ((await ids()).includes(kept)) await about.drop(kept).catch(() => {});
      throw error;
    }
    await about.drop(kept);
    await app.until(async () => !(await ids()).includes(kept), "The test tab did not close");
  });
  if (about.send) await app.test("A form the Assistant filled in and sent: its tab closes without a question", { job: CLOSE, way: "assistant" }, async () => {
    const sent = await newTab();
    await about.assistantWork(sent);
    await about.send(sent);
    assert.ok((await close(a, "others")).closedIds.includes(sent));
  });
  await app.test("After closing and opening the window again, both still work", { job: [PIN, CLOSE], way: "reopen" }, async () => {
    await giveBack();
    await app.close();
    await start();
    a = await newTab(); b = await newTab();
    await pin(b, true);
    assert.ok(!(await close(a, "others")).closedIds.includes(b));
    await pin(b, false);
    await close(a, "others");
    await shows([a], "The other tab is still open");
  });
} finally {
  if (app.target) await giveBack().catch((error) => app.cleanup(() => { throw error; }));
  await app.finish();
}
