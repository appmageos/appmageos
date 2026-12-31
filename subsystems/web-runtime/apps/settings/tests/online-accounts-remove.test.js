// Removing an account says what is lost with it before anything goes. Spec: online-accounts.md, "Removing an account".
import test from "node:test";
import assert from "node:assert/strict";
import { ownGlobals } from "./helpers/own-globals.js";
import { countingShell, fakeContainer } from "./helpers/panel-harness.js";

let page = fakeContainer();
ownGlobals({ window: { addEventListener() {}, removeEventListener() {} }, document: { querySelector: () => null } });
const { default: OnlineAccountsPanel } = await import("../src/client/components/panels/OnlineAccountsPanel.js");

/** Presses Remove on an account's card. `unsent`: the answers of the count, one after the other; `yes`: the person's answers. */
async function remove({ unsent, yes, canSend = false, removal = () => ({ success: true }) }) {
  page = fakeContainer();
  const asked = [], questions = [], sent = [], removed = [], told = [];
  const shell = countingShell({ t: (key, values = {}) => key.replace(/\{(\w+)\}/gu, (_, name) => values[name] ?? ""),
    alertDialog: async (words) => { told.push(words); }, destructiveDialog: async (words) => { asked.push(words); return yes.shift(); },
    choiceDialog: async (words, options) => { asked.push(words); questions.push(options); return yes.shift(); },
    rpc: async (method, params) => {
      if (method === "AccountRpc.accountRemoval") { const answer = unsent.shift(); if (answer instanceof Error) throw answer; return { unsent: answer, canSend }; }
      if (method === "AccountRpc.syncNow") { sent.push(params); return { success: true }; }
      removed.push(params); return removal(params);
    } });
  const panel = Object.assign(new OnlineAccountsPanel(), { shell, container: page }); panel.render = async () => {};
  page.querySelector(".btn-card-delete-account").dataset.id = "acc_1";
  panel._bindEvents(page);
  const button = page.querySelector(".btn-card-delete-account"); await button.fire("click", { currentTarget: button });
  return { asked, questions, sent, removed, told, statuses: shell.statuses };
}
const NONE = { count: 0, apps: {}, unknown: [] }, THREE = { count: 3, apps: { Calendar: 3 }, unknown: [] };

test("the question says how many changes are lost, and only a yes removes the account", async () => {
  const no = await remove({ unsent: [THREE], yes: ["cancel"] });
  assert.match(no.asked[0], /never sent to the account and will be lost: 3/u);
  assert.deepEqual(no.removed, []);
  assert.deepEqual((await remove({ unsent: [THREE], yes: ["remove"] })).removed, [{ accountId: "acc_1", loseUnsent: 3 }]);
  const plain = await remove({ unsent: [NONE], yes: [true] });
  assert.deepEqual(plain.removed, [{ accountId: "acc_1" }]);
  assert.doesNotMatch(plain.asked[0], /lost/u);
});

test("when nobody can say what waits, the question says that; more changes meanwhile are asked about again", async () => {
  const unknown = await remove({ unsent: [new Error("EIO")], yes: ["remove"] });
  assert.match(unknown.asked[0], /can't be checked just now/u); assert.doesNotMatch(unknown.asked[0], /EIO/u);
  assert.deepEqual(unknown.removed, [{ accountId: "acc_1", loseUnsent: "unknown" }]);
  const more = await remove({ unsent: [NONE, THREE], yes: [true, "cancel"], removal: () => { throw Object.assign(new Error("x"), { code: "UNSENT_CHANGES" }); } });
  assert.deepEqual([more.asked.length, more.removed.length, more.told], [2, 1, []]);
  assert.match(more.asked[1], /lost: 3/u);
});

test("data that is still there is not called gone", async () => {
  const later = await remove({ unsent: [NONE], yes: [true], removal: () => ({ success: true, finishesLater: ["Calendar"] }) });
  assert.match(later.statuses[0].text, /goes the next time you log in/u);
});

test("the question names the app, only a person can answer it, and an account that can't be reached can still be removed", async () => {
  const shut = await remove({ unsent: [THREE], yes: ["remove"] }), [question] = shut.questions;
  assert.deepEqual([question.items, question.humanOnly, question.actions.map((action) => action.id)], [["Calendar: 3"], true, ["cancel", "remove"]]);
  assert.deepEqual(shut.removed, [{ accountId: "acc_1", loseUnsent: 3 }]);
});

test("Send first sends, counts again and asks again; it never removes by itself", async () => {
  const all = await remove({ unsent: [THREE, NONE], yes: ["send", false], canSend: true });
  assert.deepEqual([all.questions[0].actions.map((action) => action.id), all.sent, all.removed], [["cancel", "send", "remove"], [{ accountId: "acc_1" }], []]);
  assert.doesNotMatch(all.asked[1], /lost|Not everything/u);
  const some = await remove({ unsent: [THREE, { ...THREE, count: 1, apps: { Calendar: 1 } }], yes: ["send", "remove"], canSend: true });
  assert.match(some.asked[1], /Not everything could be sent[\s\S]*lost: 1/u);
  assert.deepEqual(some.removed, [{ accountId: "acc_1", loseUnsent: 1 }]);
});
