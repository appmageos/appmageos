import test from "node:test";
import assert from "node:assert/strict";
import { OsCalculatorApp } from "../src/client/components/OsCalculatorApp.js";
import { UiController } from "../../system-ui-server/src/client/core/UiController.js";
import { CalculatorModel } from "../src/client/CalculatorModel.js";
import { CalculatorShortcutManager } from "../src/client/CalculatorShortcutManager.js";
import { ComponentBase } from "@appmage/app-sdk";

function calculator(model = null, controller = null) {
  const prior = { document: globalThis.document, window: globalThis.window, controller: globalThis.__appmageUiController };
  globalThis.document = { getElementById: () => null, createElement: () => ({}), head: { appendChild() {} } };
  globalThis.window = undefined;
  globalThis.__appmageUiController = undefined;
  let app;
  try { app = new OsCalculatorApp(); }
  finally { globalThis.document = prior.document; globalThis.window = prior.window; globalThis.__appmageUiController = prior.controller; }
  app.model = model || new CalculatorModel({
    currentInput: "0",
    currentFormula: "",
    history: [],
    isScientific: false,
    isHistoryOpen: false,
    shouldResetOnNextInput: false
  });
  app.uiController = controller;
  app.commands = app.initializeCapabilities();
  app.markCapabilitiesReady();
  app.updateDisplay = () => {};
  app.standardGrid = { innerHTML: "", appendChild() {} };
  app.sciGrid = { innerHTML: "", appendChild() {}, classList: { add: () => {}, remove: () => {} } };
  app.historyPanel = { classList: { add: () => {}, remove: () => {} } };
  app.updateMenuCheckmarks = () => {};
  app.updateHistoryList = () => {};
  app.saveHistory = () => {};
  app.t = key => key;
  return app;
}

// -----------------------------------------------------------------------------
// 1. Shared Feature Contract & Capability Inventory
// -----------------------------------------------------------------------------
test("Calculator component describes all 11 commands and 2 states with strict schemas", () => {
  const model = new CalculatorModel({ loadHistory: false });
  const registry = calculator(model).commands;
  const description = registry.describe();

  assert.equal(description.schemaVersion, 1);
  const commandIds = description.commands.map(c => c.id).sort();
  assert.deepEqual(commandIds, [
    "calculator.angle.set",
    "calculator.clear",
    "calculator.copy",
    "calculator.evaluate",
    "calculator.history.clear",
    "calculator.history.list",
    "calculator.history.select",
    "calculator.history.set-visible",
    "calculator.input",
    "calculator.paste",
    "calculator.scientific.set"
  ]);

  const stateIds = description.states.map(s => s.id).sort();
  assert.deepEqual(stateIds, ["calculator.history", "calculator.state"]);

  // Bounded typed schemas
  const inputCmd = description.commands.find(c => c.id === "calculator.input");
  assert.equal(inputCmd.inputSchema.type, "object");
  assert.deepEqual(inputCmd.inputSchema.required, ["action"]);
  assert.deepEqual(inputCmd.inputSchema.properties.action.enum, [
    "digit",
    "operator",
    "function",
    "decimal",
    "percent",
    "negate",
    "backspace"
  ]);
  assert.equal(inputCmd.verification, true);

  const evaluate = description.commands.find(c => c.id === "calculator.evaluate");
  assert.equal(evaluate.inputSchema.type, "string");
  assert.equal(evaluate.inputSchema.maxLength, 128);
  assert.equal(evaluate.verification, true);

  const sciSet = description.commands.find(c => c.id === "calculator.scientific.set");
  assert.equal(sciSet.inputSchema.type, "boolean");

  const histSelect = description.commands.find(c => c.id === "calculator.history.select");
  assert.equal(histSelect.inputSchema.type, "object");
  assert.deepEqual(histSelect.inputSchema.required, ["index", "formula", "result"]);
  assert.equal(histSelect.inputSchema.additionalProperties, false);
});

