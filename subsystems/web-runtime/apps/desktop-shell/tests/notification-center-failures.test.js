// What the notification centre says when something fails or it is full (project/docs/user/desktop/notifications.md).
import test from "node:test";
import assert from "node:assert/strict";
import { OsNotificationCenter } from "../src/client/components/overlays/OsNotificationCenter.js";

function centre(count, { contract = null } = {}) {
  const problem = { hidden: true, textContent: "" }, handlers = {}, bound = {};
  const button = { dataset: { id: "n1" }, addEventListener: (_name, run) => { handlers.dismiss = run; } };
  const cards = { innerHTML: "", insertAdjacentHTML(_where, html) { this.innerHTML += html; }, querySelectorAll: (selector) => (selector === ".notif-dismiss" ? [button] : []) };
  const root = { querySelector: (selector) => ({ ".notif-cards-container": cards, ".notif-operation-error": problem }[selector] || null) };
  const nc = Object.create(OsNotificationCenter.prototype);
  Object.defineProperty(nc, "log", { value: { warn() {}, error() {} } });
  Object.assign(nc, { root, applicationContract: contract, config: {}, releaseCommandBindings() {}, overviewHtml: () => "", groupByAppSetting: "off", aiSummaries: false,
    t: (text, values = {}) => Object.entries(values).reduce((out, [key, value]) => out.replace(`{${key}}`, value), text),
    bindCommand: (_element, options) => { bound[options.commandId] = options; },
    rpc: async () => { throw new Error("ECONNREFUSED"); },
    notifications: Array.from({ length: count }, (_, index) => ({ id: `n${index + 1}`, title: "Hello", appName: "Chat" })) });
  nc.updateNotificationCards(root);
  return { nc, cards, problem, handlers, bound, button };
}
const said = { hidden: false, textContent: "That didn't work. Try again." };

test("a notification that can't be dismissed says so and stays", async () => {
  const { nc, problem, handlers, button } = centre(2);
  await handlers.dismiss({ currentTarget: button });
  assert.deepEqual(problem, said);
  assert.equal(nc.notifications.length, 2);
});

test("the same is said when the button runs the shared command", () => {
  const { problem, bound } = centre(2, { contract: { notify() {} } });
  bound["desktop.notifications.dismiss"].onError(new Error("ECONNREFUSED"));
  assert.deepEqual(problem, said);
});

test("a full centre says that it keeps the newest 50; one with room doesn't", () => {
  assert.match(centre(50).cards.innerHTML, /Only the newest 50 notifications are kept\./u);
  assert.doesNotMatch(centre(49).cards.innerHTML, /are kept/u);
});
