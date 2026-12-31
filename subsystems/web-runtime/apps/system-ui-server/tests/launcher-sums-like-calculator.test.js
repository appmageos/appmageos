// A sum typed into the launcher is worked out by the Calculator's own parser, so both give the same answer.
// The launcher ran the text as JavaScript: "1,000*2" was 0 (a comma means something else there), "2(3+4)" gave nothing,
// "0.1+0.2" copied 0.30000000000000004 and "5%3" was a remainder.
import test from "node:test";
import assert from "node:assert/strict";
import { CalculatorProvider } from "../src/server/search/providers/CalculatorProvider.js";
import { CalculatorModel } from "../../calculator/src/client/CalculatorModel.js";

const provider = new CalculatorProvider({ getService: async () => null });
const answer = async (query) => (await provider.search(query))[0];

test("sums mean what they mean on paper, with thousands, and the copied text is the plain number", async () => {
  for (const [query, title, text] of [
    ["1,000*2", "= 2,000", "2000"], ["1,00,000 + 1", "= 100,001", "100001"], ["2(3+4)", "= 14", "14"], ["-2^2", "= -4", "-4"], ["2^3^2", "= 512", "512"],
    ["0.1+0.2", "= 0.3", "0.3"], ["1234567.5*2", "= 2,469,135", "2469135"], ["1/3", "= 0.333333333333", "0.333333333333"], ["1/300000000", "= 3.33333333333E-9", "3.33333333333E-9"],
    ["3e5", "= 300,000", "300000"], ["2*pi", "= 6.28318530718", "6.28318530718"], ["2pi", "= 6.28318530718", "6.28318530718"], ["Sqrt(144)", "= 12", "12"], ["sin(30)", "= 0.5", "0.5"], ["200+10%", "= 220", "220"], ["15%*80", "= 12", "12"],
    ["ln(e)", "= 1", "1"], ["abs(-7)", "= 7", "7"], ["6×7", "= 42", "42"], ["√(16)", "= 4", "4"]
  ]) {
    const result = await answer(query);
    assert.equal(result?.title, title, query);
    assert.equal(result.payload.text, text, query);
  }
});

test("a sum said in words is worked out too", async () => {
  for (const [query, title] of [["what is 12 times 14", "= 168"], ["What's 20 divided by 4?", "= 5"], ["3 plus 4", "= 7"], ["how much is 1,000 minus 1", "= 999"], ["12*14 =", "= 168"]]) {
    assert.equal((await answer(query))?.title, title, query);
  }
  for (const query of ["what is 12", "what is the time", "3 times", "how many times 4", "room 4 plus"]) assert.equal((await answer(query))?.title.startsWith("= "), query === "what is 12" ? true : undefined, query);
});

test("a sum with angles says they are degrees", async () => {
  assert.match((await answer("sin(30)")).subtitle, /degrees/u);
  assert.doesNotMatch((await answer("3+4")).subtitle, /degrees/u);
});

test("what isn't a sum gives no answer, never a wrong one", async () => {
  for (const query of ["1,5+1", "1,00+1", "5%3", "1/0", "2+", "alert(1)", "process.exit()", "e-mail", "log book", "2026 report", "sin", "3 files", "constructor(1)"]) {
    assert.equal(await answer(query), undefined, query);
  }
});

test("Open in Calculator hands over text the Calculator reads the same way", async () => {
  for (const query of ["1,000*2", "sqrt(144)+3e2", "2*PI", "SIN(1)"]) {
    const { payload } = await answer(query);
    const model = new CalculatorModel({ loadHistory: false });
    assert.equal(model.evaluate(payload.expression).value ?? model.currentInput, payload.text, query);
  }
});