test("Calculator feature contract executes and reads state synchronously", async () => {
  const model = new CalculatorModel({ loadHistory: false });
  const registry = calculator(model).commands;

  // Evaluate via contract
  const evalOutcome = await registry.execute("calculator.evaluate", "12×5");
  assert.equal(evalOutcome.verification.passed, true);
  assert.deepEqual(evalOutcome.result, { formula: "12×5 =", value: "60" });

  // Read state via contract
  const stateOutcome = registry.read("calculator.state");
  assert.equal(stateOutcome.value.value, "60");
  assert.equal(stateOutcome.value.formula, "12×5 =");
  assert.equal(stateOutcome.value.historyCount, 1);

  // Read history via contract
  const historyOutcome = registry.read("calculator.history");
  assert.equal(historyOutcome.value.entries.length, 1);
  assert.equal(historyOutcome.value.entries[0].result, "60");

  // Mode toggles
  const modeOutcome = await registry.execute("calculator.scientific.set", true);
  assert.equal(modeOutcome.verification.passed, true);
  assert.equal(model.isScientific, true);

  const histOutcome = await registry.execute("calculator.history.set-visible", true);
  assert.equal(histOutcome.verification.passed, true);
  assert.equal(model.isHistoryOpen, true);

  // Clear display
  const clearOutcome = await registry.execute("calculator.clear");
  assert.equal(clearOutcome.verification.passed, true);
  assert.equal(model.currentInput, "0");
  assert.equal(model.currentFormula, "");
  assert.equal(model.history.length, 1); // History retained
});

// -----------------------------------------------------------------------------
// 2. Domain / Calculation Engine Correctness
// -----------------------------------------------------------------------------
test("Calculator evaluates arithmetic expressions adhering to standard precedence (PEMDAS)", () => {
  const model = new CalculatorModel({ loadHistory: false });

  assert.deepEqual(model.evaluate("2+3×4"), { formula: "2+3×4 =", value: "14" });
  assert.deepEqual(model.evaluate("(2+3)×4"), { formula: "(2+3)×4 =", value: "20" });
  assert.deepEqual(model.evaluate("100-25×2"), { formula: "100-25×2 =", value: "50" });
  assert.deepEqual(model.evaluate("72÷8÷3"), { formula: "72÷8÷3 =", value: "3" });
  assert.deepEqual(model.evaluate("2^3^2"), { formula: "2^3^2 =", value: "512" });
});

test("Calculator evaluates scientific expressions and mathematical constants", () => {
  const model = new CalculatorModel({ loadHistory: false });

  assert.deepEqual(model.evaluate("sin(0)"), { formula: "sin(0) =", value: "0" });
  assert.deepEqual(model.evaluate("cos(0)"), { formula: "cos(0) =", value: "1" });
  assert.deepEqual(model.evaluate("tan(0)"), { formula: "tan(0) =", value: "0" });
  assert.deepEqual(model.evaluate("log(100)"), { formula: "log(100) =", value: "2" });
  assert.deepEqual(model.evaluate("√(16)"), { formula: "√(16) =", value: "4" });
  assert.deepEqual(model.evaluate("√(49)+√(81)"), { formula: "√(49)+√(81) =", value: "16" });

  const piResult = model.evaluate("π");
  assert.equal(piResult.value.startsWith("3.14159"), true);

  const eResult = model.evaluate("e");
  assert.equal(eResult.value.startsWith("2.71828"), true);
});

test("Calculator handles floating point decimals, negation, and backspacing", () => {
  const model = new CalculatorModel({ loadHistory: false });

  model.appendDigit("5");
  model.appendDecimal();
  model.appendDigit("2");
  model.appendDecimal(); // Should ignore second decimal in same token
  assert.equal(model.currentInput, "5.2");

  model.negate();
  assert.equal(model.currentInput, "-5.2");
  model.negate();
  assert.equal(model.currentInput, "5.2");

  model.backspace();
  assert.equal(model.currentInput, "5.");
  model.backspace();
  assert.equal(model.currentInput, "5");
  model.backspace();
  assert.equal(model.currentInput, "0");
});

test("Calculator supports sequential calculation chaining", () => {
  const model = new CalculatorModel({ loadHistory: false });

  model.evaluate("10+5");
  assert.equal(model.currentInput, "15");
  assert.equal(model.shouldResetOnNextInput, true);

  // Appending operator chains from previous result
  model.appendOperator("×");
  assert.equal(model.currentInput, "15×");
  assert.equal(model.shouldResetOnNextInput, false);

  model.appendDigit("2");
  assert.equal(model.currentInput, "15×2");

  model.calculate();
  assert.equal(model.currentInput, "30");
  assert.equal(model.currentFormula, "15×2 =");
});

