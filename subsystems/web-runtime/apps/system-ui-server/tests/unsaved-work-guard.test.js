// Closing never loses work (app-spec.md): the one guard behind every way to close a window, driven
// through the production app shell. Every case here lost or could lose work before the guard.
import test from "node:test";
import assert from "node:assert/strict";
import { OsAppShellBase } from "../src/client/components/app-shell/OsAppShellBase.js";
import { UnsavedWorkGuard, saveProblem } from "../src/client/core/UnsavedWorkGuard.js";

const posted = [];
globalThis.window = { AppMageWindow: { control: (action, params) => posted.push([action, params]) } };

const tab = (id, extra = {}) => ({ id, title: id, path: `/home/u/${id}`, content: `edited ${id}`, originalContent: "old", dirty: true, ...extra });

/** The real shell class with only the screen, the dialogs and the file service replaced. */
function app(tabs, { answer = "save", rpc = async () => ({}) } = {}) {
  const calls = { asked: [], writes: [], alerts: [], mounted: [] };
  const owner = Object.assign(Object.create(OsAppShellBase.prototype), {
    config: { appId: "org.example.Notes", documentMode: true, title: "Notes" }, documentTabs: tabs, activeTabId: tabs[0]?.id, tabs: [],
    t: (text, vars = {}) => text.replace(/\{(\w+)\}/gu, (_, name) => vars[name]), _log: { error() {}, warn() {}, info() {} },
    emit() {}, setTabs() {}, setWindowTitle() {}, scheduleSaveTabsState() {}, newUntitledTab() {},
    _mountEditor(t) { calls.mounted.push(t.id); this.screen = { id: t.id, text: t.content }; },
    // Only the mounted tab can be read from the screen: reading another one is the SAVE-3 bug.
    serializeEditorState(t) { return this.screen?.id === t.id ? this.screen.text : `WRONG EDITOR for ${t.id}`; },
    showDialog: async (type, message, options) => { calls.asked.push({ type, message, options }); return typeof answer === "function" ? answer(calls) : answer; },
    showFileSelectorDialog: async () => "/home/u/chosen",
    _alert: async (message) => { calls.alerts.push(message); },
    rpc: async (method, params) => { if (method === "FileManagerRpc.writeFile") calls.writes.push(params); return rpc(method, params); },
  });
  if (tabs[0]) owner.screen = { id: tabs[0].id, text: tabs[0].content };
  return { owner, calls };
}
const failing = (code, message = code) => async (method) => { if (method === "FileManagerRpc.writeFile") throw Object.assign(new Error(message), { code }); return {}; };

test("nothing unsaved: closes without a question", async () => {
  const { owner, calls } = app([tab("a", { dirty: false })]);
  assert.equal(await owner.handleAppRequestClose(), true);
  assert.equal(calls.asked.length, 0);
});

for (const [name, answer] of [["Cancel", "cancel"], ["Escape or a closed dialog", null], ["an answer nobody knows", "whatever"], ["a dialog service that is gone", () => { throw new Error("gone"); }]]) {
  test(`${name} keeps the window and the content`, async () => {
    const t = tab("a");
    const { owner, calls } = app([t], { answer });
    assert.equal(await owner.handleAppRequestClose(), false);
    assert.equal(calls.writes.length, 0);
    assert.equal(t.content, "edited a");
    assert.equal(t.dirty, true);
  });
  test(`${name} keeps the tab too`, async () => {
    const { owner } = app([tab("a"), tab("b")], { answer });
    await owner.closeTab("a").catch(() => {});
    assert.deepEqual(owner.documentTabs.map((t) => t.id), ["a", "b"]);
  });
}

test("Don't Save closes and writes nothing", async () => {
  const { owner, calls } = app([tab("a")], { answer: "discard" });
  assert.equal(await owner.handleAppRequestClose(), true);
  assert.equal(calls.writes.length, 0);
});

