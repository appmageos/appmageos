import { columnName } from "./FormulaText.js";

/**
 * A formula of a workbook in the words of the calculation engine. The engine does not know the references to formatted
 * tables (Orders[Amount]) or the marks files put before the names of newer functions; without this it answers #NAME? where
 * every other program shows a number. What it can't calculate at all is named here, so the value of the file can stay.
 */

const NEWER = new Set(`ACOT ACOTH AGGREGATE ANCHORARRAY ARABIC ARRAYTOTEXT BASE BETA.DIST BETA.INV BINOM.DIST BINOM.DIST.RANGE BINOM.INV BITAND BITLSHIFT BITOR BITRSHIFT BITXOR BYCOL BYROW
  CEILING.MATH CEILING.PRECISE CHISQ.DIST CHISQ.DIST.RT CHISQ.INV CHISQ.INV.RT CHISQ.TEST CHOOSECOLS CHOOSEROWS COMBINA CONCAT CONFIDENCE.NORM CONFIDENCE.T COT COTH COVARIANCE.P COVARIANCE.S CSC CSCH
  DAYS DECIMAL DROP ENCODEURL ERF.PRECISE ERFC.PRECISE EXPAND EXPON.DIST F.DIST F.DIST.RT F.INV F.INV.RT F.TEST FIELDVALUE FILTER FILTERXML FLOOR.MATH FLOOR.PRECISE FORECAST.ETS FORECAST.ETS.CONFINT
  FORECAST.ETS.SEASONALITY FORECAST.ETS.STAT FORECAST.LINEAR FORMULATEXT GAMMA GAMMA.DIST GAMMA.INV GAMMALN.PRECISE GAUSS GROUPBY HSTACK HYPGEOM.DIST IFNA IFS IMAGE IMCOSH IMCOT IMCSC IMCSCH IMSEC IMSECH
  IMSINH IMTAN ISFORMULA ISOMITTED ISOWEEKNUM LAMBDA LET LOGNORM.DIST LOGNORM.INV MAKEARRAY MAP MAXIFS MINIFS MODE.MULT MODE.SNGL MUNIT NEGBINOM.DIST NORM.DIST NORM.INV NORM.S.DIST NORM.S.INV NUMBERVALUE
  PDURATION PERCENTILE.EXC PERCENTILE.INC PERCENTOF PERCENTRANK.EXC PERCENTRANK.INC PERMUTATIONA PHI PIVOTBY POISSON.DIST QUARTILE.EXC QUARTILE.INC QUERYSTRING RANDARRAY RANK.AVG RANK.EQ REDUCE REGEXEXTRACT
  REGEXREPLACE REGEXTEST RRI SCAN SEC SECH SEQUENCE SHEET SHEETS SINGLE SKEW.P SORT SORTBY STDEV.P STDEV.S STOCKHISTORY SWITCH T.DIST T.DIST.2T T.DIST.RT T.INV T.INV.2T T.TEST TAKE TEXTAFTER TEXTBEFORE
  TEXTJOIN TEXTSPLIT TOCOL TOROW TRIMRANGE UNICHAR UNICODE UNIQUE VALUETOTEXT VAR.P VAR.S VSTACK WEBSERVICE WEIBULL.DIST WRAPCOLS WRAPROWS XLOOKUP XMATCH XOR Z.TEST`.split(/\s+/u));
/** Functions of other programs that need something Office does not have: a pivot table, a data server, a macro. */
const ELSEWHERE = new Set("CALL CUBEKPIMEMBER CUBEMEMBER CUBEMEMBERPROPERTY CUBERANKEDMEMBER CUBESET CUBESETCOUNT CUBEVALUE EUROCONVERT GETPIVOTDATA INFO PHONETIC REGISTER.ID RTD".split(" "));
const IN_SHEET_PART = new Set(["FILTER", "SORT"]);
const QUOTED = /("(?:[^"]|"")*"|'(?:[^']|'')*')/u;

const outsideQuotes = (formula, change) => String(formula).split(QUOTED).map((piece, index) => (index % 2 ? piece : change(piece))).join("");

