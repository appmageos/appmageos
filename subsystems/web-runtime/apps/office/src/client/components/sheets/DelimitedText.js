/**
 * A .csv or .tsv file as rows of text. Every row and field keeps how it was written (quotes, spaces, line ends), so a
 * save changes only the fields the person changed; "00123" stays "00123" and is never read as a number.
 */

const CANDIDATES = [",", ";", "\t", "|"];

function detectDelimiter(text) {
  const counts = new Map(CANDIDATES.map(mark => [mark, 0]));
  let quoted = false, seen = false;
  for (const letter of text) {
    if (letter === "\"") quoted = !quoted;
    else if (quoted) continue;
    else if (letter === "\n") { if (seen) break; }
    else { seen = true; if (counts.has(letter)) counts.set(letter, counts.get(letter) + 1); }
  }
  return CANDIDATES.reduce((best, mark) => (counts.get(mark) > counts.get(best) ? mark : best), ",");
}

export class DelimitedText {
  static parse(text, { delimiter } = {}) {
    const table = new DelimitedText();
    table.delimiter = delimiter || detectDelimiter(text);
    const lineEnds = { "\r\n": 0, "\n": 0, "\r": 0 };
    let at = 0;
    while (at < text.length) {
      const row = { fields: [], end: "" };
      for (;;) {
        const start = at;
        let value = "";
        if (text[at] === "\"") {
          at += 1;
          for (;;) {
            const close = text.indexOf("\"", at);
            if (close < 0) { value += text.slice(at); at = text.length; break; }
            value += text.slice(at, close);
            at = close + 1;
            if (text[at] !== "\"") break;
            value += "\"";
            at += 1;
          }
        }
        const plain = at;
        while (at < text.length && text[at] !== table.delimiter && text[at] !== "\n" && text[at] !== "\r") at += 1;
        value += text.slice(plain, at);
        row.fields.push({ value, raw: text.slice(start, at) });
        if (text[at] === table.delimiter) { at += 1; continue; }
        if (at < text.length) {
          row.end = text[at] === "\r" && text[at + 1] === "\n" ? "\r\n" : text[at];
          lineEnds[row.end] += 1;
          at += row.end.length;
        }
        break;
      }
      table.rows.push(row);
    }
    table.lineEnd = Object.keys(lineEnds).reduce((best, end) => (lineEnds[end] > lineEnds[best] ? end : best), "\n");
    table.endsWithLine = !table.rows.length || table.rows[table.rows.length - 1].end !== "";
    return table;
  }

  constructor() { this.rows = []; this.delimiter = ","; this.lineEnd = "\n"; this.endsWithLine = true; }

  values() { return this.rows.map(row => row.fields.map(field => field.value)); }

  _field(value) {
    return /["\r\n]/u.test(value) || value.includes(this.delimiter) || value !== value.trim() ? `"${value.replace(/"/gu, "\"\"")}"` : value;
  }

  /** The file with these values: `grid` is rows of strings, blank cells may be missing. `resized` = rows or columns were added or removed. */
  serialize(grid, { resized = false } = {}) {
    const filled = grid.map(row => {
      let width = row.length;
      while (width && !row[width - 1]) width -= 1;
      return Array.from({ length: width }, (_, index) => row[index] ?? "");
    });
    while (filled.length && !filled[filled.length - 1].length) filled.pop();
    const count = resized ? filled.length : Math.max(filled.length, this.rows.length);
    const lines = [];
    for (let index = 0; index < count; index += 1) {
      const original = this.rows[index];
      const row = filled[index] || [];
      const width = resized ? Math.max(row.length, 1) : Math.max(row.length, original?.fields.length || 1);
      const fields = [];
      for (let column = 0; column < width; column += 1) {
        const field = original?.fields[column], value = row[column] ?? "";
        fields.push(field && field.value === value ? field.raw : this._field(value));
      }
      lines.push({ text: fields.join(this.delimiter), end: original?.end || this.lineEnd });
    }
    if (lines.length && !this.endsWithLine) lines[lines.length - 1].end = "";
    return lines.map(line => line.text + line.end).join("");
  }
}
