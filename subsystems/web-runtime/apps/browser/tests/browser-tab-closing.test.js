// Closing a tab or the window asks first when what the person typed would be lost (docs/usage.md B-TAB).
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import { withBrowser } from "./helpers/browser-component-fixture.js";
import { BrowserTabClosing } from "../src/client/BrowserTabClosing.js";

const UNSAVED = () => ["tab:close-unsaved", {}];
const tick = () => new Promise(resolve => setTimeout(resolve, 5));

function pages(component, count = 2) {
  component.tabs = Array.from({ length: count }, (_, i) => ({ id: `t${i}`, title: `Page ${i}`, url: `https://example.org/${i}` }));
  component.activeTabId = "t0";
  const questions = [];
  component._openBrowserPanel = async (kind, { props }) => new Promise(open => {
    let answer;
    const closed = new Promise(resolve => { answer = action => resolve({ reason: "action", action }); });
    questions.push({ kind, ...props, answer, dismiss: () => answer("cancel") });
    open({ closed, close() {} });
  });
  const ids = () => component.tabs.map(tab => tab.id);
  return { questions, ids };
}

test("a page with nothing to lose closes without a question, and a new tab without asking the page", () => withBrowser(async ({ component, posted }) => {
  const { questions, ids } = pages(component);
  assert.equal(await component.closeTab("t0"), true);
  component.tabs.push({ id: "n", url: "about:newtab" });
  await component.closeTab("n");
  assert.deepEqual(ids(), ["t1"]);
  assert.equal(questions.length, 0);
  assert.deepEqual(posted.filter(message => message.action === "try_close_tab").map(message => message.tabId), ["t0"]);
}));

test("typed text: only Close Tab closes, everything else keeps the tab and shows it", () => withBrowser(async ({ component, owner, posted }) => {
  owner.tryClose = UNSAVED;
  const { questions, ids } = pages(component);
  const first = component.closeTab("t1");
  component.closeTab("t1");
  await tick();
  assert.equal(questions.length, 1, "one question, however often Close is pressed");
  assert.equal(component.activeTabId, "t1", "the person sees the page the question is about");
  assert.equal(questions[0].confirmLabel, "Close Tab");
  questions[0].answer("cancel");
  assert.equal(await first, false);
  assert.deepEqual(ids(), ["t0", "t1"]);
  assert.equal(posted.some(message => message.action === "close_tab"), false);
  const second = component.closeTab("t1");
  await tick(); questions[1].answer("ok");
  assert.equal(await second, true);
  assert.deepEqual(ids(), ["t0"]);
}));

test("the page's own leave question is asked once, also for a tab in the background", () => withBrowser(async ({ component, owner, posted }) => {
  owner.tryClose = () => ["tab:script-dialog", { requestId: "d1", kind: "beforeunload", origin: "https://example.org/1" }];
  const { questions } = pages(component);
  const closing = component.closeTab("t1");
  await tick(); questions[0].answer("cancel");
  assert.equal(await closing, false);
  const answer = () => posted.filter(message => message.action === "respond_script_dialog").at(-1);
  assert.deepEqual([answer().requestId, answer().confirmed], ["d1", false]);
  const again = component.closeTab("t1");
  await tick(); questions[1].answer("ok"); await tick();
  assert.equal(answer().confirmed, true);
  component.bus.emit("tab:close-requested", { tabId: "t1" });
  assert.equal(await again, true);
  assert.equal(questions.length, 2);
}));

/** Pages that answer nothing; the time after which a page counts as stuck is short here. */
async function stuck(run) {
  const usual = BrowserTabClosing.STUCK_MS;
  BrowserTabClosing.STUCK_MS = 20;
  await withBrowser(async context => { context.owner.tryClose = () => ["nothing", {}]; await run(context); }).finally(() => { BrowserTabClosing.STUCK_MS = usual; });
}
const typedIn = (component, ...tabs) => { for (const tabId of tabs) component.bus.emit("tab:edited", { tabId, edited: true }); };
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const asks = async questions => { for (let i = 0; i < 200 && !questions.length; i++) await wait(10); assert.equal(questions.length, 1); };

