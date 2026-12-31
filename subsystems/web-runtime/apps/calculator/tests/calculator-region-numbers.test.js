// docs/usage.md: the display writes numbers as Language & Region says; the model keeps the plain form.
import test from "node:test";
import assert from "node:assert/strict";
import { decimalSign, plainSum, shownSum } from "../src/client/CalculatorNumbers.js";
import { CalculatorShortcutManager } from "../src/client/CalculatorShortcutManager.js";
import { CalculatorModel } from "../src/client/CalculatorModel.js";

test("digits are grouped and the decimal sign is the region's", () => {
  assert.equal(shownSum("1234567.5+20", "en-US"), "1,234,567.5+20");
  assert.equal(shownSum("1234567.5+20", "de-DE"), "1.234.567,5+20");
  assert.equal(shownSum("1234567", "hi-IN"), "12,34,567");
  assert.equal(shownSum("0.", "de-DE"), "0,", "while it is being typed");
  assert.equal(shownSum("-1.5E-7", "de-DE"), "-1,5E-7");
  assert.equal(shownSum("Error", "de-DE"), "Error");
  assert.equal(shownSum("12345678901234567890", "en-US"), "12,345,678,901,234,567,890");
  assert.equal(shownSum("1234.5", "not a language"), "1,234.5");
});

test("a pasted number is read as the region writes it", () => {
  assert.equal(plainSum("1.234,5 + 2,25", "de-DE"), "1234.5 + 2.25");
  assert.equal(plainSum("1234.5", "de-DE"), "1234.5", "what this app copies");
  assert.equal(plainSum("1,000", "en-US"), "1,000");
});

test("the comma key types the decimal sign only where it is one", () => {
  const before = globalThis.translationManager;
  const typed = language => {
    globalThis.translationManager = { currentLanguage: language };
    const model = new CalculatorModel({ loadHistory: false });
    const keys = new CalculatorShortcutManager(model, null);
    for (const key of "1,5") keys._onKeyDown({ key, target: {}, composedPath: () => [], preventDefault() {} });
    return model.currentInput;
  };
  try {
    assert.equal(typed("es"), "1.5");
    assert.equal(typed("en"), "15", "1,000 must not become 1.000");
    assert.equal(decimalSign("es"), ",");
  } finally { globalThis.translationManager = before; }
});
