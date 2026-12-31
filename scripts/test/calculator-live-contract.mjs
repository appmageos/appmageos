// Fixture setup uses diagnostic inspection; all app operations use its semantic contract.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import assert from "node:assert/strict";
import { semanticResult } from "./appmage-live-lib.mjs";
const exec = promisify(execFile);
const uid = process.argv[2]; assert.match(uid || "", /^\d+$/);
const instance = `calculator-test-${crypto.randomUUID()}`;
const directory = await mkdtemp("/tmp/appmage-calculator-test-");
const storageKey = `appmage.calculator.test.${instance}`;
let target;
async function cli(args) {
  const { stdout } = await exec("os-cfg", [...args, "--uid", uid], { timeout: 30000, maxBuffer: 1024 * 1024 });
  return JSON.parse(stdout);
}
const rpc = (method, params = {}) => cli(["rpc", "call", method, "--params-base64", Buffer.from(JSON.stringify(params)).toString("base64url")]);
async function diagnostic(code) {
  const file = `${directory}/fixture.js`;
  await writeFile(file, code);
  const result = await cli(["ui", "eval", file, "--surface", target.controllerInstanceId]);
  if (!result?.results) return result;
  assert.equal(result.ok, true);
  assert.equal(result.generation, target.generation);
  assert.equal(result.results?.[0]?.ok, true);
  return result.results[0].value;
}
async function command(id, value = {}) {
  const response = await cli(["ui", "semantic", JSON.stringify(target), "command", id, "--value", JSON.stringify(value)]);
  return semanticResult(response, target, id).data;
}
const state = async () => (await command("app.state.read", { id: "calculator.state" })).value;
let originalHistory;
try {
  await rpc("DesktopAppRegistryRpc.launchApp", { id: "org.appmage.Calculator", startupIntent: "new", windowInstanceId: instance });
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    const matches = (await cli(["ui", "surfaces"])).filter(item => item.appId === "org.appmage.Calculator" && item.windowInstanceId === instance);
    assert.ok(matches.length <= 1, "AMBIGUOUS_TARGET: fixture calculator");
    if (matches[0]?.readinessPhase === "ready") {
      target = Object.fromEntries(["appId", "surface", "windowInstanceId", "controllerInstanceId", "generation"].map(key => [key, matches[0][key]]));
      break;
    }
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  assert.ok(target, "Calculator must be ready");
  originalHistory = await diagnostic(`
    const matches = Object.values(app.layoutEngine.componentManager.componentInstances).filter(item => item.constructor.name === 'OsCalculatorApp');
    if (matches.length !== 1) throw new Error('Expected one calculator component');
    if (typeof matches[0].evaluateExpression !== 'function' || typeof matches[0].readCalculatorState !== 'function') throw new Error('Component-owned Calculator helpers not installed');
    if (typeof matches[0].evaluateAgentExpression === 'function') throw new Error('Obsolete agent-only Calculator adapter still loaded');
    const domain = matches[0].model;
    if (domain.storageKey !== 'appmage.calculator.history') throw new Error('Unexpected history storage');
    const before = localStorage.getItem(domain.storageKey);
    domain.storageKey = ${JSON.stringify(storageKey)};
    domain.history = [];
    domain.notify('fixture-isolation');
    return before;
  `);
  await command("calculator.evaluate", "2+3*4"); assert.equal((await state()).value, "14");
  await command("calculator.scientific.set", true); assert.equal((await state()).isScientific, true);
  await command("calculator.evaluate", "√(81)"); assert.equal((await state()).value, "9");
  await command("calculator.clear");
  await command("calculator.input", { action: "digit", value: "8" });
  await command("calculator.input", { action: "negate" }); assert.equal((await state()).value, "-8");
  await command("calculator.clear");

  // 1. Human button click parity
  const buttonClickResult = await diagnostic(`
    const waitFor = async (predicate, timeout = 3000) => {
      const start = Date.now();
      while (Date.now() - start < timeout) {
        if (predicate()) return;
        await new Promise(r => setTimeout(r, 20));
      }
      throw new Error('Timeout waiting for state condition');
    };
    const inputEl = document.querySelector('.osa-calc-input');
    const getBtn = label => {
      const b = Array.from(document.querySelectorAll('.osa-calc-btn')).find(el => el.textContent.trim() === label);
      if (!b) throw new Error('Missing button: ' + label);
      return b;
    };
    const equalsBtn = document.querySelector('[data-command="calculator.evaluate"]') || getBtn('=');

    getBtn('5').click();
    await waitFor(() => inputEl.textContent.trim() === '5');
    getBtn('+').click();
    await waitFor(() => inputEl.textContent.trim() === '5+');
    getBtn('7').click();
    await waitFor(() => inputEl.textContent.trim() === '5+7');
    equalsBtn.click();
    await waitFor(() => inputEl.textContent.trim() === '12');
    return { inputVal: inputEl.textContent.trim() };
  `);
  assert.equal(buttonClickResult.inputVal, "12");
  assert.equal((await state()).value, "12");

  // Human button click negate, backspace, and clear
  const buttonModifiersResult = await diagnostic(`
    const waitFor = async (predicate, timeout = 3000) => {
      const start = Date.now();
      while (Date.now() - start < timeout) {
        if (predicate()) return;
        await new Promise(r => setTimeout(r, 20));
      }
      throw new Error('Timeout waiting for state condition');
    };
    const inputEl = document.querySelector('.osa-calc-input');
    const getBtn = label => Array.from(document.querySelectorAll('.osa-calc-btn')).find(el => el.textContent.trim() === label);
    const clearBtn = document.querySelector('[data-command="calculator.clear"]') || getBtn('AC');

    clearBtn.click();
    await waitFor(() => inputEl.textContent.trim() === '0');
    getBtn('4').click();
    await waitFor(() => inputEl.textContent.trim() === '4');
    getBtn('5').click();
    await waitFor(() => inputEl.textContent.trim() === '45');
    getBtn('±').click();
    await waitFor(() => inputEl.textContent.trim() === '-45');
    const negVal = inputEl.textContent.trim();
    getBtn('⌫').click();
    await waitFor(() => inputEl.textContent.trim() === '-4');
    const bsVal = inputEl.textContent.trim();
    clearBtn.click();
    await waitFor(() => inputEl.textContent.trim() === '0');
    const clearVal = inputEl.textContent.trim();
    return { negVal, bsVal, clearVal };
  `);
  assert.equal(buttonModifiersResult.negVal, "-45");
  assert.equal(buttonModifiersResult.bsVal, "-4");
  assert.equal(buttonModifiersResult.clearVal, "0");
  assert.equal((await state()).value, "0");

  // 2. Human keyboard shortcut parity
  const keyboardResult = await diagnostic(`
    const waitFor = async (predicate, timeout = 3000) => {
      const start = Date.now();
      while (Date.now() - start < timeout) {
        if (predicate()) return;
        await new Promise(r => setTimeout(r, 20));
      }
      throw new Error('Timeout waiting for state condition');
    };
    const inputEl = document.querySelector('.osa-calc-input');
    const press = key => window.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));

    press('9');
    await waitFor(() => inputEl.textContent.trim() === '9');
    press('*');
    await waitFor(() => inputEl.textContent.trim() === '9×');
    press('6');
    await waitFor(() => inputEl.textContent.trim() === '9×6');
    press('Enter');
    await waitFor(() => inputEl.textContent.trim() === '54');
    return { inputVal: inputEl.textContent.trim() };
  `);
  assert.equal(keyboardResult.inputVal, "54");
  assert.equal((await state()).value, "54");

  // 3. Human error display and recovery parity
  const errorResult = await diagnostic(`
    const waitFor = async (predicate, timeout = 3000) => {
      const start = Date.now();
      while (Date.now() - start < timeout) {
        if (predicate()) return;
        await new Promise(r => setTimeout(r, 20));
      }
      throw new Error('Timeout waiting for state condition');
    };
    const inputEl = document.querySelector('.osa-calc-input');
    const press = key => window.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));

    press('/');
    await waitFor(() => inputEl.textContent.trim() === '54÷');
    press('0');
    await waitFor(() => inputEl.textContent.trim() === '54÷0');
    press('Enter');
    await waitFor(() => inputEl.textContent.trim() === 'Error');
    return { errorVal: inputEl.textContent.trim() };
  `);
  assert.equal(errorResult.errorVal, "Error");
  assert.equal((await state()).hasError, true);

  // Recovery: keydown Escape clears Error display
  await diagnostic(`
    const waitFor = async (predicate, timeout = 3000) => {
      const start = Date.now();
      while (Date.now() - start < timeout) {
        if (predicate()) return;
        await new Promise(r => setTimeout(r, 20));
      }
      throw new Error('Timeout waiting for state condition');
    };
    const inputEl = document.querySelector('.osa-calc-input');
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await waitFor(() => inputEl.textContent.trim() === '0');
  `);
  assert.equal((await state()).value, "0");
  assert.equal((await state()).hasError, false);


  // 4. History tape human button parity
  await command("calculator.evaluate", "10+20");
  await command("calculator.evaluate", "40+50");
  await command("calculator.history.set-visible", true); assert.equal((await state()).isHistoryOpen, true);
  const history = (await command("app.state.read", { id: "calculator.history" })).value.entries;
  assert.equal((await command("calculator.history.list")).entries.length, history.length);
  assert.ok(history.length >= 2);

  // Human click on history item loads item result
  const historyClickResult = await diagnostic(`
    const waitFor = async (predicate, timeout = 3000) => {
      const start = Date.now();
      while (Date.now() - start < timeout) {
        if (predicate()) return;
        await new Promise(r => setTimeout(r, 20));
      }
      throw new Error('Timeout waiting for state condition');
    };
    const inputEl = document.querySelector('.osa-calc-input');
    const item = document.querySelector('.osa-calc-history-item');
    if (!item) throw new Error('Missing history item element');
    const expected = item.querySelector('.osa-calc-history-item-result')?.textContent?.trim();
    item.click();
    await waitFor(() => inputEl.textContent.trim() === expected);
    return { inputVal: inputEl.textContent.trim() };
  `);
  assert.equal(historyClickResult.inputVal, history[0].result);
  assert.equal((await state()).value, history[0].result);

  // Human click clear history button
  const clearHistoryResult = await diagnostic(`
    const waitFor = async (predicate, timeout = 3000) => {
      const start = Date.now();
      while (Date.now() - start < timeout) {
        if (predicate()) return;
        await new Promise(r => setTimeout(r, 20));
      }
      throw new Error('Timeout waiting for state condition');
    };
    const clearBtn = document.querySelector('.osa-calc-history-clear-btn');
    if (!clearBtn) throw new Error('Missing clear history button');
    clearBtn.click();
    await waitFor(() => document.querySelectorAll('.osa-calc-history-item').length === 0);
    const isDisabled = clearBtn.disabled || clearBtn.getAttribute('aria-disabled') === 'true';
    return { itemsCount: 0, isDisabled };
  `);
  assert.equal(clearHistoryResult.itemsCount, 0);
  assert.equal(clearHistoryResult.isDisabled, true);
  assert.equal((await state()).historyCount, 0);



  // 5. Stale target / generation rejection test
  await assert.rejects(
    cli(["ui", "semantic", JSON.stringify({ ...target, generation: target.generation + 999 }), "command", "calculator.clear"]),
    error => /generation changed/i.test(error.message || "") || /generation changed/i.test(error.stderr || "")
  );

  // 6. Semantic evaluate error safety
  await assert.rejects(command("calculator.evaluate", "1/0")); assert.equal((await state()).hasError, true);
  await command("calculator.clear"); assert.equal((await state()).value, "0");

  // 7. Copy, paste and the angle unit, which is put back
  await command("calculator.paste", { text: "6*7" }); assert.equal((await state()).value, "6*7");
  await assert.rejects(command("calculator.paste", { text: "not a sum" })); assert.equal((await state()).value, "6*7");
  await command("calculator.evaluate", "6*7");
  assert.equal((await command("calculator.copy")).value, "42");
  const angleUnit = (await state()).angleUnit;
  const otherUnit = angleUnit === "deg" ? "rad" : "deg";
  try { await command("calculator.angle.set", otherUnit); assert.equal((await state()).angleUnit, otherUnit); }
  finally { await command("calculator.angle.set", angleUnit); }
  await command("calculator.clear");

  // 8. Verify real user history remains untouched
  assert.equal(await diagnostic("return localStorage.getItem('appmage.calculator.history');"), originalHistory, "Real user history unchanged");
} finally {
  if (target) await diagnostic(`
    localStorage.removeItem(${JSON.stringify(storageKey)});
    if (new URLSearchParams(location.search).get('windowInstanceId') !== ${JSON.stringify(instance)}) throw new Error('STALE_TARGET: cleanup');
    if (!window.webkit?.messageHandlers?.appmageWindow) throw new Error('Native window unavailable');
    return true;
  `);
  const windows = (await rpc("DesktopWindowRpc.listWindows")).filter(item => item.appId === "org.appmage.Calculator" && item.windowInstanceId === instance);
  assert.ok(windows.length <= 1);
  if (windows[0]) {
    assert.ok(windows[0].nativeIncarnation, "Owned native incarnation required for cleanup");
    await rpc("DesktopWindowRpc.performAction", { id: windows[0].id, expectedIncarnation: windows[0].nativeIncarnation, action: "close" });
  }
  if (target) {
    const deadline = Date.now() + 10000;
    while ((await cli(["ui", "surfaces"])).some(item => item.controllerInstanceId === target.controllerInstanceId)) {
      if (Date.now() >= deadline) throw new Error('Owned Calculator controller did not disconnect after close');
      await new Promise(resolve => setTimeout(resolve, 100));
    }
  }
  await rm(directory, { recursive: true, force: true });
}
process.stdout.write(JSON.stringify({ ok: true, target,
  qualification: { cleanup: true, exactTarget: true,
    gates: ["semantic", "human-binding", "verification", "negative", "lifecycle", "cleanup"],
    jobs: ["edit-expression", "calculate-expression", "clear-display", "set-scientific-view", "set-history-view", "list-history", "select-history-entry", "clear-history", "set-angle-unit", "copy-display", "paste-sum"] },
  scope: "isolated semantic calculator operations, human button/keyboard parity, error recovery, history tape UI, and preserved user history" }) + "\n");