// -----------------------------------------------------------------------------
// 3. Domain Error Handling, Boundaries & Safety
// -----------------------------------------------------------------------------
test("Calculator handles invalid expressions, division by zero, and syntax errors safely", () => {
  const model = new CalculatorModel({ loadHistory: false });

  // Division by zero fails safely to Error in calculate()
  model.currentInput = "10÷0";
  model.calculate();
  assert.equal(model.currentInput, "Error");
  assert.equal(model.shouldResetOnNextInput, true);

  // Appending after Error does not concatenate 'Error+'
  model.appendOperator("+");
  assert.equal(model.currentInput, "0+");

  // Rejects invalid characters and injection attempts with structured code
  assert.throws(
    () => model.evaluate("globalThis.alert(1)"),
    error => error.code === "INVALID_EXPRESSION"
  );
  assert.throws(
    () => model.evaluate("1".repeat(129)),
    error => error.code === "INVALID_EXPRESSION"
  );
  assert.throws(
    () => model.evaluate(""),
    error => error.code === "INVALID_EXPRESSION"
  );

  // Unbalanced closing parentheses fail with structured EVALUATION_FAILED or INVALID_EXPRESSION
  assert.throws(
    () => model.evaluate(")"),
    error => error.code === "EVALUATION_FAILED" || error.code === "INVALID_EXPRESSION"
  );
  assert.throws(
    () => model.evaluate("2++3"),
    error => error.code === "EVALUATION_FAILED" || error.code === "INVALID_EXPRESSION"
  );
});

// -----------------------------------------------------------------------------
// 4. Persistence, History Tape & Concurrency
// -----------------------------------------------------------------------------
test("Calculator history caps at 30 items and rejects stale targets", () => {
  const model = new CalculatorModel({ loadHistory: false });

  // Fill 35 calculations
  for (let i = 1; i <= 35; i++) {
    model.evaluate(`${i}+0`);
  }
  assert.equal(model.history.length, 30);
  assert.equal(model.history[0].result, "35");
  assert.equal(model.history[29].result, "6");

  // Select exact history item
  const selected = model.selectHistory({ index: 0, formula: "35+0", result: "35" });
  assert.equal(selected.value, "35");
  assert.equal(model.currentInput, "35");

  // Rejects stale target with mismatch
  assert.throws(
    () => model.selectHistory({ index: 0, formula: "35+0", result: "999" }),
    error => error.code === "STALE_TARGET"
  );
  assert.throws(
    () => model.selectHistory({ index: 40, formula: "35+0", result: "35" }),
    error => error.code === "INVALID_HISTORY_TARGET"
  );

  // Clear history
  model.clearHistory();
  assert.equal(model.history.length, 0);
  assert.deepEqual(model.listHistory(), { entries: [] });
});

