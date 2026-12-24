// One's own password is changed with the current one, also from Settings › Users; another person's
// password is an administrator's change (privilege-elevation-and-root-execution.md).
import test from "node:test";
import assert from "node:assert/strict";
import { ownGlobals } from "./helpers/own-globals.js";
import { fakeContainer, fakeElement, countingShell } from "./helpers/panel-harness.js";

ownGlobals({ window: {} });
const { default: UsersPanel } = await import("../src/client/components/panels/UsersPanel.js");

async function change({ username, current }) {
  const calls = [];
  const shell = countingShell({
    ensureElevated: async () => { calls.push(["elevate"]); return "token"; },
    rpc: async (method, params) => { calls.push([method, params]); return {}; },
  });
  const panel = new UsersPanel();
  Object.assign(panel, { shell, ownUsername: "ravi", render: async () => {} });
  const container = fakeContainer();
  const card = fakeElement("card");
  card.dataset.username = username;
  const fields = { ".edit-new-password": "new", ".edit-confirm-password": "new", ".edit-current-password": current };
  card.querySelector = (selector) => (selector in fields ? { ...fakeElement(selector), value: fields[selector] } : fakeElement(selector));
  const button = container.querySelector(".btn-change-password");
  button.closest = () => card;
  await panel.bindEvents(shell, container);
  await button.onclick({ stopPropagation() {} });
  return calls.filter(([name]) => name === "elevate" || /Password/.test(name));
}

test("one's own password goes with the current one and asks for no approval", async () => {
  assert.deepEqual(await change({ username: "ravi", current: "old" }),
    [["SystemRpc.changeMyPassword", { currentPassword: "old", newPassword: "new" }]]);
  assert.deepEqual(await change({ username: "ravi", current: "" }), [], "nothing is sent without it");
});

test("another person's password is an administrator's change", async () => {
  assert.deepEqual(await change({ username: "dee", current: undefined }),
    [["elevate"], ["SystemRpc.setUserPassword", { username: "dee", password: "new" }]]);
});