for (const [code, words] of [["ENOSPC", /no space left/u], ["EACCES", /permission/u], ["EROFS", /read-only/u], ["EIO", /try again/u]]) {
  test(`a save that fails (${code}) keeps the window and the content, and says why in plain words`, async () => {
    const t = tab("a");
    const { owner, calls } = app([t], { rpc: failing(code, `${code}: open '/home/u/.a.tmp.1'`) });
    assert.equal(await owner.handleAppRequestClose(), false);
    assert.equal(t.dirty, true);
    assert.equal(t.content, "edited a");
    assert.equal(calls.alerts.length, 1);
    assert.match(calls.alerts[0], words);
    assert.doesNotMatch(calls.alerts[0], /tmp|E[A-Z]{3,}/u, "no raw error");
  });
  test(`a save that fails (${code}) keeps the tab`, async () => {
    const { owner } = app([tab("a"), tab("b")], { rpc: failing(code) });
    await owner.closeTab("a");
    assert.deepEqual(owner.documentTabs.map((t) => t.id), ["a", "b"]);
  });
}

test("Save All stops at the first file that fails; the ones behind it stay unsaved, not lost", async () => {
  const [a, b, c] = [tab("a"), tab("b"), tab("c")];
  const { owner } = app([a, b, c], { rpc: async (method, params) => { if (params?.filePath === "/home/u/b") throw Object.assign(new Error("full"), { code: "ENOSPC" }); return {}; } });
  assert.equal(await owner.handleAppRequestClose(), false);
  assert.deepEqual([a.dirty, b.dirty, c.dirty], [false, true, true]);
  assert.equal(owner.activeTabId, "b", "the one that needs attention is in front");
});

test("saving a tab that is not in front writes that tab, not the one on screen", async () => {
  const front = tab("front", { dirty: false, content: "front text", originalContent: "front text" });
  const back = tab("back", { path: null });
  const { owner, calls } = app([front, back]);
  assert.equal(await owner.handleAppRequestClose(), true);
  assert.deepEqual(calls.writes.map((w) => [w.filePath, w.content]), [["/home/u/chosen", "edited back"]]);
  assert.equal(front.content, "front text");
  assert.equal(owner.activeTabId, "front", "back to the tab the person was on");
});

test("an editor that mounts slowly is waited for before it is read", async () => {
  const [a, b] = [tab("a", { dirty: false }), tab("b")];
  const { owner, calls } = app([a, b]);
  owner._mountEditor = async function mount(t) { await new Promise((r) => setTimeout(r, 15)); this.screen = { id: t.id, text: t.content }; };
  assert.equal(await owner.handleAppRequestClose(), true);
  assert.equal(calls.writes[0].content, "edited b");
});

test("a cancelled Save As keeps the never-saved document", async () => {
  const t = tab("new", { path: null });
  const { owner } = app([t]);
  owner.showFileSelectorDialog = async () => null;
  assert.equal(await owner.handleAppRequestClose(), false);
  assert.equal(t.path, null);
  assert.equal(t.dirty, true);
});

test("an app's own Save that reports nothing, refuses or throws never counts as saved while the tab is changed", async () => {
  for (const save of [async () => undefined, async () => false, async () => null, async () => ({ saved: false }), async () => { throw new Error("x"); }]) {
    const { owner } = app([tab("a")]);
    owner.saveActiveFile = save;
    assert.equal(await owner.handleAppRequestClose(), false);
  }
});

test("content that is missing is never written as an empty file", async () => {
  const t = tab("a", { content: undefined });
  const { owner, calls } = app([t]);
  owner.serializeEditorState = () => undefined;
  assert.equal(await owner.saveFile(t), false);
  assert.equal(calls.writes.length, 0);
});

test("an editor that cannot give its content fails the save instead of writing older text", async () => {
  const t = tab("a", { content: "older" });
  const { owner, calls } = app([t]);
  owner.serializeEditorState = () => { throw new Error("editor is broken"); };
  assert.equal(await owner.saveFile(t), false);
  assert.equal(calls.writes.length, 0);
  assert.equal(t.dirty, true);
});