// -----------------------------------------------------------------------------
// 5. Semantic Controller Integration & Verification
// -----------------------------------------------------------------------------
test("Calculator registers verified commands on the shared semantic controller", async () => {
  const descriptors = new Map();
  const app = calculator(null, {
    registerCommand: descriptor => {
      assert.equal(descriptors.has(descriptor.id), false);
      descriptors.set(descriptor.id, descriptor);
      return () => descriptors.delete(descriptor.id);
    }
  });
  app.initializeCapabilities();
  app.initializeCapabilities();
  assert.equal(descriptors.size, app.commands.commands.size + 2, "Startup and repeated installation register each command once");

  const controller = Object.create(UiController.prototype);
  controller.commands = descriptors;
  controller.semanticState = () => ({
    currentView: app.isScientific ? "scientific" : "standard"
  });

  const calculated = await controller.executeSemantic({
    kind: "command",
    id: "calculator.evaluate",
    operation: "activate",
    value: "2+2"
  });
  assert.equal(calculated.verification.passed, true);
  const result = calculated.result?.result ?? calculated.result;
  assert.equal(result.value, "4");

  const mode = await controller.executeSemantic({
    kind: "command",
    id: "calculator.scientific.set",
    operation: "activate",
    value: true
  });
  assert.equal(mode.verification.passed, true);
  assert.equal(app.isScientific, true);

  const historyView = await controller.executeSemantic({
    kind: "command",
    id: "calculator.history.set-visible",
    operation: "activate",
    value: true
  });
  assert.equal(historyView.verification.passed, true);
  assert.equal(app.isHistoryOpen, true);

  const cleared = await controller.executeSemantic({
    kind: "command",
    id: "calculator.clear",
    operation: "activate"
  });
  assert.equal(cleared.verification.passed, true);
  assert.equal(app.currentInput, "0");

  await controller.executeSemantic({
    kind: "command",
    id: "calculator.evaluate",
    operation: "activate",
    value: "6×7"
  });
  const history = await controller.executeSemantic({
    kind: "command",
    id: "calculator.history.list",
    operation: "activate"
  });
  assert.equal(history.verification.passed, true);
  const historyEntries = history.result?.result?.entries ?? history.result?.entries;
  assert.equal(historyEntries[0].result, "42");

  const selected = await controller.executeSemantic({
    kind: "command",
    id: "calculator.history.select",
    operation: "activate",
    value: historyEntries[0]
  });
  assert.equal(selected.verification.passed, true);
  assert.equal(app.currentInput, "42");

  await assert.rejects(
    app.selectHistoryEntry({ ...historyEntries[0], result: "99" }),
    error => error.code === "STALE_TARGET"
  );

  const emptied = await controller.executeSemantic({
    kind: "command",
    id: "calculator.history.clear",
    operation: "activate"
  });
  assert.equal(emptied.verification.passed, true);
  assert.equal(app.history.length, 0);

  app.applicationContract.destroy();
  assert.equal(descriptors.size, 0);
});

// -----------------------------------------------------------------------------
// 6. UI Command Binding Parity & Disablement
// -----------------------------------------------------------------------------
test("Human buttons and agent commands share the same model executor and verification", async () => {
  const model = new CalculatorModel({ loadHistory: false });
  const registry = calculator(model).commands;

  function createMockElement() {
    const events = new Map();
    const attributes = new Map();
    return {
      dataset: {},
      disabled: false,
      isConnected: true,
      events,
      addEventListener: (name, handler) => events.set(name, handler),
      removeEventListener: (name, handler) => {
        if (events.get(name) === handler) events.delete(name);
      },
      setAttribute: (name, value) => attributes.set(name, value),
      getAttribute: name => attributes.get(name),
      removeAttribute: name => attributes.delete(name)
    };
  }

  const controls = new Map();
  const component = Object.assign(Object.create(ComponentBase.prototype), {
    config: { applicationContract: registry },
    _commandBindings: new Map(),
    _log: { warn() {} },
    registerAgentControl: (_element, descriptor) => {
      controls.set(descriptor.id, descriptor);
      return () => controls.delete(descriptor.id);
    },
    controls
  });

  const equalsButton = createMockElement();
  model.currentInput = "8×8";

  // Bind equals button to calculator.evaluate with input mapper
  component.bindCommand(equalsButton, {
    commandId: "calculator.evaluate",
    input: () => model.currentInput,
    control: { id: "calc.equals", operation: "activate" }
  });

  // Human click triggers model evaluation
  equalsButton.events.get("click")({ preventDefault() {} });
  await new Promise(resolve => setImmediate(resolve));

  assert.equal(model.currentInput, "64");
  assert.equal(model.currentFormula, "8×8 =");

  // Agent control executes through the exact same feature command
  const control = controls.get("calc.equals");
  model.currentInput = "9×9";
  const outcome = await control.run("9×9");
  assert.equal(outcome.result.value, "81");
  assert.equal((await control.verifier("9×9", outcome)).passed, true);
  assert.equal(model.currentInput, "81");

  // Test dynamic disablement parity: Clear history button
  const clearHistoryButton = createMockElement();
  component.bindCommand(clearHistoryButton, {
    commandId: "calculator.history.clear",
    control: { id: "calc.history.clear", operation: "activate" }
  });

  // History currently has 2 items -> button is enabled
  assert.equal(clearHistoryButton.disabled, false);

  // Clear history -> button automatically disables via subscription
  model.clearHistory();
  registry.notify("calculator.history");
  assert.equal(clearHistoryButton.disabled, true);
});

