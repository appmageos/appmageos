import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { OFFICE_TEMPLATES } from "../src/client/core/OfficeTemplates.js";
import { WriterEngineAdapter } from "../src/client/components/writer/WriterEngineAdapter.js";
import { fromEditText } from "../src/client/components/sheets/CellInput.js";
import { createOfficeFixture } from "./office-fixture.mjs";

const make = (id, t = text => text) => OFFICE_TEMPLATES[id].make({ t, locale: "en" });

test("every template has content of its own kind, and none of it is made up", () => {
  for (const [id, { docType }] of Object.entries(OFFICE_TEMPLATES)) {
    const { text, sheet } = make(id);
    if (docType === "writer") { WriterEngineAdapter.checkDocumentText(text); assert.match(text, /\[Your name\]/u); continue; }
    const cells = Object.values(sheet.cellData).flatMap(row => Object.values(row));
    assert.ok(cells.filter(cell => cell.f).length > 5, id);
    assert.ok(cells.every(cell => cell.f || typeof cell.v !== "number" || cell.v === 0), `${id} has no invented amounts`);
  }
});

test("the formulas of the budget and the invoice add up the right cells", () => {
  const value = ({ sheet }, inputs) => {
    const cell = name => { const [, letters, row] = /^([A-Z])(\d+)$/u.exec(name), at = sheet.cellData[row - 1]?.[letters.charCodeAt(0) - 65]; return inputs[name] ?? (at?.f ? evaluate(at.f) : Number(at?.v) || 0); };
    const evaluate = formula => (0, eval)(formula.slice(1)
      .replace(/SUM\(([A-Z])(\d+):[A-Z](\d+)\)/gu, (_match, column, from, to) => `(${Array.from({ length: to - from + 1 }, (_, index) => cell(`${column}${Number(from) + index}`)).join("+")})`)
      .replace(/[A-Z]\d+/gu, name => `(${cell(name)})`));
    return cell;
  };
  const budget = value(make("budget"), { B2: 1000, B3: 50, B7: 400, B12: 25, C2: 900, C7: 410 });
  assert.deepEqual(["B4", "B13", "B15", "C15", "D7", "D15"].map(budget), [1050, 425, 625, 490, 10, -135]);
  const invoice = value(make("invoice"), { B11: 2, C11: 10, B18: 1, C18: 5, D20: 0.2 });
  assert.deepEqual(["D11", "D18", "D19", "D21", "D22"].map(invoice), [20, 5, 25, 5, 30]);
});

test("every word of a template is translated", async () => {
  const en = JSON.parse(await readFile(new URL("../../system-ui-server/src/client/i18n/en.json", import.meta.url), "utf8"));
  const missing = [];
  for (const id of Object.keys(OFFICE_TEMPLATES)) make(id, text => { if (!(text in en)) missing.push(text); return text; });
  assert.deepEqual(missing, []);
});

test("a tax rate typed as 20 is 20%, not 2000%", () => {
  assert.equal(fromEditText("20", "0.0%").v, 0.2);
  assert.equal(fromEditText("7.5%", "0.0%").v, 0.075);
  assert.equal(fromEditText("20", "#,##0.00").v, 20);
});

test("a picked template reaches the editor, once", t => {
  const app = createOfficeFixture(t);
  Object.assign(app, { selectTab() {}, scheduleSaveTabsState() {}, _updateMenu() {} });
  const tab = app.newUntitledTab("sheets", { template: "invoice" });
  assert.equal(tab.title, "Client Invoice.xlsx");
  assert.ok(tab.start.sheet.cellData[0]);
  assert.equal(app.newUntitledTab("sheets").start, undefined);
});