test("typing while the file is written keeps the window open", async () => {
  const t = tab("a");
  const { owner } = app([t], { rpc: async (method) => { if (method === "FileManagerRpc.writeFile") owner.screen.text = "typed later"; return {}; } });
  assert.equal(await owner.handleAppRequestClose(), false);
  assert.equal(t.content, "typed later");
  assert.equal(t.dirty, true);
});

test("many ways to close at once ask one question; the answer serves them all", async () => {
  let answer;
  const { owner, calls } = app([tab("a")], { answer: () => new Promise((resolve) => { answer = resolve; }) });
  const all = [owner.handleAppRequestClose(), owner.unsavedGuard.confirmClose(), owner.closeWindow()];
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(calls.asked.length, 1);
  answer("cancel");
  assert.deepEqual(await Promise.all(all), [false, false, false]);
});

test("work that appears while the question is open is asked about, not dropped", async () => {
  const tabs = [tab("a")];
  const { owner, calls } = app(tabs, { answer: (c) => { if (c.asked.length === 1) tabs.push(tab("b")); return "discard"; } });
  assert.equal(await owner.handleAppRequestClose(), true);
  assert.equal(calls.asked.length, 2);
});

test("two windows of one app keep separate questions and separate work", async () => {
  const one = app([tab("a")], { answer: "discard" });
  const two = app([tab("a")], { answer: "cancel" });
  assert.equal(await one.owner.handleAppRequestClose(), true);
  assert.equal(await two.owner.handleAppRequestClose(), false);
  assert.notEqual(one.owner.unsavedGuard.activityId, two.owner.unsavedGuard.activityId);
});

test("a tab is released only when it really goes, and the right one goes when others closed meanwhile", async () => {
  const released = [];
  const tabs = [tab("a"), tab("b"), tab("c")];
  const { owner } = app(tabs, { answer: () => { tabs.splice(0, 1); return "discard"; } });
  owner.onDocumentTabClosed = (t) => released.push(t.id);
  await owner.closeTab("b");
  assert.deepEqual(owner.documentTabs.map((t) => t.id), ["c"]);
  assert.deepEqual(released, ["b"]);
});

test("any app joins by saying what is unsaved; the window closes as confirmed only after the question", async () => {
  const { owner } = app([]);
  owner.config.documentMode = false;
  owner.documentTabs = undefined;
  let saved = false;
  owner.unsavedWork = () => (saved ? [] : [{ id: "draft", title: "Draft" }]);
  owner.saveUnsavedWork = async () => { saved = true; return true; };
  posted.length = 0;
  await owner.closeWindow();
  assert.deepEqual(posted, [["close-question-open", undefined], ["close", { confirmed: true }]]);
});

test("an app whose unsaved list breaks is not closed on a guess", async () => {
  const { owner, calls } = app([], { answer: "cancel" });
  owner.unsavedWork = () => { throw new Error("broken"); };
  assert.equal(await owner.handleAppRequestClose(), false);
  assert.equal(calls.asked.length, 1);
});

test("the question is the person's: named buttons, and the Assistant cannot press them", async () => {
  const { owner, calls } = app([tab("a"), tab("b", { path: null })], { answer: "cancel" });
  await owner.unsavedGuard.confirmClose();
  const { type, message, options } = calls.asked[0];
  assert.equal(type, "choice");
  assert.equal(options.humanOnly, true);
  assert.equal(options.title, "Save changes?");
  assert.match(message, /^2 documents/u);
  assert.deepEqual(options.items, ["a", "b"]);
  assert.deepEqual(options.actions.map((x) => [x.value, x.label]), [["cancel", "Cancel"], ["discard", "Don't Save"], ["save", "Save All"]]);
});

