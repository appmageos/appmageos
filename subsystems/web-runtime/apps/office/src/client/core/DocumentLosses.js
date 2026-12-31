import { ZipPackage } from "./ZipPackage.js";

/**
 * What a file holds and a saved file would no longer hold. Counted, never guessed: of 113 text boxes that become 2, 111
 * are lost, and the text itself is compared word by word. A document is compared with what its editor writes when nobody
 * has changed anything (Writer), or with the parts Office offers no way to remove (spreadsheets), so what the person
 * deletes on purpose is never counted.
 */

/** Details an export may leave out without anybody missing them: spelling marks, old page positions, how a line ends, and what is counted on its own below. */
const NOT_MISSED = /^(?:w:(?:proofErr|lastRenderedPageBreak|noProof|lang|webHidden|smartTag|smartTagPr|permStart|permEnd|autoSpaceDE|autoSpaceDN|adjustRightInd|snapToGrid|kern|szCs|bCs|iCs)|w:(?:fldSimple|sym|noBreakHyphen|br|cr)|a:(?:miter|headEnd|tailEnd)|mc:(?:AlternateContent|Choice|Fallback))$/u;
/** How a run of text looks and where it starts: an export joins runs that look the same, so fewer of these is no loss. None at all is. */
const JOINED_WITH_RUNS = /^w:(?:r|t|rPr|rStyle|rFonts|b|i|u|sz|color|shd|highlight|vertAlign|position|spacing|caps|smallCaps|strike|w|bdr|tab|instrText|fldChar)$/u;
/** The names every program uses for the parts of a document. */
const PREFIXES = Object.freeze({ "wordprocessingml/2006/main": "w", "wordprocessingml/main": "w", "2010/wordprocessingShape": "wps", "2010/wordprocessingGroup": "wpg", "drawingml/2006/main": "a", "drawingml/main": "a",
  "drawingml/2006/picture": "pic", "drawingml/picture": "pic", "drawingml/2006/chart": "c", "drawingml/chart": "c", "drawingml/2006/diagram": "dgm", "drawingml/diagram": "dgm", "officeDocument/2006/math": "m", "officeDocument/math": "m",
  "markup-compatibility/2006": "mc", "schemas-microsoft-com:vml": "v", "schemas-microsoft-com:office:office": "o" });
const WORD_TEXT = /^word\/(?:document|header\d*|footer\d*|footnotes|endnotes|comments)\.xml$/u;
const NOT_CONTENT = /\/$|^docProps\/|\.rels$|^customXml\/|^\[Content_Types\]\.xml$/u;

/** Each kind: the words for one and for many (`{count}`). The order is the order in which they are told. */
const KINDS = Object.freeze({
  boxesWithText: ["1 text box with its text", "{count} text boxes with their text"],
  words: ["1 word", "{count} words"],
  comments: ["1 comment", "{count} comments"],
  notes: ["1 footnote or endnote", "{count} footnotes and endnotes"],
  tables: ["1 table", "{count} tables"],
  pictures: ["1 picture", "{count} pictures"],
  charts: ["1 chart", "{count} charts"],
  diagrams: ["1 diagram", "{count} diagrams"],
  shapes: ["1 shape", "{count} shapes"],
  objects: ["1 embedded object, such as a formula or a sheet", "{count} embedded objects, such as formulas or sheets"],
  formulas: ["1 math formula", "{count} math formulas"],
  pivots: ["1 pivot table", "{count} pivot tables"],
  macros: ["the macros", "the macros"],
  sections: ["1 section with its own page layout", "{count} sections with their own page layout"],
  breaks: ["1 page or column break", "{count} page and column breaks"],
  lines: ["1 line break", "{count} line breaks"],
  boxes: ["the frame of 1 text box", "the frames of {count} text boxes"],
  changes: ["1 tracked change", "{count} tracked changes"],
  controls: ["1 form field or content control", "{count} form fields and content controls"],
  fields: ["1 field that updates itself, such as a date or a table of contents", "{count} fields that update themselves, such as dates and tables of contents"],
  links: ["1 link", "{count} links"],
  bookmarks: ["1 bookmark", "{count} bookmarks"],
  other: ["some formatting or special contents", "some formatting or special contents"],
  unchecked: ["possibly some contents: Office could not check this file", "possibly some contents: Office could not check this file"],
});
const TOLD = 5;