/** The formula as a person reads and types it: without the marks before newer functions. */
export function shownFormula(formula) {
  // names inside LET and LAMBDA, and what "A1#" stands for, have marks of their own: such a formula stays as it is
  if (!formula.includes("_xl") || /_xlpm\.|_xlfn\.(?:LET|LAMBDA|ANCHORARRAY|SINGLE)\(/u.test(formula)) return formula;
  return outsideQuotes(formula, piece => piece.replace(/(?<![\p{L}\p{N}_.])_xlfn\.(?:_xlws\.)?(?=[A-Z])/gu, ""));
}

/** The formula as files hold it. */
export function storedFormula(formula) {
  return outsideQuotes(formula, piece => piece.replace(/(?<![\p{L}\p{N}_.\\!\]])([A-Za-z][A-Za-z0-9.]*)(?=\()/gu, name => {
    const upper = name.toUpperCase();
    return NEWER.has(upper) ? `_xlfn.${IN_SHEET_PART.has(upper) ? "_xlws." : ""}${upper}` : name;
  }));
}

/** The text of a bracket that begins at `at`, with its end; null when it never closes. An apostrophe makes the next character plain. */
function bracketAt(formula, at) {
  let depth = 0;
  for (let index = at; index < formula.length; index += 1) {
    const letter = formula[index];
    if (letter === "'") index += 1;
    else if (letter === "[") depth += 1;
    else if (letter === "]" && (depth -= 1) === 0) return { text: formula.slice(at + 1, index), end: index + 1 };
  }
  return null;
}

function splitOutside(text, separator) {
  const parts = [""];
  let depth = 0;
  for (let index = 0; index < text.length; index += 1) {
    const letter = text[index];
    if (letter === "'") { parts[parts.length - 1] += letter + (text[index += 1] ?? ""); continue; }
    if (letter === "[") depth += 1;
    else if (letter === "]") depth -= 1;
    if (letter === separator && depth === 0) parts.push("");
    else parts[parts.length - 1] += letter;
  }
  return parts;
}

const plainName = text => text.replace(/'(.)/gsu, "$1");
const inBrackets = text => { const trimmed = text.trim(); return trimmed.startsWith("[") ? trimmed.slice(1, -1) : trimmed; };
const sameName = (a, b) => a.toLowerCase() === b.toLowerCase();

/** What stands in the brackets after a table's name: the parts of the table and its first and last column (null: all). */
export function readSpecifier(text) {
  const parts = new Set();
  let rest = text.trim(), columns = null;
  if (rest.startsWith("@")) { parts.add("#this row"); rest = rest.slice(1).trim(); }
  for (const piece of rest.startsWith("[") || rest.startsWith("#") ? splitOutside(rest, ",") : [rest]) {
    const item = piece.trim();
    if (!item) continue;
    const isBracket = item.startsWith("["), ends = isBracket ? splitOutside(item, ":").map(inBrackets) : [item];
    if (ends.length === 1 && ends[0].startsWith("#")) parts.add(ends[0].toLowerCase().replace(/\s+/gu, " "));
    else columns = ends.map(plainName);
  }
  return { parts, columns };
}

/** The cells a table reference stands for, or an error value; null when Office can't tell. */
function tableCells(table, specifier, place) {
  const { parts, columns } = readSpecifier(specifier), { range, headings, totals } = table;
  const first = range.startRow + (headings ? 1 : 0), last = range.endRow - (totals ? 1 : 0);
  let [startColumn, endColumn] = [range.startColumn, range.endColumn];
  if (columns) {
    const found = columns.map(name => table.columns.findIndex(column => sameName(column, name)));
    if (found.includes(-1) || found.length > 2) return "#REF!";
    [startColumn, endColumn] = [range.startColumn + Math.min(...found), range.startColumn + Math.max(...found)];
  }
  const spans = [];
  for (const part of parts.size ? parts : ["#data"]) {
    if (part === "#all") spans.push([range.startRow, range.endRow]);
    else if (part === "#data") spans.push([first, last]);
    else if (part === "#headers") { if (headings) spans.push([range.startRow, range.startRow]); }
    else if (part === "#totals") { if (totals) spans.push([range.endRow, range.endRow]); }
    else if (part === "#this row") {
      if (place.sheet !== table.sheet) return null;
      if (place.row < first || place.row > last) return "#VALUE!";
      spans.push([place.row, place.row]);
    } else return null;
  }
  if (!spans.length) return "#REF!";
  const from = `$${columnName(startColumn)}$${Math.min(...spans.map(([start]) => start)) + 1}`, to = `$${columnName(endColumn)}$${Math.max(...spans.map(([, end]) => end)) + 1}`;
  return `${place.sheet === table.sheet ? "" : `'${table.sheetName.replace(/'/gu, "''")}'!`}${from === to ? from : `${from}:${to}`}`;
}