test("the session and the window hear about unsaved work once per change, and again after a reconnect", async () => {
  const rpcs = [];
  const listeners = {};
  const work = [];
  const host = { config: { appId: "org.example.Notes", title: "Notes" }, unsavedWork: () => work, t: (x) => x, log: null,
    rpc: async (method, params) => { rpcs.push([method, params.label ?? null]); },
    appClient: { rpcClient: { socket: { on: (e, f) => { listeners[e] = f; }, off() {} } } } };
  const guard = new UnsavedWorkGuard(host);
  posted.length = 0;
  guard.start();
  assert.equal(typeof window.__appmageConfirmClose, "function");
  work.push({ id: "1", title: "Letter" });
  guard.changed(); guard.changed();
  await guard._sending;
  assert.deepEqual(rpcs, [["SessionEndRpc.register", "Letter"]]);
  assert.deepEqual(posted, [["set-unsaved", { unsaved: true }]]);
  listeners.connect();
  await guard._sending;
  assert.equal(rpcs.length, 2);
  work.length = 0;
  guard.changed();
  await guard._sending;
  assert.equal(rpcs[2][0], "SessionEndRpc.release");
  guard.stop();
  assert.equal(window.__appmageConfirmClose, undefined);
});

test("failures are told apart by code or by the system's words", () => {
  assert.equal(saveProblem({ message: "ENOSPC: no space left on device, write" }), "space");
  assert.equal(saveProblem({ code: "EDQUOT" }), "space");
  assert.equal(saveProblem({ code: "PARENT_NOT_WRITABLE" }), "permission");
  assert.equal(saveProblem({ code: "ENOENT" }), "folder");
  assert.equal(saveProblem(null), "failed");
});

// ---- programs in the window's terminals -----------------------------------------------------

/** A window with a terminal in it; `running` is what the server says runs there. */
function terminalWindow({ running = [], answer = "cancel", tabs = [] } = {}) {
  const { owner, calls } = app(tabs, { answer, rpc: async (method, params) => {
    if (method !== "TerminalRpc.runningPrograms") return {};
    calls.programs = (calls.programs || 0) + 1;
    const list = typeof running === "function" ? await running(calls.programs) : running;
    return list.filter((item) => params.sessionIds.includes(item.sessionId));
  } });
  owner.terminalPanel = { liveSessionIds: () => ["s1", "s2"] };
  return { owner, calls };
}
const program = (sessionId = "s1", name = "make", endsWithWindow = true) => ({ sessionId, title: "build", program: name, endsWithWindow });

test("a window with an idle shell, and one whose programs keep running, close without a question", async () => {
  for (const running of [[], [program("s1", "make", false)]]) {
    const { owner, calls } = terminalWindow({ running });
    assert.equal(await owner.handleAppRequestClose(), true);
    assert.equal(calls.programs, 1);
    assert.equal(calls.asked.length, 0);
  }
});

for (const [name, answer] of [["Cancel", "cancel"], ["Escape or a closed dialog", null], ["an unknown answer", "discard"], ["a dialog service that is gone", () => { throw new Error("gone"); }]]) {
  test(`${name} keeps the window with a running program, and its tab`, async () => {
    const { owner, calls } = terminalWindow({ running: [program()], answer });
    assert.equal(await owner.handleAppRequestClose(), false);
    assert.equal(await owner.unsavedGuard.confirmTerminalTab("s1"), false);
    assert.equal(calls.asked.length, 2);
  });
}

test("Close Anyway ends the program; the question names it, is the person's, and stops the native time limit", async () => {
  posted.length = 0;
  const { owner, calls } = terminalWindow({ running: [program()], answer: "close" });
  assert.equal(await owner.handleAppRequestClose(), true);
  assert.equal(posted[0][0], "close-question-open");
  const [{ message, options }] = calls.asked;
  assert.equal(message, "“make” is still running. Closing ends it.");
  assert.equal(options.humanOnly, true);
  assert.deepEqual(options.actions.map((x) => x.value), ["cancel", "close"]);
  assert.equal(await owner.unsavedGuard.confirmTerminalTab("s1"), "end");
  assert.equal(await owner.unsavedGuard.confirmTerminalTab("s2"), "idle");
});