// -----------------------------------------------------------------------------
// 7. Shortcut Manager & Lifecycle Cleanup
// -----------------------------------------------------------------------------
test("CalculatorShortcutManager routes keyboard events and removes listeners on detach", async () => {
  const model = new CalculatorModel({ loadHistory: false });
  const registry = calculator(model).commands;

  const listeners = new Map();
  const mockWindow = {
    addEventListener: (name, handler) => listeners.set(name, handler),
    removeEventListener: (name, handler) => {
      if (listeners.get(name) === handler) listeners.delete(name);
    }
  };

  const manager = new CalculatorShortcutManager(model, registry);
  manager.attach(mockWindow);
  assert.equal(listeners.has("keydown"), true);

  const keydown = listeners.get("keydown");

  // Number input
  let defaultPrevented = false;
  keydown({
    key: "5",
    target: { tagName: "DIV" },
    preventDefault: () => {
      defaultPrevented = true;
    }
  });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(defaultPrevented, true);
  assert.equal(model.currentInput, "5");

  // Operator input
  keydown({
    key: "+",
    target: { tagName: "DIV" },
    preventDefault: () => {}
  });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(model.currentInput, "5+");

  keydown({
    key: "3",
    target: { tagName: "DIV" },
    preventDefault: () => {}
  });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(model.currentInput, "5+3");

  // Detach cleans up completely without leaks
  manager.detach();
  assert.equal(listeners.has("keydown"), false);
});

test("Calculator calculator.input command executes keypad editing operations with verification", async () => {
  const model = new CalculatorModel({ loadHistory: false });
  const registry = calculator(model).commands;

  // 1. Enter digit '7'
  const d7 = await registry.execute("calculator.input", { action: "digit", value: "7" });
  assert.equal(d7.verification.passed, true);
  assert.equal(model.currentInput, "7");

  // 2. Append decimal
  const dec = await registry.execute("calculator.input", { action: "decimal" });
  assert.equal(dec.verification.passed, true);
  assert.equal(model.currentInput, "7.");

  // 3. Append digit '5'
  const d5 = await registry.execute("calculator.input", { action: "digit", value: "5" });
  assert.equal(d5.verification.passed, true);
  assert.equal(model.currentInput, "7.5");

  // 4. Negate
  const neg = await registry.execute("calculator.input", { action: "negate" });
  assert.equal(neg.verification.passed, true);
  assert.equal(model.currentInput, "-7.5");

  // 5. Append operator '+'
  const op = await registry.execute("calculator.input", { action: "operator", value: "+" });
  assert.equal(op.verification.passed, true);
  assert.equal(model.currentInput, "-7.5+");

  // 6. Backspace removes '+'
  const bs = await registry.execute("calculator.input", { action: "backspace" });
  assert.equal(bs.verification.passed, true);
  assert.equal(model.currentInput, "-7.5");

  // 7. Append function
  await registry.execute("calculator.clear");
  const fn = await registry.execute("calculator.input", { action: "function", value: "sin(" });
  assert.equal(fn.verification.passed, true);
  assert.equal(model.currentInput, "sin(");

  // 8. Rejects invalid action
  await assert.rejects(
    registry.execute("calculator.input", { action: "invalid" }),
    error => error.code === "INVALID_COMMAND_INPUT"
  );
});