const WORD = /[\p{L}_\\][\p{L}\p{N}_.\\?]*/uy, AMOUNT = /(?:\d+\.?\d*|\.\d+)(?:[Ee][+-]?\d+)?/uy, PLACE = /\$?[A-Za-z]{1,3}\$?\d{1,7}(?![\p{L}\p{N}_.])|\$?[A-Za-z]{1,3}:\$?[A-Za-z]{1,3}(?![\p{L}\p{N}_.(])/uy;
const matchAt = (pattern, text, at) => { pattern.lastIndex = at; return pattern.exec(text)?.[0]; };

/**
 * Answers { text, names } for the engine, `names` being the names of the workbook it uses, or { problem }:
 * "elsewhere" (another workbook, a function or table reference Office can't work out) or "unknown" (perhaps a typing mistake).
 * `place` is { sheet, row, column }; `tables` as XlsxWorkbook.tables; `names` maps names in small letters to the engine's
 * spelling, or to null when Office can't use them; `hasFunction(name)`: whether the engine calculates it.
 */
export function engineFormula(formula, { place, tables = [], names = new Map(), hasFunction }) {
  const used = new Set(), problem = kind => ({ problem: kind });
  const isInside = ({ sheet, range }) => sheet === place.sheet && place.row >= range.startRow && place.row <= range.endRow && place.column >= range.startColumn && place.column <= range.endColumn;
  let text = "", at = 0, prefix = null, unknown = false;
  const hasOwnNames = /\b(?:LET|LAMBDA)\(/iu.test(formula);
  while (at < formula.length) {
    const letter = formula[at], after = text;
    if (letter === "\"") {
      const quoted = /^"(?:[^"]|"")*"?/u.exec(formula.slice(at))[0];
      text += quoted; at += quoted.length; continue;
    }
    if (letter === "'") {
      const quoted = /^'(?:[^']|'')*'?/u.exec(formula.slice(at))[0];
      if (quoted.includes("[")) return problem("elsewhere");
      at += quoted.length;
      if (formula[at] === "!") { at += 1; prefix = after.length; text += `${quoted}!`; } else text += quoted;
      continue;
    }
    if (letter === "[") {   // without a table's name: this table, or another workbook
      const bracket = bracketAt(formula, at);
      if (!bracket) return problem("unknown");
      if (/^(?:[\p{L}\p{N}_.\\: ]*)!/u.test(formula.slice(bracket.end))) {
        if (bracket.text !== "0" || formula[bracket.end] !== "!") return problem("elsewhere");
        at = bracket.end + 1; continue;   // [0]!Name: this workbook
      }
      const table = tables.find(isInside), cells = table && tableCells(table, bracket.text, place);
      if (!cells) return problem(table ? "elsewhere" : "unknown");
      text += cells; at = bracket.end; continue;
    }
    if (/[\d.]/u.test(letter)) { const amount = matchAt(AMOUNT, formula, at) || letter; text += amount; at += amount.length; continue; }
    if (letter === "#") { const error = /^#[A-Z\d/]+[!?]?/u.exec(formula.slice(at))?.[0] || letter; text += error; at += error.length; continue; }
    const reference = matchAt(PLACE, formula, at);
    if (reference && !(/^[(!\[]/u.test(formula[at + reference.length] || "") && !reference.includes("$"))) { text += reference; at += reference.length; prefix = null; continue; }
    let word = matchAt(WORD, formula, at);
    if (!word) { text += letter; at += 1; if (letter !== " ") prefix = null; continue; }
    at += word.length;
    const next = formula[at];
    if (next === "!") { at += 1; prefix = after.length; text += `${word}!`; continue; }
    if (next === ":" && /^:[\p{L}_\\][\p{L}\p{N}_.\\]*!/u.test(formula.slice(at))) { text += word; continue; }   // First:Last!A1
    if (next === "(") {
      word = word.replace(/^_xlfn\.(?:_xlws\.)?/u, "");
      const upper = word.toUpperCase();
      if (!hasFunction(upper) && !names.get(word.toLowerCase())) {
        if (NEWER.has(upper) || ELSEWHERE.has(upper) || formula.includes("[")) return problem("elsewhere");
        unknown = true;
      }
      text += word; prefix = null; continue;
    }
    if (word.startsWith("_xlpm.")) { text += word.slice(6); continue; }
    if (/^(?:true|false)$/iu.test(word)) { text += word; continue; }
    const table = tables.find(({ name }) => sameName(name, word));
    if (table) {
      let bracket = { text: "", end: at };
      if (next === "[") { bracket = bracketAt(formula, at); if (!bracket) return problem("unknown"); at = bracket.end; }
      const cells = tableCells(table, bracket.text, place);
      if (!cells || formula[at] === ":" || /:\s*$/u.test(after)) return problem("elsewhere");
      text = prefix === null ? after + cells : after.slice(0, prefix) + cells;
      prefix = null; continue;
    }
    const name = names.get(word.toLowerCase());
    if (name === null) return problem("elsewhere");
    if (name) { used.add(name); text = (prefix === null ? after : after.slice(0, prefix)) + name; } else { text += word; unknown ||= !hasOwnNames; }
    prefix = null;
  }
  return unknown ? { problem: "unknown" } : { text, names: [...used] };
}

