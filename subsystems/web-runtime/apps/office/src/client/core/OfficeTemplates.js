const NUMBER = 2, STRING = 1, MONEY = "#,##0.00";
const HEAD = { bl: 1, bg: { rgb: "#e5e7eb" } }, BOLD = { bl: 1 }, SUM = { bl: 1, n: { pattern: MONEY } }, VALUE = { n: { pattern: MONEY } }, PERCENT = { n: { pattern: "0.0%" } };
const today = locale => new Date().toLocaleDateString(locale || undefined, { year: "numeric", month: "long", day: "numeric" });

/** Rows of values as cells. A string that starts with "=" is a formula; its first value is 0, because every amount is still empty. */
function cells(rows) {
  const data = {};
  rows.forEach((row, index) => row.forEach((item, column) => {
    if (item === null) return;
    const [value, style] = Array.isArray(item) ? item : [item];
    const cell = value === "" ? {} : typeof value === "number" ? { v: value, t: NUMBER } : value.startsWith("=") ? { f: value, v: 0, t: NUMBER } : { v: value, t: STRING };
    (data[index] ||= {})[column] = style ? { ...cell, s: style } : cell;
  }));
  return data;
}
const widths = list => Object.fromEntries(list.map((w, index) => [index, { w }]));

function letter({ t, locale }) {
  return { text: [t("[Your name]"), t("[Your address]"), "", today(locale), "", t("[Recipient's name]"), t("[Recipient's address]"), "", t("Subject: [what this letter is about]"), "",
    t("Dear [name],"), "", t("[Say in one or two sentences why you are writing.]"), "", t("[Give the details the reader needs.]"), "", t("[Say what you would like to happen next, and how to reach you.]"), "",
    t("Yours sincerely,"), "", "", t("[Your name]")].join("\n") };
}

function report({ t, locale }) {
  const part = (title, guide) => [`# ${title}`, guide, ""];
  return { text: [`# ${t("[Report title]")}`, t("[Your name]"), today(locale), "",
    ...part(t("Summary"), t("[The main result and what you recommend, in a few sentences.]")), ...part(t("Background"), t("[Why this report was written, and what it covers.]")),
    ...part(t("Findings"), t("[What you found, with the numbers behind it.]")), ...part(t("Recommendations"), t("[What should be done, by whom and by when.]"))].join("\n").trimEnd() };
}

function budget({ t }) {
  const section = (title, names, first) => {
    const last = first + names.length;
    return [[[title, HEAD], [t("Planned"), HEAD], [t("Actual"), HEAD], [t("Difference"), HEAD]],
      ...names.map((name, index) => [name, ["", VALUE], ["", VALUE], [`=C${first + index + 1}-B${first + index + 1}`, VALUE]]),
      [[t("Total"), BOLD], ...["B", "C", "D"].map(column => [`=SUM(${column}${first + 1}:${column}${last})`, SUM])]];
  };
  const income = [t("Salary"), t("Other income")], costs = [t("Housing"), t("Food"), t("Transport"), t("Health"), t("Leisure"), t("Other expenses")];
  // rows are counted from 1: a section's title is in row `first`, its entries follow
  const rows = [...section(t("Income"), income, 1), [], ...section(t("Expenses"), costs, 6), [], [[t("Left over"), BOLD], ["=B4-B13", SUM], ["=C4-C13", SUM], ["=D4-D13", SUM]]];
  return { sheet: { name: t("Budget"), cellData: cells(rows), columnData: widths([190, 110, 110, 110]) } };
}

function invoice({ t, locale }) {
  const first = 11, count = 8, last = first + count - 1;
  const rows = [[[t("Invoice"), { bl: 1, fs: 18 }]], [t("[Your name or company]"), null, [t("Invoice number"), BOLD]], [t("[Your address]"), null, [t("Date"), BOLD], today(locale)], [null, null, [t("Pay by"), BOLD]], [],
    [[t("Bill to"), BOLD]], [t("[Client's name]")], [t("[Client's address]")], [],
    [[t("Description"), HEAD], [t("Quantity"), HEAD], [t("Unit price"), HEAD], [t("Amount"), HEAD]],
    ...Array.from({ length: count }, (_, index) => [null, null, ["", VALUE], [`=B${first + index}*C${first + index}`, VALUE]]),
    [null, null, t("Subtotal"), [`=SUM(D${first}:D${last})`, VALUE]], [null, null, t("Tax rate"), [0, PERCENT]], [null, null, t("Tax"), [`=D${last + 1}*D${last + 2}`, VALUE]],
    [null, null, [t("Total"), BOLD], [`=D${last + 1}+D${last + 3}`, SUM]], [], [t("[How to pay: bank account or payment link]")]];
  return { sheet: { name: t("Invoice"), cellData: cells(rows), columnData: widths([280, 90, 120, 150]) } };
}

/**
 * The templates Office offers. What the person has to fill in is in [brackets] or an empty cell: nothing in a template is
 * made-up content that could be sent by mistake. `make({ t, locale })` gives the text of a document or a sheet.
 */
export const OFFICE_TEMPLATES = {
  letter: { docType: "writer", icon: "envelope-paper", title: "Formal Letter", extension: ".docx", make: letter },
  report: { docType: "writer", icon: "file-text", title: "Business Report", extension: ".docx", make: report },
  budget: { docType: "sheets", icon: "calculator", title: "Budget & Expenses", extension: ".xlsx", make: budget },
  invoice: { docType: "sheets", icon: "receipt", title: "Client Invoice", extension: ".xlsx", make: invoice }
};