test("several programs are listed; one that starts while the question is open is asked about too", async () => {
  const several = terminalWindow({ running: [program(), program("s2", "ssh")] });
  await several.owner.handleAppRequestClose();
  assert.match(several.calls.asked[0].message, /^2 programs/u);
  assert.deepEqual(several.calls.asked[0].options.items, ["make", "ssh"]);
  const late = terminalWindow({ running: (turn) => (turn === 1 ? [program()] : [program(), program("s2", "ssh")]), answer: "close" });
  assert.equal(await late.owner.handleAppRequestClose(), true);
  assert.equal(late.calls.asked.length, 2);
});

test("when what runs is not known, the person is asked", async () => {
  const { owner, calls } = terminalWindow({ running: async () => { throw new Error("offline"); } });
  assert.equal(await owner.handleAppRequestClose(), false);
  assert.match(calls.asked[0].message, /may still be running/u);
});

test("unsaved work and a program are one question; only a program that was not in it is asked about again", async () => {
  for (const answer of ["discard", "save"]) {
    const both = terminalWindow({ running: [program()], tabs: [tab("a")], answer });
    assert.equal(await both.owner.handleAppRequestClose(), true);
    assert.equal(both.calls.asked.length, 1);
    assert.match(both.calls.asked[0].message, /“a” has unsaved changes[^]*“make” is still running/u);
    assert.equal(both.calls.writes.length, answer === "save" ? 1 : 0);
  }
  const kept = terminalWindow({ running: [program()], tabs: [tab("a")], answer: "cancel" });
  assert.equal(await kept.owner.handleAppRequestClose(), false);
  const late = terminalWindow({ running: (turn) => (turn === 1 ? [program()] : [program(), program("s2", "ssh")]), tabs: [tab("a")], answer: (calls) => (calls.asked.length === 1 ? "discard" : "cancel") });
  assert.equal(await late.owner.handleAppRequestClose(), false);
  assert.equal(late.calls.asked.length, 2);
});

// ---- the person chose to save before a log out, restart or shut down ------------------------

async function endReview(tabs, options) {
  const phases = [];
  const { owner, calls } = app(tabs, { ...options, rpc: async (method, params) => {
    if (method.startsWith("SessionEndRpc")) phases.push(method === "SessionEndRpc.reviewed" ? params.phase : method.split(".")[1]);
    return options?.rpc ? options.rpc(method, params) : {};
  } });
  const guard = owner.unsavedGuard;
  owner.unsavedWorkChanged = () => guard.changed();
  options?.prepare?.(owner);
  guard.start();
  await guard._sending;
  await guard._review({ requestId: "r", activityId: guard.activityId, action: "reboot" });
  guard.stop();
  return { calls, phases };
}

test("Save before a restart writes every document without a question, and tells the session it is saved first", async () => {
  const tabs = [tab("a"), tab("b")];
  const { calls, phases } = await endReview(tabs);
  assert.equal(calls.asked.length, 0);
  assert.deepEqual(calls.writes.map((w) => w.filePath), ["/home/u/a", "/home/u/b"]);
  assert.deepEqual(phases.slice(-2), ["release", "settled"]);
  assert.ok(phases.includes("asking"));
});

test("a save that fails before a restart says why and answers cancelled", async () => {
  const { calls, phases } = await endReview([tab("a")], { rpc: failing("ENOSPC") });
  assert.equal(phases.at(-1), "cancelled");
  assert.equal(calls.alerts.length, 1);
});