test("a stuck page nobody typed in closes at once", () => stuck(async ({ component }) => {
  const { ids, questions } = pages(component);
  assert.equal(await component.closeTab("t1"), true);
  assert.deepEqual([ids(), questions.length], [["t0"], 0]);
}));

test("a stuck page somebody typed in asks in plain words; one click closes it", () => stuck(async ({ component }) => {
  const { ids, questions } = pages(component);
  typedIn(component, "t1");
  const kept = component.closeTab("t1");
  await asks(questions);
  assert.equal(questions[0].message, "This page isn't responding. Close it anyway? Text you typed may be lost.");
  assert.deepEqual(ids(), ["t0", "t1"]);
  questions[0].answer("cancel");
  assert.equal(await kept, false);
  assert.deepEqual(ids(), ["t0", "t1"]);
  questions.length = 0;
  const closing = component.closeTab("t1");
  await asks(questions);
  questions[0].answer("ok");
  assert.equal(await closing, true);
  assert.deepEqual([ids(), questions.length], [["t0"], 1]);
}));

test("a page that answers after all is not asked about twice", () => stuck(async ({ component }) => {
  const { questions } = pages(component, 3);
  typedIn(component, "t1", "t2");
  const late = component.closeTab("t1");
  await asks(questions);
  component.bus.emit("tab:close-unsaved", { tabId: "t1" });
  await tick();
  questions[0].answer("cancel");
  assert.equal(await late, false);
  assert.equal(questions.length, 1);
  questions.length = 0;
  const woke = component.closeTab("t2");
  await asks(questions);
  component.bus.emit("tab:close-requested", { tabId: "t2" });
  assert.equal(await woke, true, "it had nothing to lose; its question is over");
}));

test("a page the person kept stays when it wakes up; closing itself later still works", () => stuck(async ({ component, posted }) => {
  const late = [["tab:close-requested", {}], ["tab:close-unsaved", {}], ["tab:script-dialog", { requestId: "late", kind: "beforeunload" }]];
  const { ids, questions } = pages(component);
  for (const [event, detail] of late) {
    typedIn(component, "t1");
    questions.length = 0;
    const closing = component.closeTab("t1");
    await asks(questions);
    questions[0].answer("cancel");
    assert.equal(await closing, false);
    component.bus.emit(event, { tabId: "t1", ...detail });
    await wait(20);
    assert.deepEqual([ids(), questions.length], [["t0", "t1"], 1], event);
  }
  const answer = posted.filter(message => message.action === "respond_script_dialog").at(-1);
  assert.deepEqual([answer.requestId, answer.confirmed], ["late", false]);
  component.bus.emit("tab:close-requested", { tabId: "t1" });
  await tick();
  assert.deepEqual(ids(), ["t0"], "window.close() of the page itself");
}));

test("the window stays open: a stuck page nobody typed in does not close itself later", () => stuck(async ({ component, owner }) => {
  owner.tryClose = ({ tabId }) => (tabId === "t0" ? UNSAVED() : ["nothing", {}]);
  const { ids, questions } = pages(component);
  const closing = component.tabClosing.confirmAll(component.tabs);
  await asks(questions);
  await wait(900);
  questions[0].answer("cancel");
  assert.equal(await closing, false);
  component.bus.emit("tab:close-requested", { tabId: "t1" });
  await tick();
  assert.deepEqual(ids(), ["t0", "t1"]);
}));

test("a question nobody needs any more keeps nothing open", () => stuck(async ({ component, owner }) => {
  owner.tryClose = UNSAVED;
  const { questions } = pages(component, 3);
  const closing = component.tabClosing.confirmAll(component.tabs);
  await asks(questions);
  component.bus.emit("tab:close-requested", { tabId: "t1" }); // came back while the first question is open
  questions[0].answer("ok");
  await wait(20);
  assert.equal(questions.length, 2, "the third page is asked about");
  questions[1].answer("ok");
  assert.equal(await closing, true);
}));

