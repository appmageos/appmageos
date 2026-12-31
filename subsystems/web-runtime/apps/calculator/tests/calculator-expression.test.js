// The Calculator reads its display with its own grammar. It used to replace text and hand the rest to JavaScript, so some sums
// gave a wrong number without a word (1÷300000000 was 0) and others an Error (2π).
import test from "node:test";
import assert from "node:assert/strict";
import { CalculatorModel } from "../src/client/CalculatorModel.js";

const model = (angleUnit = "deg") => new CalculatorModel({ loadHistory: false, angleUnit });
const answer = (expression, angleUnit) => model(angleUnit).evaluate(expression).value;
const press = (calculator, keys) => {
  for (const key of keys) {
    if (key === "=") calculator.calculate();
    else if (key === "±") calculator.negate();
    else if (key === ".") calculator.appendDecimal();
    else if (key === "%") calculator.appendPercent();
    else if ("+-×÷^".includes(key)) calculator.appendOperator(key);
    else calculator.appendDigit(key);
  }
  return calculator.currentInput;
};

test("sums that gave a wrong number or an Error", () => {
  const cases = {
    "1÷300000000": "3.33333333333E-9", "2π": "6.28318530718", "2e": "5.43656365692", "2(3+4)": "14", "(1+2)(3+4)": "21", "2√(9)": "6",
    "-2^2": "-4", "(-2)^2": "4", "2^-1": "0.5", "-2^-2": "-0.25", "5+010": "15", "1E-7×3": "3E-7", "1E21+1E21": "2E21", "5×-3": "-15", "5--3": "8",
    "2π^2": "19.7392088022", "(2)3": "6"
  };
  for (const [expression, value] of Object.entries(cases)) assert.equal(answer(expression), value, expression);
});

test("rounding shows neither as digits nor as a tiny rest, and hides nothing real", () => {
  const cases = {
    "0.1+0.2": "0.3", "0.1+0.2-0.3": "0", "1.1×1.1": "1.21", "√(2)^2-2": "0", "1÷3": "0.333333333333",
    "9007199254740991-9007199254740990": "1", "123456789×1000": "123456789000", "1000000.1-1000000": "0.1", "1÷8": "0.125", "2^60": "1.15292150461E18"
  };
  for (const [expression, value] of Object.entries(cases)) assert.equal(answer(expression), value, expression);
  assert.equal(answer("sin(π)", "rad"), "0");
  assert.equal(answer("sin(1E-9)", "rad"), "1E-9");
});

test("order of operations stays as it was", () => {
  const cases = { "2+3×4": "14", "100-25×2": "50", "72÷8÷3": "3", "2^3^2": "512", "10-4-3": "3", "2*3/4": "1.5", "2**3": "8", "(2+3": "5", "log(100)": "2", "ln(e)": "1", "√(16": "4" };
  for (const [expression, value] of Object.entries(cases)) assert.equal(answer(expression), value, expression);
});

test("what is not a sum, or has no answer, is an Error with a code", () => {
  for (const expression of ["2++3", ")", "5+", "()", "2)", "1.2.3", "5÷0", "1÷(1÷0)", "tan(90)", "%", "5+%", "10%3", "√(-1)", "log(0)", "π2", "2e3", "sin", "sin5", "1E", "E5", "e(", " "]) {
    const calculator = model();
    assert.throws(() => calculator.evaluate(expression), error => ["INVALID_EXPRESSION", "EVALUATION_FAILED"].includes(error.code), expression);
    assert.equal(calculator.currentInput, "Error");
  }
});

test("± changes the sign of the last number, and changes it back", () => {
  const cases = { "5+3": "5-3", "5-3": "5+3", "5×3": "5×-3", "2^3": "2^-3", "5": "-5", "2(3+4)": "-2(3+4)", "1+2π": "1-2π", "(3": "(-3", "4-(1+2)": "4+(1+2)", "6×sin(1)": "6×-sin(1)", "1E-7": "-1E-7" };
  for (const [before, after] of Object.entries(cases)) {
    const calculator = new CalculatorModel({ loadHistory: false, currentInput: before });
    calculator.negate();
    assert.equal(calculator.currentInput, after, before);
    calculator.negate();
    assert.equal(calculator.currentInput, before, `${before} and back`);
  }
  for (const unfinished of ["5+", "2×(", "0"]) {
    const calculator = new CalculatorModel({ loadHistory: false, currentInput: unfinished });
    calculator.negate();
    assert.equal(calculator.currentInput, unfinished);
  }
  assert.equal(press(model(), "5+3±="), "2");
});