test("a file name that the person cancels is told apart from a dialog that could not ask", async () => {
  const before = globalThis.location;
  globalThis.location = { search: "" };
  const phaseAfter = async (closed) => {
    const { phases, calls } = await endReview([tab("a", { path: null })], { prepare: (owner) => {
      delete owner.showFileSelectorDialog;
      Object.assign(owner, { transients: { open: async () => ({ closed: Promise.resolve(closed) }) }, defaultPickerFolder: async () => "/home/u" });
    } });
    assert.equal(calls.writes.length, 0);
    return phases.at(-1);
  };
  try {
    for (const closed of [{ reason: "action", action: "cancel" }, { reason: "dismissed" }, { reason: "escape" }]) assert.equal(await phaseAfter(closed), "declined", JSON.stringify(closed));
    for (const reason of ["host-unavailable", "timeout", "not-shown", "stale", "source-destroyed"]) assert.equal(await phaseAfter({ reason }), "cancelled", reason);
  } finally { if (before) globalThis.location = before; else delete globalThis.location; }
});

/** An app that saves by itself before it closes. */
function settling(settle, { answer = "cancel", session = false } = {}) {
  const { owner, calls } = app([], { answer });
  const kept = { again: 0 };
  Object.assign(owner, { unsavedWork: () => (kept.open ? [{ id: "x", title: "Display" }] : []), settleUnsavedWork: settle, keepUnsavedWorkAgain() { kept.again += 1; } });
  kept.open = true;
  return { owner, calls, kept, end: () => (session ? owner.unsavedGuard.saveEverything() : owner.unsavedGuard.confirmClose()) };
}

for (const session of [false, true]) {
  const when = session ? "before a log out" : "before the window closes";
  test(`what an app saves by itself ${when} and can't is told in a dialog, never raw`, async () => {
    const own = settling(async () => { throw Object.assign(new Error("EIO: i/o error"), { forPerson: "The app's own sentence." }); }, { session });
    assert.equal(await own.end(), false);
    assert.deepEqual([own.calls.alerts, own.calls.asked.length, own.kept.again], [["The app's own sentence."], 0, 1]);
    const other = settling(async () => { throw Object.assign(new Error("ENOSPC"), { code: "ENOSPC" }); }, { session });
    assert.equal(await other.end(), false);
    assert.deepEqual([other.calls.alerts.length, other.calls.alerts[0].includes("no space left"), other.calls.alerts[0].includes("ENOSPC")], [1, true, false]);
  });
}

test("after a log out's save the window goes on as before: another window may still cancel it", async () => {
  const saved = settling(async () => { saved.kept.open = false; }, { session: true });
  assert.equal(await saved.end(), true);
  assert.equal(saved.kept.again, 1);
});

test("a log out that meets a window that is closing brings nothing back that was given up", async () => {
  const { owner, kept } = settling(async () => {}, { answer: "discard" });
  owner.forgetUnsavedWork = async () => { kept.open = false; };
  const closing = owner.unsavedGuard.confirmClose(), end = owner.unsavedGuard.saveEverything();
  assert.deepEqual([await closing, await end, kept.again], [true, true, 0]);
});

/** The window with everything the shared shell saves after a timer still waiting. */
function withLateSaves(extra = {}) {
  const { owner, calls } = app([tab("a", { dirty: false })], { answer: "cancel" });
  const sent = [];
  Object.assign(owner, {
    _saveStateTimer: setTimeout(() => sent.push("timer"), 5000), persistTabsState: () => sent.push("tabs"),
    _appViewState: { save: async () => { sent.push("view"); } }, terminalPanel: { saveZoom: async () => { sent.push("zoom"); } }, ...extra,
  });
  return { owner, calls, sent, end: () => clearTimeout(owner._saveStateTimer) };
}

test("what waits for a timer is saved before the window goes and before the session ends, not when the window stays", async () => {
  for (const go of ["confirmClose", "saveEverything"]) {
    const { owner, sent, end } = withLateSaves();
    assert.equal(await owner.unsavedGuard[go](), true);
    assert.deepEqual([...sent].sort(), ["tabs", "view", "zoom"], go);
    end();
  }
  const stays = withLateSaves({ unsavedWork: () => [{ id: "x", title: "x" }] });
  assert.equal(await stays.owner.unsavedGuard.confirmClose(), false);
  assert.deepEqual(stays.sent, []);
  stays.end();
});

