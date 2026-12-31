// A print system that doesn't answer is said and asked again; it is never shown as "no printers".
import test, { mock } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { PrintQueueModel } from "../src/client/PrintQueueModel.js";
import { OsPrintQueueApp } from "../src/client/components/OsPrintQueueApp.js";

const RETRY_DELAYS = [2000, 5000, 15000];
const down = () => Object.assign(new Error("The print system does not answer"), { code: "PRINT_SYSTEM_UNAVAILABLE" });

const source = await readFile(new URL("../../system-ui-server/src/server/rpc/SystemRpc.js", import.meta.url), "utf8");
const body = /async getPrinters\(\) \{([\s\S]*?)\n  \}\n\n  @rpcMethod/u.exec(source)?.[1];
assert.ok(body, "the production printer query must be tested");
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
const getPrinters = (run) => new AsyncFunction(body).call({ _execFile: run });

test("the server tells no printers from no answer", async () => {
  assert.deepEqual(await getPrinters(async () => { throw new Error("lpstat: No destinations added."); }), []);
  for (const words of ["lpstat: Scheduler is not running.", "lpstat: Bad file descriptor", "Command failed: lpstat -p -d", "spawn lpstat ENOENT"]) {
    await assert.rejects(getPrinters(async () => { throw new Error(words); }), { code: "PRINT_SYSTEM_UNAVAILABLE" }, words);
  }
  assert.deepEqual((await getPrinters(async () => "printer office is idle.  enabled since today\nsystem default destination: office")).map(p => [p.name, p.status, p.isDefault]), [["office", "ready", true]]);
});

test("the queue asks again by itself, more slowly each time, until there is an answer", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    let asked = 0, answers = false, drawn = 0;
    const model = new PrintQueueModel({ delegate: { onRender: () => { drawn += 1; }, onRefresh: async () => { asked += 1; if (!answers) throw down(); return { printers: [{ name: "office" }], jobs: [] }; } } });
    await assert.rejects(model.refresh(), { code: "PRINT_SYSTEM_UNAVAILABLE" });
    assert.equal(model.getState().lastRefreshError, "PRINT_SYSTEM_UNAVAILABLE");
    assert.equal(model.getPrinters().error, "PRINT_SYSTEM_UNAVAILABLE", "the Assistant isn't told there are none");
    const once = drawn;
    for (const delay of [RETRY_DELAYS[0], RETRY_DELAYS[1]]) {
      const before = asked;
      mock.timers.tick(delay - 1);
      assert.equal(asked, before);
      mock.timers.tick(1);
      await new Promise(setImmediate);
      assert.equal(asked, before + 1);
    }
    assert.equal(drawn, once, "the same failure again redraws nothing");
    answers = true;
    mock.timers.tick(RETRY_DELAYS[2]);
    await new Promise(setImmediate);
    assert.equal(model.getState().lastRefreshError, null);
    assert.equal(model.getPrinters().total, 1);
    assert.equal(model.getPrinters().error, undefined);
    const settled = asked;
    mock.timers.tick(120_000);
    assert.equal(asked, settled, "an answer ends the asking");
    answers = false;
    await model.refresh().catch(() => {});
    model.destroy();
    mock.timers.tick(120_000);
    assert.equal(asked, settled + 1, "a closed window asks no more");
  } finally { mock.timers.reset(); }
});

function shown(model) {
  const texts = [];
  const node = (tag, cls, text) => { if (text) texts.push(text); return { dataset: {}, style: {}, setAttribute() {}, append() {}, replaceChildren() {} }; };
  const app = Object.assign(Object.create(OsPrintQueueApp.prototype), { model, root: node(), el: node, button: (_class, label, binding) => { texts.push(`[${label}:${binding.commandId}]`); return node(); }, releaseCommandBindings() {} });
  app.t = (key) => key;
  app.renderContent();
  return texts.join(" | ");
}

test("the window says it and offers Try again; an empty list is only shown when it is an answer", () => {
  const model = new PrintQueueModel({ printers: [], jobs: [] });
  assert.match(shown(model), /No printers discovered/u);
  model.lastRefreshError = "PRINT_SYSTEM_UNAVAILABLE";
  const silent = shown(model);
  assert.match(silent, /print system isn't answering/u);
  assert.match(silent, /\[Try again:print-queue\.refresh\]/u);
  assert.doesNotMatch(silent, /No printers discovered|No print jobs/u);
  model.printers = [{ name: "office" }];
  assert.match(shown(model), /may be out of date/u);
});
