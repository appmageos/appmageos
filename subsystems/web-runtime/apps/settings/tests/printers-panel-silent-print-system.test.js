// Settings > Printers: a print system that doesn't answer is said and asked again, not shown as "no printers".
import test, { mock } from "node:test";
import assert from "node:assert/strict";
import { fakeContainer, countingShell } from "./helpers/panel-harness.js";
import { ownGlobals } from "./helpers/own-globals.js";
import PrintersPanel from "../src/client/components/panels/PrintersPanel.js";

ownGlobals({ window: {} });

test("no answer is said, asked again, and only the list is redrawn once it answers", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    let answer = null, asked = 0;
    const shell = countingShell({ rpc: async (method) => {
      if (method !== "SystemRpc.getPrinters") return [];
      asked += 1;
      if (!answer) throw Object.assign(new Error("lpstat: raw words"), { code: "PRINT_SYSTEM_UNAVAILABLE" });
      return answer;
    } });
    const container = fakeContainer(), panel = new PrintersPanel();
    const list = container.querySelector(".settings-device-list");
    list.isConnected = true;
    await panel.render(shell, container);
    await panel.bindEvents(shell, container);
    assert.match(container.innerHTML, /print system isn't answering/u);
    assert.match(container.innerHTML, /data-retry-printers/u);
    assert.doesNotMatch(container.innerHTML, /No printer destinations available|raw words/u);
    const page = container.innerHTML;
    mock.timers.tick(2000);
    await new Promise(setImmediate);
    assert.equal(asked, 2, "asked again by itself");
    answer = [{ name: "office", status: "ready", state: "idle", isDefault: true }];
    await container.querySelector("[data-retry-printers]").fire("click");
    assert.match(list.innerHTML, /office/u);
    assert.equal(container.innerHTML, page, "a half-filled Add printer form stays");
    mock.timers.tick(120_000);
    await new Promise(setImmediate);
    assert.equal(asked, 3);
  } finally { mock.timers.reset(); }
});

test("an empty answer still reads as no printers", async () => {
  const container = fakeContainer(), panel = new PrintersPanel();
  await panel.render(countingShell({ rpc: async () => [] }), container);
  assert.match(container.innerHTML, /No printer destinations available/u);
});

test("a default printer or test page that fails is said in words", async () => {
  for (const [selector, dataset, method, sentence] of [
    ["[data-default-printer]", { defaultPrinter: "office" }, "SystemRpc.setDefaultPrinter", /^office was not made the default printer/u],
    ["[data-test-printer]", { testPrinter: "office" }, "SystemRpc.printTestPage", /^The test page was not sent to office/u]
  ]) {
    const clicks = [], told = [];
    const container = {
      querySelector: () => null,
      querySelectorAll: (wanted) => (wanted === selector ? [{ dataset, addEventListener: (_type, run) => { clicks.push(run); } }] : [])
    };
    const asked = [];
    const shell = countingShell({ rpc: async (name) => { asked.push(name); throw new Error("lpadmin: raw words"); } }), panel = new PrintersPanel();
    panel.shell = shell;
    shell.t = (text, values = {}) => text.replace(/\{(\w+)\}/gu, (_all, key) => values[key]);
    shell.alertDialog = async (text) => { told.push(text); };
    panel.bindList(shell, container);
    await clicks[0]();
    assert.deepEqual(asked, [method]);
    assert.equal(told.length, 1);
    assert.match(told[0], sentence);
    assert.doesNotMatch(told[0], /raw words/u);
  }
});