test("CalculatorShortcutManager respects modifier keys, focus scope, and ignores function keys", () => {
  const model = new CalculatorModel({ loadHistory: false });
  const registry = calculator(model).commands;

  const listeners = new Map();
  const mockWindow = {
    addEventListener: (name, handler) => listeners.set(name, handler),
    removeEventListener: (name, handler) => {
      if (listeners.get(name) === handler) listeners.delete(name);
    }
  };

  const manager = new CalculatorShortcutManager(model, registry);
  manager.attach(mockWindow);
  const keydown = listeners.get("keydown");

  // Function keys F1, F2, F5, F12: must NOT prevent default and must NOT modify input
  for (const fnKey of ["F1", "F2", "F5", "F12"]) {
    let prevented = false;
    keydown({
      key: fnKey,
      target: { tagName: "DIV" },
      preventDefault: () => {
        prevented = true;
      }
    });
    assert.equal(prevented, false, `Function key ${fnKey} must not call preventDefault`);
    assert.equal(model.currentInput, "0", `Function key ${fnKey} must not modify display`);
  }

  // Modifiers: Ctrl+C, Ctrl+1, Alt+F4, Meta+R: must NOT prevent default or modify input
  const modifiers = [
    { ctrlKey: true, key: "c" },
    { ctrlKey: true, key: "1" },
    { altKey: true, key: "F4" },
    { metaKey: true, key: "r" }
  ];
  for (const mod of modifiers) {
    let prevented = false;
    keydown({
      ...mod,
      target: { tagName: "DIV" },
      preventDefault: () => {
        prevented = true;
      }
    });
    assert.equal(prevented, false, `Modifier key ${mod.key} must not call preventDefault`);
    assert.equal(model.currentInput, "0", `Modifier key ${mod.key} must not modify display`);
  }

  // Focus scope: inside input or textarea elements
  for (const tag of ["input", "textarea"]) {
    let prevented = false;
    keydown({
      key: "5",
      target: { tagName: tag.toUpperCase() },
      preventDefault: () => {
        prevented = true;
      }
    });
    assert.equal(prevented, false, `Keydown inside ${tag} must not call preventDefault`);
    assert.equal(model.currentInput, "0", `Keydown inside ${tag} must not modify display`);
  }
});

test("CalculatorModel validates, sanitizes, and bounds persisted history entries", () => {
  const model = new CalculatorModel({ loadHistory: false });

  // sanitizeHistoryEntry validation
  assert.equal(model.sanitizeHistoryEntry(null), null);
  assert.equal(model.sanitizeHistoryEntry("invalid"), null);
  assert.equal(model.sanitizeHistoryEntry([]), null);
  assert.equal(model.sanitizeHistoryEntry({}), null);

  // Oversized strings clamped to 128 chars
  const longEntry = model.sanitizeHistoryEntry({
    formula: "1+".repeat(100),
    result: "9".repeat(200)
  });
  assert.equal(longEntry.formula.length, 128);
  assert.equal(longEntry.result.length, 128);

  // loadHistory with corrupted localStorage
  const fakeStorage = new Map();
  const originalLocalStorage = globalThis.localStorage;
  globalThis.localStorage = {
    getItem: key => fakeStorage.get(key) ?? null,
    setItem: (key, val) => fakeStorage.set(key, String(val))
  };

  try {
    // Case 1: Corrupted items in array
    fakeStorage.set(
      "appmage.calculator.history",
      JSON.stringify([
        null,
        "bad string",
        { formula: "valid", result: "42" },
        { missing: "both" },
        { formula: "x".repeat(200), result: "y".repeat(200) }
      ])
    );

    model.loadHistory();
    assert.equal(model.history.length, 2);
    assert.equal(model.history[0].formula, "valid");
    assert.equal(model.history[0].result, "42");
    assert.equal(model.history[1].formula.length, 128);

    // Case 2: Oversized raw payload (> 32KiB) safely ignored
    fakeStorage.set("appmage.calculator.history", "a".repeat(40000));
    model.loadHistory();
    assert.equal(model.history.length, 0);

    // Case 3: Invalid JSON safely resets to empty
    fakeStorage.set("appmage.calculator.history", "{ corrupted json");
    model.loadHistory();
    assert.equal(model.history.length, 0);
  } finally {
    globalThis.localStorage = originalLocalStorage;
  }
});

test("Calculator keypad buttons are bound to commands through bindCommand", () => {
  const app = calculator();
  const boundButtons = [];
  app.button = (className, label, buttonConfig) => {
    boundButtons.push({ className, label, buttonConfig });
    return { className, label, buttonConfig };
  };
  app.renderStandardKeys();
  app.renderScientificKeys();

  // Every single key has buttonConfig with commandId
  for (const b of boundButtons) {
    assert.equal(
      Boolean(b.buttonConfig?.commandId),
      true,
      `Key ${b.label} must have commandId`
    );
  }

  // Check specific keys
  const digit7 = boundButtons.find(b => b.label === "7");
  assert.equal(digit7.buttonConfig.commandId, "calculator.input");
  assert.deepEqual(digit7.buttonConfig.input, { action: "digit", value: "7" });

  const opMult = boundButtons.find(b => b.label === "×");
  assert.equal(opMult.buttonConfig.commandId, "calculator.input");
  assert.deepEqual(opMult.buttonConfig.input, { action: "operator", value: "×" });

  const sinFunc = boundButtons.find(b => b.label === "sin");
  assert.equal(sinFunc.buttonConfig.commandId, "calculator.input");
  assert.deepEqual(sinFunc.buttonConfig.input, { action: "function", value: "sin(" });
});