test("every result can be carried on with", () => {
  assert.equal(press(model(), "1÷10000000=×3="), "3E-7");
  assert.equal(press(model(), "3-5=^2="), "4");
  assert.equal(press(model(), "2π×3="), "18.8495559215");
  assert.equal(press(model(), "π2="), "6.28318530718");
  const old = new CalculatorModel({ history: [{ formula: "1÷10000000", result: "1e-7" }, { formula: "x", result: "1.5e+21" }] });
  assert.deepEqual(old.listHistory().entries.map(entry => entry.result), ["1E-7", "1.5E21"]);
  old.selectHistory(0);
  assert.equal(press(old, "×2="), "2E-7");
});

test("sin, cos and tan take degrees unless radians are chosen, and the choice is kept", () => {
  const degrees = { "sin(30)": "0.5", "cos(60)": "0.5", "tan(45)": "1", "sin(180)": "0", "cos(90)": "0", "sin(390)": "0.5", "sin(-30)": "-0.5", "2sin(30)+1": "2" };
  for (const [expression, value] of Object.entries(degrees)) assert.equal(answer(expression), value, expression);
  assert.equal(answer("sin(30)", "rad"), "-0.988031624093");
  assert.throws(() => model("rad").evaluate("tan(π÷2)"));
  const kept = new Map(), before = globalThis.localStorage;
  globalThis.localStorage = { getItem: key => kept.get(key) ?? null, setItem: (key, value) => kept.set(key, value) };
  try {
    const first = new CalculatorModel({ loadHistory: false });
    assert.equal(first.angleUnit, "deg");
    first.setAngleUnit("rad");
    assert.equal(new CalculatorModel({ loadHistory: false }).angleUnit, "rad");
    assert.throws(() => first.setAngleUnit("grad"), error => error.code === "INVALID_VALUE");
  } finally { globalThis.localStorage = before; }
});

test("the display knows when the unit matters", () => {
  const calculator = model();
  assert.equal(calculator.anglesMatter, false);
  calculator.appendFunction("sin(");
  assert.equal(calculator.anglesMatter, true);
  calculator.clear();
  calculator.setScientific(true);
  assert.equal(calculator.anglesMatter, true);
});

test("% is a part of what stands before + and -, and a hundredth everywhere else", () => {
  const cases = { "50%": "0.5", "200+10%": "220", "80-25%": "60", "200×10%": "20", "50÷10%": "500", "100+10%+10%": "121", "100+(10%)": "100.1", "100+2×10%": "100.2", "100+10%×2": "100.2",
    "100+-5%": "95", "(100+10%)×2": "220", "√(400%)": "2", "50+2^100%": "52", "10%%": "0.001" };
  for (const [expression, value] of Object.entries(cases)) assert.equal(answer(expression), value, expression);
  assert.equal(press(model(), "200+10%="), "220");
  assert.equal(press(model(), "10%5"), "10%×5");
  assert.equal(press(model(), "10%.5"), "10%×0.5");
  assert.equal(press(model(), "5+%"), "5+", "nothing to take a hundredth of yet");
  assert.equal(press(model(), "50=%="), "0.5");
});

test("a pasted number or sum is read as people write it, and anything else changes nothing", () => {
  const pasted = (text, start) => { const calculator = model(); if (start) press(calculator, start); return calculator.paste(text).value; };
  assert.equal(pasted(" 1,234.50\n"), "1234.50");
  assert.equal(pasted("\u221212.5"), "-12.5");
  assert.equal(pasted("2+3 ="), "2+3");
  assert.equal(pasted("42", "7+"), "7+42", "after an operator it carries on");
  assert.equal(pasted("-4", "7×"), "7×(-4)");
  assert.equal(pasted("42", "7"), "42", "otherwise it takes the place of what is there");
  assert.equal(pasted("42", "7+1="), "42");
  for (const text of ["", "hello", "1.2.3", "alert(1)", "<b>5</b>", "9".repeat(200)]) {
    const calculator = model();
    press(calculator, "12");
    assert.throws(() => calculator.paste(text), error => error.code === "NOT_A_SUM", text);
    assert.equal(calculator.currentInput, "12");
  }
});