test("a late save that hangs or fails doesn't hold the window longer than the native side waits", async () => {
  const hangs = withLateSaves({ _appViewState: { save: () => new Promise(() => {}) } }), started = Date.now();
  assert.equal(await hangs.owner.unsavedGuard.confirmClose(), true);
  assert.ok(Date.now() - started < 900);
  const fails = withLateSaves({ _appViewState: { save: async () => { throw new Error("gone"); } } });
  assert.equal(await fails.owner.unsavedGuard.confirmClose(), true);
  assert.equal(fails.calls.alerts.length, 0);
});

/** A window whose question was answered with Don't Save while a log out already waits for it. */
async function givenUpDuringLogOut(owner, answered, stillHereMs) {
  const guard = owner.unsavedGuard;
  guard.stillHereMs = stillHereMs;
  const closing = guard.confirmClose();
  while (!answered.with) await wait(1);
  const first = guard.saveEverything();
  answered.with("discard");
  assert.equal(await closing, true);
  return { guard, first };
}
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const answering = () => { const answered = { ask: () => new Promise((resolve) => { answered.with = resolve; }) }; return answered; };

test("a log out never saves what was given up in a window that goes, and doesn't say that it is saved, however often it asks", async () => {
  const answered = answering(), chosen = [];
  const { owner, calls } = app([tab("a", { path: null })], { answer: answered.ask });
  owner.showFileSelectorDialog = async () => { chosen.push(1); return "/home/u/chosen"; };
  const { guard, first } = await givenUpDuringLogOut(owner, answered, 60_000), answers = [];
  void first.then((saved) => answers.push(saved));
  void guard.saveEverything().then((saved) => answers.push(saved));
  await wait(60);
  assert.deepEqual([owner.unsavedWork().length, calls.writes, chosen, answers], [1, [], [], []], "still changed, not written, no Save As, no answer: its page ends first");
  guard.stop();
});

test("a window that stays after an accepted Don't Save: the log out stops, and newer work under the same id is saved again", async () => {
  // Like Chat or Settings: one entry with a fixed id, and no keepDraft().
  const answered = answering(), saved = [], { owner } = app([], { answer: answered.ask });
  Object.assign(owner, { config: { appId: "org.example.Chat", title: "Chat" }, unsavedWork: () => (owner.text ? [{ id: "drafts", title: "Chat" }] : []), saveUnsavedWork: async () => { saved.push(owner.text); owner.text = ""; return true; }, text: "refused" });
  const { guard, first } = await givenUpDuringLogOut(owner, answered, 40);
  assert.equal(await first, false, "nobody saved it, so nobody says so");
  assert.deepEqual(saved, []);
  owner.text = "newer";
  assert.equal(await guard.saveEverything(), true);
  assert.deepEqual(saved, ["newer"]);
});

test("the session asks a window that was told to go: no answer before it is gone, cancelled when it stays", async () => {
  const phases = [], { owner } = app([tab("a")], { answer: "discard", rpc: async (method, params) => { if (method === "SessionEndRpc.reviewed") phases.push(params.phase); return {}; } });
  const guard = owner.unsavedGuard;
  guard.stillHereMs = 40;
  assert.equal(await guard.confirmClose(), true);
  const review = guard._review({ requestId: "r", activityId: guard.activityId });
  await wait(10);
  assert.deepEqual(phases, []);
  await review;
  assert.deepEqual(phases, ["cancelled"]);
});