test("closing the window asks once for all stuck pages somebody typed in", () => stuck(async ({ component }) => {
  const { questions } = pages(component, 4);
  typedIn(component, "t0", "t1", "t3");
  for (const [answer, goes] of [["cancel", false], ["ok", true]]) {
    questions.length = 0;
    const closing = component.tabClosing.confirmAll(component.tabs);
    await asks(questions);
    assert.match(questions[0].message, /pages aren't responding/u);
    assert.equal(questions[0].title, "example.org");
    questions[0].answer(answer);
    assert.equal(await closing, goes);
    assert.equal(questions.length, 1);
  }
}));

test("the Assistant can't close a stuck page somebody typed in, and is told why", () => stuck(async ({ component }) => {
  const { ids, questions } = pages(component);
  typedIn(component, "t1");
  await assert.rejects(component.closeBrowserTab({ tabId: "t1" }), error => error.code === "PERSON_DECISION_NEEDED" && /isn't responding/u.test(error.message));
  assert.deepEqual(ids(), ["t0", "t1"]);
  await asks(questions);
  questions[0].answer("cancel");
}));

test("the window closes only when every page may go; the first Cancel ends the questions", () => withBrowser(async ({ component, owner }) => {
  // Installed by initialize(), which this fixture does not run.
  const confirmWindow = () => component.tabClosing.confirmAll(component.tabs, { onAsk: () => told.push("open") });
  const told = [];
  const { questions } = pages(component, 3);
  assert.equal(await confirmWindow(), true);
  assert.equal(told.length, 0);
  owner.tryClose = ({ tabId }) => (tabId === "t0" ? ["tab:close-requested", {}] : UNSAVED());
  const kept = confirmWindow();
  await tick(); questions[0].answer("cancel");
  assert.equal(await kept, false);
  assert.equal(questions.length, 1);
  assert.equal(component.tabs.length, 3);
  const left = confirmWindow();
  await tick(); questions[1].answer("ok"); await tick(); questions[2].answer("ok");
  assert.equal(await left, true);
}));

test("the Assistant does not wait for the person's answer and is not told the tab closed", () => withBrowser(async ({ component, owner }) => {
  owner.tryClose = UNSAVED;
  const { ids, questions } = pages(component);
  await assert.rejects(component._closeTabUnattended("t1"), { code: "PERSON_DECISION_NEEDED" });
  assert.deepEqual(ids(), ["t0", "t1"]);
  questions[0].answer("ok"); await tick();
  assert.deepEqual(ids(), ["t0"]);
}));

/** The shared guard as OsAppShellBase.initialize() starts it, with what the window and the session were told. */
function guarded(component, owner) {
  const calls = [], listeners = {};
  component.rpc = async (method, params) => { calls.push([method.replace("SessionEndRpc.", ""), params]); return {}; };
  component.appClient = { rpcClient: { socket: { on: (name, fn) => { listeners[name] = fn; }, off() {} } } };
  owner.AppMageWindow.control = (action, params) => calls.push([action, params]);
  component.unsavedGuard.start();
  const review = action => listeners["session-end:review"]({ requestId: "r1", activityId: component.unsavedGuard.activityId, action });
  return { calls, review, told: name => calls.filter(([method]) => method === name).map(([, params]) => params) };
}

test("the session hears of a tab somebody typed in, until its page or the tab is gone", () => withBrowser(async ({ component, owner }) => {
  pages(component, 3);
  const { told } = guarded(component, owner);
  await tick();
  assert.equal(told("register").length, 0, "nothing typed: nothing to ask at a log out");
  component.bus.emit("tab:edited", { tabId: "t1", edited: true }); await tick();
  assert.deepEqual(told("register").map(({ label, kind, review }) => [label, kind, review]), [["Page 1", "unsaved", true]]);
  component.bus.emit("tab:edited", { tabId: "t1", edited: false }); await tick();
  assert.equal(told("release").length, 1);
  component.bus.emit("tab:edited", { tabId: "t2", edited: true });
  await component.closeTab("t2", { ask: false }); await tick();
  assert.equal(told("release").length, 2);
  component.isIncognito = true;
  component.bus.emit("tab:edited", { tabId: "t0", edited: true }); await tick();
  assert.equal(told("register").at(-1).label, "Incognito Browser", "a private page's title stays in its window");
}));

test("a log out waits for the answer about typed text; keeping the tab cancels it", () => withBrowser(async ({ component, owner }) => {
  owner.tryClose = ({ tabId }) => (tabId === "t1" ? UNSAVED() : ["tab:close-requested", {}]);
  const { questions, ids } = pages(component);
  const { told, review } = guarded(component, owner);
  component.bus.emit("tab:edited", { tabId: "t1", edited: true });
  for (const [answer, phase] of [["cancel", "declined"], ["render-error", "cancelled"], ["ok", "settled"]]) {
    const done = review("logout");
    await tick();
    questions.at(-1).answer(answer);
    await done;
    assert.equal(told("reviewed").at(-1).phase, phase);
  }
  const ask = component._openBrowserPanel;
  for (const failed of [async () => null, async () => { throw new Error("no host"); }]) { // the question never reached the person
    component._openBrowserPanel = failed;
    await review("logout");
    assert.equal(told("reviewed").at(-1).phase, "cancelled");
  }
  component._openBrowserPanel = ask;
  assert.equal(questions.length, 3);
  assert.deepEqual(ids(), ["t0", "t1"], "the tabs are not closed one by one");
  owner.tryClose = null; // sent meanwhile: the page has nothing to lose any more
  await review("reboot");
  assert.deepEqual([told("reviewed").at(-1).phase, questions.length], ["settled", 3]);
}));

test("the title bar and the native window ask the pages too, also when only a page itself objects", () => withBrowser(async ({ component, owner }) => {
  owner.tryClose = UNSAVED;
  const { questions } = pages(component, 1);
  guarded(component, owner);
  for (const hook of ["__appRequestClose", "__appmageConfirmClose"]) {
    const asked = questions.length, closing = owner[hook]();
    await tick(); assert.equal(questions.length, asked + 1);
    questions.at(-1).answer("cancel");
    assert.equal(await closing, false);
  }
}));

test("typed text is told from a search", async () => {
  const rust = await readFile(new URL("../../../shell/src/tab_lifecycle.rs", import.meta.url), "utf8");
  const script = /TYPED_TEXT_SCRIPT: &str = r#"([\s\S]+?)"#;/u.exec(rust)[1];
  const field = (tagName, value, more = {}) => { const el = { tagName, value, defaultValue: "", type: "text", isConnected: true, getAttribute: () => null, closest: () => null, ...more }; return { deref: () => el }; };
  const typed = (...record) => { const window = { document: {}, frames: [], __appmageEdited: record }; return vm.runInNewContext(script, { window }); };
  assert.equal(typed(), false);
  assert.equal(typed(field("INPUT", "shoes")), false, "one short field");
  assert.equal(typed(field("TEXTAREA", "shoes", { getAttribute: () => "combobox" })), false, "a search box");
  assert.equal(typed(field("INPUT", "secret", { type: "password" }), field("INPUT", "ada")), false, "a sign-in");
  assert.equal(typed(field("TEXTAREA", "Dear all")), true);
  assert.equal(typed(field("INPUT", "Ada"), field("INPUT", "Lovelace")), true);
  assert.equal(typed(field("DIV", undefined, { isContentEditable: true, textContent: "Dear all" })), true);
  assert.equal(typed(field("DIV", undefined, { isContentEditable: true, textContent: " " })), false, "a message already sent");
});

test("closing a background tab leaves the tab in front as it is", () => withBrowser(async ({ component, posted }) => {
  const { ids } = pages(component, 4);
  component.activeTabId = "t3";
  const selected = [];
  component.selectTab = id => { selected.push(id); };
  await component.closeTab("t1");
  assert.deepEqual([ids(), component.activeTabId, selected], [["t0", "t2", "t3"], "t3", []]);
  assert.equal(posted.filter(message => message.action === "close_tab").at(-1).nextTabId, null);
  component.selectTab = id => { component.activeTabId = id; selected.push(id); };
  await component.closeTab("t3");
  assert.deepEqual([ids(), selected], [["t0", "t2"], ["t2"]]);
}));