// -----------------------------------------------------------------------------
// 8. Input Validation & Human Error Display Parity
// -----------------------------------------------------------------------------
test("Calculator.input validates action-specific values and rejects invalid inputs before mutation", async () => {
  const model = new CalculatorModel({ loadHistory: false });
  const registry = calculator(model).commands;
  model.currentInput = "42";

  // Invalid payload object
  await assert.rejects(
    registry.execute("calculator.input", null),
    error => error.code === "INVALID_COMMAND_INPUT" || error.code === "INVALID_PAYLOAD"
  );
  assert.equal(model.currentInput, "42");

  // Missing value tests (action without value property)
  await assert.rejects(
    registry.execute("calculator.input", { action: "digit" }),
    error => error.code === "INVALID_COMMAND_INPUT"
  );
  await assert.rejects(
    registry.execute("calculator.input", { action: "operator" }),
    error => error.code === "INVALID_COMMAND_INPUT"
  );
  await assert.rejects(
    registry.execute("calculator.input", { action: "function" }),
    error => error.code === "INVALID_COMMAND_INPUT"
  );
  assert.equal(model.currentInput, "42");

  // Direct model calls with undefined value
  assert.throws(
    () => model.input({ action: "digit", value: undefined }),
    error => error.code === "INVALID_COMMAND_INPUT"
  );
  assert.throws(
    () => model.input({ action: "operator", value: undefined }),
    error => error.code === "INVALID_COMMAND_INPUT"
  );
  assert.throws(
    () => model.input({ action: "function", value: undefined }),
    error => error.code === "INVALID_COMMAND_INPUT"
  );
  assert.equal(model.currentInput, "42");

  // Digit validation: invalid characters, multi-character digits, symbols
  for (const badValue of ["", "abc", "F1", "12", "x", "!"]) {
    await assert.rejects(
      registry.execute("calculator.input", { action: "digit", value: badValue }),
      error => error.code === "INVALID_COMMAND_INPUT"
    );
    assert.equal(model.currentInput, "42", `Digit with '${badValue}' must not corrupt display`);
  }

  // Operator validation: invalid operators
  for (const badValue of ["", "%", "&&", "++", "foo"]) {
    await assert.rejects(
      registry.execute("calculator.input", { action: "operator", value: badValue }),
      error => error.code === "INVALID_COMMAND_INPUT"
    );
    assert.equal(model.currentInput, "42", `Operator with '${badValue}' must not corrupt display`);
  }

  // Function validation: unauthorized functions
  for (const badValue of ["", "alert(", "eval(", "Math.sin(", "bar"]) {
    await assert.rejects(
      registry.execute("calculator.input", { action: "function", value: badValue }),
      error => error.code === "INVALID_COMMAND_INPUT"
    );
    assert.equal(model.currentInput, "42", `Function with '${badValue}' must not corrupt display`);
  }

  // Unknown action
  await assert.rejects(
    registry.execute("calculator.input", { action: "unknown" }),
    error => error.code === "INVALID_COMMAND_INPUT"
  );
  assert.equal(model.currentInput, "42");
});

