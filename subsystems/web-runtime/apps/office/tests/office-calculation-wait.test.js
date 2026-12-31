import test from "node:test";
import assert from "node:assert/strict";
import { SheetsEngineAdapter } from "../src/client/components/sheets/SheetsEngineAdapter.js";

/** A sheet whose engine needs `ms` to write its results. */
function sheet(ms) {
  const listeners = new Set(), adapter = Object.create(SheetsEngineAdapter.prototype), told = { started: 0, written: 0 };
  Object.assign(adapter, { currentWorkbook: { getUnitId: () => "book" }, commands: {
    onCommandExecuted: run => { listeners.add(run); return { dispose: () => listeners.delete(run) }; },
    syncExecuteCommand() { told.started += 1; setTimeout(() => { told.written += 1; for (const run of [...listeners]) run({ id: "formula.mutation.set-formula-calculation-notification", params: { functionsExecutedState: 3 } }); }, ms * told.started); }
  } });
  return { adapter, told, listeners };
}

test("a save or a read waits for a calculation that is already running, so it never holds an old total", async () => {
  const { adapter, told, listeners } = sheet(40);
  adapter._dirtyRanges = [];
  adapter._calculateNow();   // as the grid does by itself, a moment after a change or on opening
  assert.equal(told.written, 0);
  await adapter._calculated();
  assert.deepEqual(told, { started: 1, written: 1 });
  assert.equal(listeners.size, 0);
});

test("a change that waits for its turn is calculated at once, and nothing to calculate takes no time", async () => {
  const { adapter, told } = sheet(5);
  await adapter._calculated();
  assert.deepEqual(told, { started: 0, written: 0 });
  adapter._dirtyRanges = [{}];
  await adapter._calculated();
  await adapter._calculated();
  assert.deepEqual(told, { started: 1, written: 1 });
});

test("two calculations one after another: the wait is for the last one, and progress is not an end", async () => {
  const { adapter, told, listeners } = sheet(10);
  adapter._dirtyRanges = [];
  adapter._calculateNow();
  for (const run of listeners) run({ id: "formula.mutation.set-formula-calculation-notification", params: { stageInfo: {} } });
  adapter._dirtyRanges = [{}];
  await adapter._calculated();
  assert.deepEqual(told, { started: 2, written: 2 });
});

test("a calculation that took too long does not end the wait for the next one", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const turn = () => new Promise(resolve => { setImmediate(resolve); }), { adapter, listeners } = sheet(1e6);
  const end = () => { for (const run of [...listeners]) run({ id: "formula.mutation.set-formula-calculation-notification", params: { functionsExecutedState: 3 } }); };
  adapter._dirtyRanges = [];
  const first = adapter._calculated();
  t.mock.timers.tick(3000);
  await first;
  adapter._dirtyRanges = [{}];
  let isOver = false;
  const second = adapter._calculated().then(() => { isOver = true; });
  end(); t.mock.timers.tick(1); await turn();
  assert.equal(isOver, false, "that was the end of the first");
  end(); t.mock.timers.tick(1); await second;
});