/** A log out meets a window whose close question is open; the question is answered with `answer`. */
async function reviewedDuringQuestion(answer, { rpc } = {}) {
  const phases = [], answered = answering();
  const { owner } = app([tab("a")], { answer: answered.ask, rpc: async (method, params) => { if (method === "SessionEndRpc.reviewed") { phases.push(params.phase); await rpc?.(params); } return {}; } });
  const guard = owner.unsavedGuard;
  guard.stillHereMs = 60;
  const closing = guard.confirmClose().then((may) => { phases.push(`may close: ${may}`); return may; });
  while (!answered.with) await wait(1);
  const review = guard._review({ requestId: "r", activityId: guard.activityId });
  await wait(5);
  answered.with(answer);
  await closing;
  return { phases, review, guard };
}

test("a window that a log out waits for says that it closes before it may close, and cancels when it stays", async () => {
  const { phases, review } = await reviewedDuringQuestion("discard");
  assert.deepEqual(phases, ["asking", "leaving", "may close: true"]);
  await review;
  assert.deepEqual(phases.slice(3), ["cancelled"]);
  const kept = await reviewedDuringQuestion("cancel");
  await kept.review;
  assert.equal(kept.phases.includes("leaving"), false);
  const closing = kept.phases.length;
  assert.equal(await kept.guard.confirmClose().then(() => kept.phases.length), closing, "the log out is over: nothing more is said");
});

test("a session that doesn't answer doesn't keep the window open", async () => {
  const started = Date.now();
  const { phases, guard } = await reviewedDuringQuestion("discard", { rpc: ({ phase }) => (phase === "leaving" ? new Promise(() => {}) : null) });
  assert.equal(phases.at(-1), "may close: true");
  assert.ok(Date.now() - started < 900);
  guard.stop();
});

test("a tab that was given up and could not be closed counts again as soon as the app says so", async () => {
  const doc = tab("a"), { owner, calls } = app([doc], { answer: "discard" });
  assert.equal(await owner.unsavedGuard.confirmItem({ id: "a" }), true);
  owner.keepUnsavedWorkAgain();
  assert.equal(await owner.unsavedGuard.saveEverything(), true);
  assert.equal(calls.writes.length, 1);
  // Without a word from the app: the tab is still there, so "everything is saved" would be wrong.
  doc.dirty = true;
  assert.equal(await owner.unsavedGuard.confirmItem({ id: "a" }), true);
  assert.equal(await owner.unsavedGuard.saveEverything(), false);
  assert.equal(calls.writes.length, 1);
  assert.equal(await owner.unsavedGuard.saveEverything(), true, "and then it counts");
});

test("a close that is called off after Don't Save makes everything count again", async () => {
  const { owner, calls } = app([tab("a")], { answer: "discard" });
  Object.assign(owner, { terminalPanels: () => [{ liveSessionIds: () => ["s"] }], runningPrograms: async () => [], askRunning: async () => "cancel" });
  let looked = 0; owner.runningPrograms = async () => (looked++ ? [{ sessionId: "s", program: "make" }] : []);
  assert.equal(await owner.unsavedGuard.confirmClose(), false);
  assert.equal(await owner.unsavedGuard.saveEverything(), true);
  assert.equal(calls.writes.length, 1);
});

test("what is typed while the last changes are on their way is asked about", async () => {
  const doc = tab("a", { dirty: false }), { owner, calls } = app([doc], { answer: "cancel" });
  owner.keepLastChanges = async () => { doc.dirty = true; };
  assert.equal(await owner.unsavedGuard.confirmClose(), false);
  assert.equal(calls.asked.length, 1);
});

test("a window with nothing unsaved hears that the session ends", async () => {
  const { owner, sent, end } = withLateSaves(), heard = new Map();
  owner.appClient = { rpcClient: { socket: { on: (topic, fn) => heard.set(topic, fn), off: (topic) => heard.delete(topic) } } };
  owner.unsavedGuard.start();
  heard.get("session-end:preparing")({ count: 0 });
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.deepEqual([...sent].sort(), ["tabs", "view", "zoom"]);
  owner.unsavedGuard.stop();
  assert.equal(heard.has("session-end:preparing"), false);
  end();
});
