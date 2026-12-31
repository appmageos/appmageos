// Calculator, every job as a person does it: with the keys on the screen, the keyboard, the tape and the clipboard.
// Each job is also done the Assistant's way, has a failure case and is looked at again after closing and opening.
// The angle unit, the scientific keys and the tape's visibility are put back as they were.
// Run: just test-apps-live --instance <n> --app org.appmage.Calculator
import assert from "node:assert/strict";
import { LiveApp } from "./live-app.mjs";

const app = new LiveApp({ uid: process.argv[2], appId: "org.appmage.Calculator", name: "Calculator" });
const read = async (id) => { const now = await app.assistant("app.state.read", { id }); return now.value ?? now; };
const state = () => read("calculator.state");
const tape = async () => (await read("calculator.history")).entries;
const shows = (value, what) => app.until(async () => (await state()).value === value, what || `The display does not say ${value}`, 8000);
const keys = (...labels) => app.person(labels.map((words) => ({ action: "click", selector: ".osa-calc-btn", words })));
const press = (...names) => app.person(names.map((name) => ({ action: "key", selector: "body", ...(typeof name === "string" ? { key: name } : name) })));
const ctrl = (key) => ({ key, ctrl: true });
const refused = (command, input) => assert.rejects(app.assistant(command, input), `${command} took ${JSON.stringify(input)}`);
const entry = (text) => ({ action: "click", selector: ".osa-calc-history-item", words: { inside: ".osa-calc-history-item", text } });
const visible = async (selector) => (await app.person([{ action: "eval", code: `return [...document.querySelectorAll(${JSON.stringify(selector)})].some((e) => e.getBoundingClientRect().width > 20);` }]))[0];
const tool = (label) => ({ action: "click", selector: `button[title^="${label}"], button[aria-label^="${label}"]` });