test("Human equals button, Enter shortcut, and semantic evaluate display Error and return structured failure", async () => {
  const model = new CalculatorModel({ loadHistory: false });
  const registry = calculator(model).commands;

  function createMockElement() {
    const events = new Map();
    return {
      dataset: {},
      disabled: false,
      isConnected: true,
      events,
      addEventListener: (name, handler) => events.set(name, handler),
      removeEventListener: (name, handler) => {
        if (events.get(name) === handler) events.delete(name);
      },
      setAttribute: () => {},
      getAttribute: () => null
    };
  }

  const app = Object.assign(Object.create(OsCalculatorApp.prototype), {
    config: { applicationContract: registry },
    applicationContract: registry,
    model,
    commands: registry,
    _commandBindings: new Map(),
    _log: { warn() {} }
  });

  // 1. Semantic evaluate on divide-by-zero sets Error display and rejects with EVALUATION_FAILED
  model.currentInput = "10÷0";
  await assert.rejects(
    registry.execute("calculator.evaluate", model.currentInput),
    error => error.code === "EVALUATION_FAILED"
  );
  assert.equal(model.currentInput, "Error");
  assert.equal(model.shouldResetOnNextInput, true);

  // Recovery: appending digit resets Error
  await registry.execute("calculator.input", { action: "digit", value: "9" });
  assert.equal(model.currentInput, "9");

  // 2. Human equals button click executes shared evaluate path and visibly sets Error
  const equalsBtn = createMockElement();
  app.bindCommand(equalsBtn, {
    commandId: "calculator.evaluate",
    input: () => model.currentInput
  });

  model.currentInput = "5÷0";
  equalsBtn.events.get("click")({ preventDefault() {} });
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));

  assert.equal(model.currentInput, "Error");

  // Recovery: appending operator resets to '0+'
  await registry.execute("calculator.input", { action: "operator", value: "+" });
  assert.equal(model.currentInput, "0+");

  // 3. Keyboard Enter shortcut executes shared evaluate path and visibly sets Error
  const listeners = new Map();
  const mockWindow = {
    addEventListener: (name, handler) => listeners.set(name, handler),
    removeEventListener: (name, handler) => {
      if (listeners.get(name) === handler) listeners.delete(name);
    }
  };
  const shortcutManager = new CalculatorShortcutManager(model, registry);
  shortcutManager.attach(mockWindow);

  model.currentInput = "2++3"; // Syntax error
  listeners.get("keydown")({
    key: "Enter",
    target: { tagName: "DIV" },
    preventDefault: () => {}
  });
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));

  assert.equal(model.currentInput, "Error");

  shortcutManager.detach();
});

// Scientific Mode and History Tape are title bar toggles; each sends the exact boolean it
// turns to through the same commands the View menu uses, and the bar fits at 1200 and 400 px.
test("Calculator's title bar: the two toggles send their next state to their commands", async () => {
  const { clickEveryTitlebarItem } = await import("../../system-ui-server/tests/helpers/titlebar-clicks.js");
  const app = calculator();
  let clicks = await clickEveryTitlebarItem(app);
  assert.deepEqual(clicks.map(c => [c.item, c.ran]), [
    ["calculator.scientific.set", ["calculator.scientific.set", true]],
    ["calculator.history.set-visible", ["calculator.history.set-visible", true]]
  ]);
  await app.applicationContract.execute("calculator.scientific.set", true);
  const [scientific, history] = app.titlebarSpec().trailing;
  assert.deepEqual([scientific.pressed(), history.pressed()], [true, false]);
  clicks = await clickEveryTitlebarItem(app);
  assert.deepEqual(clicks[0].ran, ["calculator.scientific.set", false], "pressed again, it turns the mode off");
});

test("Calculator's title bar fits at 1200 and 400 px, in both directions", { timeout: 60_000 }, async (t) => {
  const { findChrome, measureTitlebar, layoutProblems } = await import("../../system-ui-server/tests/helpers/titlebar-layout.js");
  const chrome = await findChrome();
  if (!chrome) { t.skip("no headless Chrome"); return; }
  const app = calculator();
  const stills = process.env.TITLEBAR_STILLS || null;
  const ltr = await measureTitlebar(chrome, app.titlebarSpec(), { appName: "Calculator", stills, name: "calculator" });
  const rtl = await measureTitlebar(chrome, app.titlebarSpec(), { appName: "Calculator", widths: [400], dir: "rtl", stills, name: "calculator" });
  for (const [width, result] of [...Object.entries(ltr), ["400-rtl", rtl[400]]]) assert.deepEqual(layoutProblems(result, parseInt(width, 10)), [], `${width}: ${JSON.stringify(result)}`);
  assert.deepEqual(ltr[1200].steps, []);
});
