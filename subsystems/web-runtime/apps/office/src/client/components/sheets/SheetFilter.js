import { element, elements, encodeXml } from "./SpreadsheetXml.js";
import { cellTime } from "./CellInput.js";

/**
 * A filter of a table: per column the texts that stay visible, as the cells show them ("" for empty ones). `criteria` is
 * { texts: Set, dates: [{ year, month, ... }] }, or null for a rule Office keeps but cannot work out (top ten, colours, ...).
 */
export const MAX_CHOICES = 2000;
const UNITS = ["year", "month", "day", "hour", "minute", "second"];

/** A <filterColumn> of a file. */
export function readCriteria({ inner }) {
  const list = element(inner, "filters");
  if (!list || inner.replace(list.xml, "").trim() || element(inner, "dynamicFilter")) return null;
  const texts = new Set(elements(list.inner, "filter").map(item => (item.attrs.val ?? "").toLowerCase()));
  if (["1", "true"].includes(list.attrs.blank)) texts.add("");
  const dates = elements(list.inner, "dateGroupItem").map(({ attrs }) => UNITS.slice(0, UNITS.indexOf(attrs.dateTimeGrouping) + 1).map(unit => Number(attrs[unit])));
  return dates.some(parts => !parts.length || parts.some(Number.isNaN)) ? null : { texts, dates };
}

const timeParts = time => [time.getUTCFullYear(), time.getUTCMonth() + 1, time.getUTCDate(), time.getUTCHours(), time.getUTCMinutes(), time.getUTCSeconds()];

/** Whether a cell with this shown text (and date) stays visible. */
export function passes(criteria, text, time) {
  if (criteria.texts.has(text.toLowerCase())) return true;
  return Boolean(time) && criteria.dates.some(parts => parts.every((part, index) => part === timeParts(time)[index]));
}

/** The column's rule for a file: shown texts, and days for dates, which other programs group. */
export function writeCriteria({ offset, criteria, range, grid, styles, date1904 }) {
  const days = new Map(), texts = new Map(criteria.choices);
  for (let row = range.startRow + 1; row <= range.endRow; row += 1) {
    const cell = grid.cellData?.[row]?.[range.startColumn + offset];
    const time = cellTime(cell, (typeof cell?.s === "string" ? styles[cell.s] : cell?.s)?.n?.pattern, { date1904 });
    const text = time && criteria.textOf(row);
    if (!time || !criteria.texts.has(text.toLowerCase())) continue;
    const parts = timeParts(time), count = parts.slice(3).some(Boolean) ? 6 : 3;
    days.set(parts.slice(0, count).join("-"), `<dateGroupItem ${UNITS.slice(0, count).map((unit, index) => `${unit}="${parts[index]}"`).join(" ")} dateTimeGrouping="${UNITS[count - 1]}"/>`);
    texts.delete(text.toLowerCase());
  }
  const filters = [...texts].filter(([key]) => key !== "").map(([, text]) => `<filter val="${encodeXml(text)}"/>`);
  return `<filterColumn colId="${offset}"><filters${criteria.texts.has("") ? " blank=\"1\"" : ""}>${filters.join("")}${[...days.values()].join("")}</filters></filterColumn>`;
}