let before = null, others = []; // sums that were on the tape before this run
try {
  await app.test("Work out 12 + 30 with the keys on the screen", { job: "calculate-expression", way: "person" }, async () => {
    await app.openFromLauncher();
    [before, others] = [await state(), await tape()];
    app.whileOpen(async () => {
      await app.assistant("calculator.angle.set", before.angleUnit);
      await app.assistant("calculator.scientific.set", before.isScientific);
      await app.assistant("calculator.history.set-visible", before.isHistoryOpen);
      await app.assistant("calculator.clear");
    });
    // As it starts for a new person: in a narrow window the open tape lies over the keys.
    await app.assistant("calculator.history.set-visible", false);
    await app.assistant("calculator.scientific.set", false);
    await keys("AC", "1", "2", "+", "3", "0", "=");
    await shows("42");
    assert.match((await state()).formula, /12\s*\+\s*30\s*=/u);
  });
  await app.test("Type a sum on the keyboard and correct a wrong digit", { job: "edit-expression", way: "person" }, async () => {
    await press("Escape", "7", "8", "Backspace", "*", "6", "Enter");
    await shows("42");
    await press("Escape", "9");
    await keys("±");
    await shows("-9");
  });
  await app.test("AC empties the display and keeps the tape", { job: "clear-display", way: "person" }, async () => {
    const kept = (await tape()).length;
    await keys("5", "AC");
    await shows("0");
    assert.equal((await tape()).length, kept);
  });
  await app.test("Show the scientific keys and use one", { job: "set-scientific-view", way: "person" }, async () => {
    if ((await state()).isScientific) await app.person([tool("Scientific Mode")]);
    await app.until(async () => !(await visible(".osa-calc-btn.sci")), "The scientific keys stay");
    await app.person([tool("Scientific Mode")]);
    await app.until(() => visible(".osa-calc-btn.sci"), "The scientific keys do not appear");
    await keys("AC", "√", "8", "1", ")", "=");
    await shows("9");
  });
  await app.test("Change from radians to degrees", { job: "set-angle-unit", way: "person" }, async () => {
    if ((await state()).angleUnit === "deg") { await app.person([{ action: "click", selector: ".osa-calc-btn.angle" }]); await app.until(async () => (await state()).angleUnit === "rad", "Still degrees"); }
    await app.person([{ action: "click", selector: ".osa-calc-btn.angle" }]);
    await app.until(async () => (await state()).angleUnit === "deg", "Still radians");
    await keys("AC", "sin", "9", "0", ")", "=");
    await shows("1");
  });
  await app.test("Show the tape with the sums", { job: ["set-history-view", "list-history"], way: "person" }, async () => {
    if ((await state()).isHistoryOpen) await app.person([tool("History Tape")]);
    await app.until(async () => !(await visible(".osa-calc-history-item")), "The tape stays");
    await app.person([tool("History Tape")]);
    await app.until(() => visible(".osa-calc-history-item"), "The tape does not appear");
    const [shown] = await app.person([{ action: "eval", code: `return document.querySelector(".osa-calc-history-item").textContent;` }]);
    assert.match(shown, /sin\(\s*90\s*\).*1$/u, "The newest sum is on top");
  });
  await app.test("Take an earlier sum from the tape", { job: "select-history-entry", way: "person" }, async () => {
    await app.person([entry("30")]);
    await shows("42");
  });
  await app.test("Copy the answer and paste it into the next sum", { job: ["copy-display", "paste-sum"], way: "person" }, async () => {
    await press(ctrl("c"));
    await app.person([{ action: "sleep", ms: 500 }]);
    await press("Escape", "8", "+", ctrl("v"));
    await app.until(async () => /42/u.test((await state()).value), "The copied number did not arrive");
    await press("Enter");
    await shows("50");
  });

  await app.test("The Assistant works out a sum and edits it", { job: ["calculate-expression", "edit-expression"], way: "assistant" }, async () => {
    await app.assistant("calculator.evaluate", "200+10%");
    await shows("220");
    await app.assistant("calculator.clear");
    for (const input of [{ action: "digit", value: "4" }, { action: "operator", value: "×" }, { action: "digit", value: "5" }]) await app.assistant("calculator.input", input);
    assert.match((await state()).value, /4\s*×\s*5/u);
  });
  await app.test("The Assistant empties the display, copies and pastes", { job: ["clear-display", "copy-display", "paste-sum"], way: "assistant" }, async () => {
    await app.assistant("calculator.clear");
    await shows("0");
    await app.assistant("calculator.paste", { text: "12.5" });
    await shows("12.5");
    assert.equal((await app.assistant("calculator.copy")).value, "12.5");
  });
  await app.test("The Assistant sets how the Calculator looks", { job: ["set-scientific-view", "set-history-view", "set-angle-unit"], way: "assistant" }, async () => {
    for (const on of [false, true]) {
      await app.assistant("calculator.scientific.set", on);
      await app.assistant("calculator.history.set-visible", on);
      await app.assistant("calculator.angle.set", on ? "deg" : "rad");
      const now = await state();
      assert.deepEqual([now.isScientific, now.isHistoryOpen, now.angleUnit], [on, on, on ? "deg" : "rad"]);
    }
  });
  await app.test("The Assistant reads the tape and takes a sum from it", { job: ["list-history", "select-history-entry"], way: "assistant" }, async () => {
    const { entries } = await app.assistant("calculator.history.list");
    const index = entries.findIndex((item) => item.formula.includes("200"));
    await app.assistant("calculator.history.select", { index, formula: entries[index].formula, result: entries[index].result });
    await shows("220");
  });

  await app.test("An impossible sum says so and leaves no number behind", { job: ["calculate-expression", "copy-display"], way: "failure" }, async () => {
    const kept = (await tape()).length;
    await press("Escape", "5", "/", "0", "Enter");
    await app.until(async () => (await state()).hasError, "Dividing by zero gave an answer");
    assert.equal((await tape()).length, kept, "it is not on the tape");
    await refused("calculator.copy");
    await press("Escape", "2", "+", "2", "Enter");
    await shows("4");
  });
  await app.test("Two operators after each other don't make a wrong sum", { job: "edit-expression", way: "failure" }, async () => {
    await press("Escape", "6", "+", "*", "7", "Enter");
    await shows("42");
    await refused("calculator.input", { action: "digit", value: "abc" });
    await shows("42");
  });
  await app.test("Words can't be pasted", { job: "paste-sum", way: "failure" }, async () => {
    await refused("calculator.paste", { text: "hello there" });
    await shows("42");
  });
  await app.test("A wrong unit, view or tape entry changes nothing", { job: ["set-angle-unit", "set-scientific-view", "set-history-view", "select-history-entry", "list-history", "clear-display"], way: "failure" }, async () => {
    const [was, entries] = [await state(), await tape()];
    await refused("calculator.angle.set", "turns");
    await refused("calculator.scientific.set", "maybe");
    await refused("calculator.history.set-visible", "maybe");
    await refused("calculator.history.list", { more: 1 });
    await refused("calculator.clear", { all: 1 });
    await refused("calculator.history.select", { index: 0, formula: "1 + 1 =", result: "3" });
    assert.deepEqual([await state(), await tape()], [was, entries]);
  });

  await app.test("Closed and opened again, the tape and the unit are still there", { job: ["list-history", "set-angle-unit", "calculate-expression", "select-history-entry"], way: "reopen" }, async () => {
    const entries = await tape();
    assert.equal((await state()).angleUnit, "deg");
    await app.close();
    await app.openFromLauncher();
    assert.deepEqual(await tape(), entries);
    assert.equal((await state()).angleUnit, "deg");
    if (!(await state()).isHistoryOpen) await app.person([tool("History Tape")]);
    await app.person([entry("30")]);
    await shows("42");
  });
  await app.test("Everything else works in the window that was opened again", { job: ["edit-expression", "clear-display", "set-scientific-view", "set-history-view", "copy-display", "paste-sum"], way: "reopen" }, async () => {
    await press("Escape", "1", "5", ctrl("c"));
    await app.person([{ action: "sleep", ms: 500 }]);
    await keys("AC");
    await shows("0");
    await press(ctrl("v"));
    await shows("15");
    for (const [label, name] of [["Scientific Mode", "isScientific"], ["History Tape", "isHistoryOpen"]]) {
      const was = (await state())[name];
      await app.person([tool(label)]);
      await app.until(async () => (await state())[name] === !was, `${label} did nothing`);
    }
  });

  if (others.length) for (const way of ["person", "failure", "reopen"]) app.notRun("Empty the tape", { job: "clear-history", way }, "The tape has sums that are not from this run");
  else {
    await app.test("Empty the tape", { job: "clear-history", way: "person" }, async () => {
      if (!(await state()).isHistoryOpen) await app.person([tool("History Tape")]);
      await app.person([{ action: "click", selector: ".osa-calc-history-clear-btn" }]);
      await app.until(async () => (await tape()).length === 0, "The tape is not empty");
    });
    await app.test("An empty tape can't be emptied", { job: "clear-history", way: "failure" }, async () => {
      await refused("calculator.history.clear");
    });
    await app.test("The tape is emptied by its command", { job: "clear-history", way: "assistant" }, async () => {
      await keys("AC", "2", "+", "3", "=");
      await app.until(async () => (await tape()).length > 0, "The sum is not on the tape");
      await app.assistant("calculator.history.clear");
      assert.equal((await tape()).length, 0);
    });
    await app.test("The emptied tape stays empty after opening again", { job: "clear-history", way: "reopen" }, async () => {
      await app.close();
      await app.openFromLauncher();
      assert.equal((await tape()).length, 0);
    });
  }
} finally { await app.finish(); }