/** The answer when nothing could be compared. It is a loss like any other: "not known" is never "nothing". */
export const NOT_COMPARED = Object.freeze([Object.freeze({ kind: "unchecked", count: 1 })]);

const count = (text, pattern) => (text.match(pattern) || []).length;

/** The same content for older programs, written a second time beside the real one: counted once. */
function withoutFallbacks(xml) {
  let out = "", at = 0, depth = 0;
  for (const match of xml.matchAll(/<(\/?)mc:Fallback(?:\s[^>]*?)?(\/?)>/gu)) {
    const [tag, closing, empty] = match;
    if (!depth) out += xml.slice(at, match.index);
    if (!empty) depth = Math.max(0, depth + (closing ? -1 : 1));
    at = match.index + tag.length;
  }
  return depth ? out : out + xml.slice(at);
}

const NAMED = Object.freeze({ amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" });
const character = code => code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
const decoded = text => text.includes("&") ? text.replace(/&(?:#x([\da-f]+)|#(\d+)|(\w+));/giu, (whole, hex, number, name) => name ? NAMED[name] ?? whole : character(Number.parseInt(hex || number, hex ? 16 : 10))) : text;

/** The paragraphs a reader sees, each as its words. Text marked as deleted, the instructions of fields and the numbers that place a drawing are none. */
function paragraphsOf(xml) {
  const paragraphs = [[]];
  for (const [tag, text, symbol] of xml.matchAll(/<(?:w|m|a):t(?:\s[^>]*[^/])?>([^<]*)<\/(?:w|m|a):t>|<w:sym\s[^>]*w:char="([\dA-Fa-f]{4})"[^>]*>|<\/?w:p(?:\s[^>]*)?>|<w:(?:tab|br|cr|ptab|noBreakHyphen)(?:\s[^>]*)?\/>/gu)) {
    if (text !== undefined) paragraphs.at(-1).push(decoded(text));
    else if (symbol) paragraphs.at(-1).push(character(Number.parseInt(symbol, 16) & (/^f0/iu.test(symbol) ? 0xff : 0xffff)));
    else if (/^<\/?w:p[\s>]/u.test(tag)) paragraphs.push([]);
    else paragraphs.at(-1).push(tag.startsWith("<w:noBreakHyphen") ? "-" : " ");
  }
  return paragraphs.map(parts => parts.join("").replace(/\u2011/gu, "-").replace(/[\u00ad\u200b\ufeff]/gu, "").split(/\s+/u).filter(Boolean)).filter(words => words.length);
}
const wordsOf = xml => paragraphsOf(xml).flat();

/**
 * How often each word of the paragraphs BEFORE is missing AFTER. Paragraphs that are the same apart from their spaces are
 * set aside first: a tab that is written another way joins two words, and none of them is lost.
 */
function missingWords(before, after) {
  const kept = tally(after.map(words => words.join(""))), rest = new Map(), left = [];
  for (const words of before) {
    const key = words.join(""), number = kept.get(key) || 0;
    if (number) kept.set(key, number - 1); else left.push(...words);
  }
  for (const words of after) {
    const key = words.join(""), number = kept.get(key) || 0;
    if (number) { kept.set(key, number - 1); tally(words, rest); }
  }
  return new Map([...tally(left)].map(([word, number]) => [word, number - (rest.get(word) || 0)]).filter(([, number]) => number > 0));
}

function tally(words, into = new Map()) {
  for (const word of words) into.set(word, (into.get(word) || 0) + 1);
  return into;
}

function boxTexts(xml) {
  const texts = [], open = [];
  for (const match of xml.matchAll(/<(\/?)w:txbxContent(?:\s[^>]*?)?(\/?)>/gu)) {
    if (match[2]) texts.push([]);
    else if (!match[1]) open.push(match.index);
    else if (open.length) texts.push(wordsOf(xml.slice(open.pop(), match.index)));
  }
  return texts;
}

const add = (counts, kind, number) => { if (number) counts[kind] = (counts[kind] || 0) + number; };

/** Shapes that hold no text of their own; old and new way of writing them. */
function shapesIn(xml) {
  const old = [...xml.matchAll(/<w:pict[\s>].*?<\/w:pict>/gsu)].filter(([pict]) => /<v:(?:shape|rect|roundrect|oval|line|polyline|arc|curve)[\s/>]/u.test(pict) && !/<(?:w:txbxContent|v:imagedata)[\s>]/u.test(pict));
  return Math.max(0, count(xml, /<wps:wsp[\s/>]/gu) - count(xml, /<wps:txbx[\s/>]/gu)) + old.length;
}

/** The part with the usual names for everything that is counted. A program may call them otherwise; what can't be told apart is an error. */
function withUsualNames(name, xml) {
  const own = new Map();
  for (const [, prefix = "", space] of xml.matchAll(/\sxmlns(?::([\w.-]+))?="([^"]*)"/gu)) own.set(`${prefix} ${space}`, [prefix, space]);
  for (const [prefix, space] of own.values()) {
    const usual = Object.entries(PREFIXES).find(([end]) => space.endsWith(end))?.[1];
    if (usual === prefix || (!usual && !Object.values(PREFIXES).includes(prefix))) continue;
    if (!usual || !prefix) throw new Error(`${name} uses other names for its parts`);
    xml = xml.replace(new RegExp(`(</?|\\s)${prefix.replace(/[.-]/gu, "\\$&")}:(?=[\\w.-]+[\\s=/>])`, "gu"), `$1${usual}:`);
  }
  if (name === "word/document.xml" && !/<w:document[\s>]/u.test(xml)) throw new Error("The document uses other names for its parts");
  return xml;
}

async function wordInventory(zip) {
  const counts = {}, paragraphs = [], boxes = [], details = new Map();
  for (const name of zip.names()) {
    if (!WORD_TEXT.test(name)) { if (!NOT_CONTENT.test(name)) tally([`part ${name.replace(/\d+(?=\.\w+$)/u, "")}`], details); continue; }
    const xml = withoutFallbacks(withUsualNames(name, await zip.text(name)));
    tally([...xml.matchAll(/<([a-zA-Z]\w*:\w+)/gu)].map(([, tag]) => tag), details);
    paragraphs.push(...paragraphsOf(xml));
    boxes.push(...boxTexts(xml));
    add(counts, "tables", count(xml, /<w:tbl[\s/>]/gu));
    add(counts, "pictures", count(xml, /<pic:pic[\s/>]/gu) + count(xml.replace(/<w:object[\s>].*?<\/w:object>/gsu, ""), /<v:imagedata[\s/>]/gu));
    add(counts, "charts", count(xml, /<c:chart[\s/>]/gu));
    add(counts, "diagrams", count(xml, /<dgm:relIds[\s/>]/gu));
    add(counts, "shapes", shapesIn(xml));
    add(counts, "sections", count(xml, /<w:sectPr[\s/>]/gu));
    const breaks = count(xml, /<w:br\s[^>]*w:type="(?:page|column)"/gu);
    add(counts, "breaks", breaks);
    add(counts, "lines", count(xml, /<w:(?:br|cr)[\s/>]/gu) - breaks);
    add(counts, "bookmarks", count(xml, /<w:bookmarkStart\s(?![^>]*w:name="_GoBack")/gu));
    add(counts, "objects", count(xml, /<o:OLEObject[\s/>]/gu));
    add(counts, "formulas", count(xml, /<m:oMath[\s/>]/gu));
    add(counts, "changes", count(xml, /<w:(?:ins|del|moveFrom|moveTo)\s[^>]*[^/]>/gu));
    add(counts, "controls", count(xml, /<w:sdt[\s/>]/gu) + count(xml, /<w:ffData[\s/>]/gu));
    add(counts, "fields", count(xml, /<w:fldSimple[\s/>]/gu) + count(xml, /<w:fldChar\s[^>]*w:fldCharType="begin"/gu));
    add(counts, "links", count(xml, /<w:hyperlink[\s/>]/gu));
    if (name === "word/comments.xml") add(counts, "comments", count(xml, /<w:comment[\s/>]/gu));
    if (/notes\.xml$/u.test(name)) add(counts, "notes", count(xml, /<w:(?:footnote|endnote)\s(?![^>]*w:type="(?:separator|continuation\w*)")/gu));
  }
  return { counts, paragraphs, boxes, details };
}

/** What a workbook or a presentation holds besides its cells and slides; Office has no command that removes any of it. */
const PARTS = Object.freeze([
  ["charts", /^(?:xl|ppt)\/charts\/chart\w*\.xml$/u], ["pivots", /^xl\/pivotTables\/[^/]+\.xml$/u], ["pictures", /^(?:xl|ppt)\/media\//u],
  ["diagrams", /^(?:xl|ppt)\/diagrams\/data\w*\.xml$/u], ["objects", /^(?:xl|ppt)\/embeddings\//u], ["macros", /vbaProject\.bin$/u],
  ["controls", /^xl\/(?:ctrlProps|activeX)\/[^/]+\.xml$/u], ["tables", /^xl\/tables\/[^/]+\.xml$/u],
]);
/** Parts whose going says nothing: a sheet the person removed, and what a program works out again. */
const COMES_BACK = /^xl\/(?:worksheets\/[^/]+\.xml|sharedStrings\.xml|calcChain\.xml|printerSettings\/.*)$/u;

async function partInventory(zip) {
  const counts = {}, details = new Map();
  for (const name of zip.names()) {
    const kind = PARTS.find(([, pattern]) => pattern.test(name))?.[0];
    if (kind) add(counts, kind, 1);
    else if (/^xl\/comments[^/]*\.xml$/u.test(name)) add(counts, "comments", count(await zip.text(name), /<(?:\w+:)?comment[\s/>]/gu));
    else if (!NOT_CONTENT.test(name) && !COMES_BACK.test(name)) tally([`part ${name}`], details);
  }
  return { counts, paragraphs: [], boxes: [], details };
}

async function inventory(bytes) {
  const zip = ZipPackage.open(bytes);
  return zip.has("word/document.xml") ? wordInventory(zip) : partInventory(zip);
}

/**
 * What of the file BEFORE is missing in the file AFTER: `[{ kind, count }]`, nothing lost is an empty list. A comparison
 * that fails is told as a loss too: "not checked" never counts as "nothing is lost".
 */
export async function findLosses(before, after) {
  let was, is;
  try { [was, is] = [await inventory(before), await inventory(after)]; }
  catch (error) { return [{ ...NOT_COMPARED[0], problem: error?.message || "" }]; }
  const lost = {};
  const missing = missingWords(was.paragraphs, is.paragraphs);
  // a text box is lost with its text when the saved file has fewer of its words than before
  let boxes = was.boxes.length - is.boxes.length;
  for (const words of was.boxes) {
    if (boxes <= 0) break;
    const own = tally(words);
    if (!words.length || ![...own].every(([word, number]) => (missing.get(word) || 0) >= number)) continue;
    for (const [word, number] of own) missing.set(word, missing.get(word) - number);
    add(lost, "boxesWithText", 1);
    boxes -= 1;
  }
  add(lost, "boxes", Math.max(0, boxes));
  add(lost, "words", [...missing.values()].reduce((sum, number) => sum + number, 0));
  for (const [kind, number] of Object.entries(was.counts)) add(lost, kind, Math.max(0, number - (is.counts[kind] || 0)));
  const details = [...was.details].filter(([kind, number]) => !NOT_MISSED.test(kind) && (is.details.get(kind) || 0) < (JOINED_WITH_RUNS.test(kind) ? 1 : number)).map(([kind]) => kind);
  if (details.length && !Object.keys(lost).length) lost.other = 1;
  return Object.keys(KINDS).filter(kind => lost[kind]).map(kind => ({ kind, count: lost[kind], ...(kind === "other" ? { details: details.slice(0, 20) } : {}) }));
}

/** The losses as lines in the person's language, the worst first. */
export function lossLines(losses, t) {
  const lines = losses.filter(({ kind }) => KINDS[kind]).map(({ kind, count: number }) => t(KINDS[kind][number === 1 ? 0 : 1], { count: number }));
  return lines.length > TOLD ? [...lines.slice(0, TOLD - 1), t("and {count} more kinds of content", { count: lines.length - TOLD + 1 })] : lines;
}

/** Every text `lossLines` can show, for the translations' check. */
export const LOSS_TEXTS = Object.freeze([...new Set(Object.values(KINDS).flat())]);
