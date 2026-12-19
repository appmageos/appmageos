// Deleting an account keeps the person's data unless the checkbox is turned on, and the dialog says
// what stays (user-home-persistence.md, "When an account is deleted"; decided 2026-12-17).
import test from "node:test";
import assert from "node:assert/strict";
import { ownGlobals } from "./helpers/own-globals.js";
import { fakeContainer, countingShell } from "./helpers/panel-harness.js";

ownGlobals({ window: {} });
const { default: UsersPanel } = await import("../src/client/components/panels/UsersPanel.js");

const t = (s, r) => String(s).replace(/\{(\w+)\}/g, (_m, k) => r?.[k]);

function setUp({ choice, notes = { joined: false, virtualMachines: 0, canErase: true }, result = { data: "kept" } }) {
  const calls = [];
  const asked = [];
  const shell = countingShell({
    t,
    ensureElevated: async () => "token",
    destructiveDialog: async (message, options) => { asked.push({ message, options, plain: true }); return choice; },
    destructiveOptionDialog: async (message, options) => { asked.push({ message, options }); return choice; },
    rpc: async (method, params) => {
      calls.push({ method, params });
      if (method === "SystemRpc.userRemovalNotes") { if (!notes) throw new Error("off"); return notes; }
      if (method === "SystemRpc.deleteUser") { if (result instanceof Error) throw result; return result; }
      return {};
    },
  });
  const panel = new UsersPanel();
  panel.shell = shell;
  panel.render = async () => {};
  const container = fakeContainer();
  const button = container.querySelector(".btn-delete-user");
  button.dataset.user = "dee";
  return { panel, shell, container, button, calls, asked, deleted: () => calls.filter(call => call.method === "SystemRpc.deleteUser").map(call => call.params) };
}

async function press(setup) {
  await setup.panel.bindEvents(setup.shell, setup.container);
  setup.panel.bindEvents = async () => {};
  await setup.button.onclick({ stopPropagation() {} });
  return setup;
}

test("the checkbox decides, and nothing is deleted without a confirmation", async () => {
  assert.deepEqual((await press(setUp({ choice: { option: false } }))).deleted(), [{ username: "dee", erase: false }]);
  assert.deepEqual((await press(setUp({ choice: { option: true }, result: { data: "erased" } }))).deleted(), [{ username: "dee", erase: true }]);
  assert.deepEqual((await press(setUp({ choice: null }))).deleted(), []);
});

test("the dialog says the data is kept, uses space and where to erase it; only a person answers", async () => {
  const { asked } = await press(setUp({ choice: null }));
  const { message, options } = asked[0];
  assert.match(message, /Unless you choose to erase them.*kept.*use space.*administrator.*Storage/);
  assert.doesNotMatch(message, /can't be undone/);
  assert.equal(options.humanOnly, true);
  assert.match(options.option.label, /^Also erase .* can't be undone\.$/);
  assert.notEqual(options.option.primary, options.labels.primary);
  assert.ok(!options.items.some(item => /Virtual machines|joined/.test(item)));
});

test("virtual machines and a joined computer are named when they stay", async () => {
  const both = await press(setUp({ choice: null, notes: { joined: true, virtualMachines: 2, canErase: true } }));
  assert.ok(both.asked[0].options.items.some(item => /Virtual machines/.test(item)));
  assert.ok(both.asked[0].options.items.some(item => /stays joined.*Online Accounts/.test(item)));
  const unknown = await press(setUp({ choice: null, notes: null }));
  assert.ok(unknown.asked[0].options.items.some(item => /Virtual machines/.test(item)), "unknown is said too");
});

test("the result is what really happened, and an error is never raw text", async () => {
  for (const [data, words] of [["kept", /kept/], ["erased", /was erased/], ["erasing", /still being erased/], ["none", /was deleted\.$/]]) {
    const { shell } = await press(setUp({ choice: { option: data !== "kept" }, result: { data } }));
    assert.match(shell.statuses.at(-1).text, words);
    assert.equal(shell.statuses.at(-1).type, "success");
  }
  for (const [said, words] of [
    ["User operation failed: Sign out the user and verify the account identity", /still signed in/],
    ["User operation failed: The removal is not confirmed yet. The computer finishes it by itself.", /isn't finished yet/],
    ["User operation failed: org.freedesktop.DBus.Error.NoReply", /couldn't be deleted/],
  ]) {
    const { shell } = await press(setUp({ choice: { option: false }, result: new Error(said) }));
    assert.equal(shell.statuses.at(-1).type, "error");
    assert.match(shell.statuses.at(-1).text, words);
    assert.doesNotMatch(shell.statuses.at(-1).text, /DBus|operation failed/);
  }
});

test("while erasing isn't available, or it isn't known, there is no checkbox and the data is kept", async () => {
  for (const notes of [{ joined: false, virtualMachines: 0, canErase: false }, { joined: false, virtualMachines: 0 }, null]) {
    const yes = await press(setUp({ choice: true, notes }));
    assert.deepEqual(yes.deleted(), [{ username: "dee", erase: false }]);
    const [{ message, options, plain }] = yes.asked;
    assert.equal(plain, true);
    assert.equal(options.option, undefined);
    assert.equal(options.humanOnly, true);
    assert.match(message, /kept.*use space/);
    assert.doesNotMatch(message, /erase/i);
    assert.deepEqual((await press(setUp({ choice: false, notes }))).deleted(), []);
  }
});
