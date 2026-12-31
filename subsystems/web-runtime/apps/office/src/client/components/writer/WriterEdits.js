import { contractError } from "@appmage/app-sdk";
import { checkedColor } from "../../core/OfficeFormats.js";

const MOST = 500, SETTLED_MS = 5000;
const TWIPS_PER_MM = 1440 / 25.4;
/** Paper sizes in twips, upright. */
export const PAPER = Object.freeze({ a3: [16838, 23811], a4: [11906, 16838], a5: [8391, 11906], letter: [12240, 15840], legal: [12240, 20160] });
/** The marker colours of a Word file. */
export const HIGHLIGHTS = Object.freeze(["none", "yellow", "green", "cyan", "magenta", "blue", "red", "darkBlue", "darkCyan", "darkGreen", "darkMagenta", "darkRed", "darkYellow", "darkGray", "lightGray", "black"]);
const MARKS = Object.freeze({
  bold: ["bold", on => on && {}], italic: ["italic", on => on && {}], underline: ["underline", on => on && { style: "single" }], strikethrough: ["strike", on => on && {}],
  highlight: ["highlight", color => color !== "none" && { color }], color: ["textColor", color => ({ rgb: checkedColor(color).slice(1).toUpperCase() })],
  font: ["fontFamily", name => ({ ascii: name, hAnsi: name })], size: ["fontSize", points => ({ size: Math.round(points * 2) })]
});
const STYLES = Object.freeze({ normal: null, title: "Title", heading1: "Heading1", heading2: "Heading2", heading3: "Heading3" });
const isGone = node => node.marks.some(({ type }) => type.name === "deletion");

/** Changes of the open Writer document by what stands in it, for the Assistant. Each one goes through the editor, so it can be undone and is saved like typing. */
export class WriterEdits {
  constructor(adapter) { this.adapter = adapter; }

  get view() {
    const view = this.adapter.editorView();
    if (!view) throw contractError("DOCUMENT_NOT_READY", "Writer document is not ready");
    return view;
  }
  get api() { return this.adapter.editorApi; }

  /** Every place of these words, also in tables; a tracked deletion is no longer text. */
  places(words, { matchCase = false } = {}) {
    if (typeof words !== "string" || !words.trim()) throw contractError("INVALID_SEARCH_QUERY", "Say which words are meant");
    const same = text => (matchCase ? text : text.toLowerCase()), wanted = same(words), found = [];
    this.view.state.doc.descendants((node, at) => {
      if (!node.isTextblock) return true;
      let text = "";
      const from = [];   // the place of every letter
      node.descendants((part, offset) => {
        if (!part.isText) { if (part.isLeaf) { text += "\ufffc"; from.push(at + 1 + offset); } return true; }
        if (isGone(part)) return false;
        for (let index = 0; index < part.text.length; index += 1) from.push(at + 1 + offset + index);
        text += part.text;
        return false;
      });
      const line = same(text);
      if (line.length !== text.length) return false;   // letters whose small form is longer: their place would be wrong
      for (let start = line.indexOf(wanted); start >= 0; start = line.indexOf(wanted, start + wanted.length)) found.push({ from: from[start], to: from[start + wanted.length - 1] + 1, block: at, text: text.slice(start, start + wanted.length) });
      return false;
    });
    return found;
  }

  /** The one place meant: the words with their number, the person's selection without words. */
  _targets({ text, which = "all", matchCase }) {
    if (text === undefined) {
      const { from, to, empty } = this.view.state.selection;
      if (empty) throw contractError("NOTHING_SELECTED", "Nothing is selected in the document; say which words are meant (text)");
      return [{ from, to }];
    }
    const all = this.places(text, { matchCase });
    if (!all.length) throw contractError("TEXT_NOT_FOUND", "These words are not in the document");
    if (which === "all") {
      if (all.length > MOST) throw contractError("TOO_MANY_PLACES", `These words are there ${all.length} times; use longer words`);
      return all;
    }
    if (which > all.length) throw contractError("TEXT_NOT_FOUND", `These words are there ${all.length} times`);
    return [all[which - 1]];
  }

  _one(input) {
    const targets = this._targets({ which: "all", ...input });
    if (targets.length > 1) throw contractError("TEXT_NOT_UNIQUE", `These words are there ${targets.length} times; use longer words, or say which one (which: 1 is the first)`);
    return targets[0];
  }

  /** Runs a change and waits until the document has it. A change that changes nothing is an error, never a silent success. */
  async settled(run, now = () => this.adapter.documentVersion) {
    // its own step to undo, never one with what was typed or changed just before
    this.view.dispatch(this.adapter.vendor.closeHistory(this.view.state.tr));
    const before = now();
    const told = await run();
    for (const end = Date.now() + SETTLED_MS; now() === before; await new Promise(resolve => setTimeout(resolve, 20))) {
      if (Date.now() > end) throw contractError("DOCUMENT_UNCHANGED", "The document is as it was: it already looks like this, or the editor did not take the change");
    }
    return told;
  }

  _select(from, to) {
    const { view } = this, { TextSelection } = this.adapter.vendor;
    view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, from, to)));
  }

  /** The look of words, and of the paragraphs they stand in. */
  async format({ text, which, matchCase, align, style, list, ...looks }) {
    if (!Object.keys(looks).length && align === undefined && style === undefined && list === undefined) throw contractError("NOTHING_TO_CHANGE", "Say how the words should look");
    const targets = this._targets({ text, which, matchCase });
    return this.settled(async () => {
      const { view } = this, { marks } = view.state.schema, tr = view.state.tr;
      for (const { from, to } of targets) for (const [look, value] of Object.entries(looks)) {
        const [name, attributes] = MARKS[look], values = attributes(value);
        tr.removeMark(from, to, marks[name]);
        if (values) tr.addMark(from, to, marks[name].create(values));
      }
      if (tr.docChanged) view.dispatch(tr);
      const paragraphs = [];
      if (align || style || list) for (const target of targets) if (!paragraphs.some(({ block }) => block !== undefined && block === target.block)) paragraphs.push(target);
      for (const { from, to } of paragraphs) {   // these change no lengths, so the places stay right
        this._select(from, to);
        const run = async (name, value) => { if (!await this.adapter.runCommand(name, value)) throw contractError("FORMAT_REFUSED", "The editor did not take this paragraph format"); };
        if (style !== undefined) await (STYLES[style] ? run("applyStyle", STYLES[style]) : run("clearStyle"));
        if (align) await run("setAlignment", align === "justify" ? "both" : align);
        if (list) await this._list(list, run);
      }
      return { places: targets.length };
    });
  }

  /** Toggling would take a list away that is already there. */
  async _list(wanted, run) {
    const now = () => { const { $from } = this.view.state.selection; for (let depth = $from.depth; depth > 0; depth -= 1) { const { attrs } = $from.node(depth); if (attrs.numPr?.numId) return attrs.listIsBullet ? "bullets" : "numbers"; } return "none"; };
    if (now() === wanted) return;
    if (wanted === "none") await run("removeList"); else await run(wanted === "bullets" ? "toggleBulletList" : "toggleNumberedList");
  }

  /** Other words in the place of these, in the look of the old ones. With change tracking on, both stay visible as a change. */
  async replace({ text, with: other, which, matchCase }) {
    const targets = this._targets({ text, which, matchCase });
    if (/[\r\n\0]/u.test(other)) throw contractError("INVALID_DOCUMENT_TEXT", "The new words are one line; office.writer.insert adds paragraphs");
    return this.settled(() => {
      const { view } = this, { state } = view, { insertion, deletion } = state.schema.marks, tr = state.tr, tracks = this.adapter.tracksChanges;
      const author = this.adapter.author || "User", date = new Date().toISOString();
      let revisionId = Date.now();
      for (const { from, to } of [...targets].reverse()) {
        const marks = state.doc.resolve(from).marksAcross(state.doc.resolve(to))?.filter(({ type }) => type !== insertion) || [];
        const seen = [];   // the words may have somebody's tracked deletion between them: that stays as it is
        state.doc.nodesBetween(from, to, (part, at) => { if (part.isInline && part.isLeaf && !isGone(part)) seen.unshift([Math.max(from, at), Math.min(to, at + part.nodeSize)]); });
        if (other) tr.insert(to, state.schema.text(other, tracks ? [...marks, insertion.create({ revisionId: revisionId += 1, author, date })] : marks));
        const gone = tracks && deletion.create({ revisionId: revisionId += 1, author, date });
        for (const [start, end] of seen) if (tracks) tr.addMark(start, end, gone); else tr.delete(start, end);
      }
      if (tracks) tr.setMeta("suggestionModeApplied", true);   // its marks are set here
      view.dispatch(tr.scrollIntoView());
      return { replaced: targets.length, tracked: tracks };
    });
  }

  /** Plain paragraphs at the end of the document. */
  append(lines) {
    const { view } = this, { state } = view, { paragraph } = state.schema.nodes;
    view.dispatch(state.tr.insert(state.doc.content.size, lines.map(words => paragraph.create(null, words ? state.schema.text(words) : null))).scrollIntoView());
  }

  /** Something new behind the paragraph with these words, else at the end of the document. */
  async insert({ kind, after, which, paragraphs, rows, picture, url, text }) {
    const { view } = this, { state } = view, { nodes, marks } = state.schema;
    if (kind === "link") {
      if (!/^(?:https?:\/\/|mailto:)[^\s]+$/iu.test(url || "")) throw contractError("INVALID_LINK", "A link needs a url that starts with https://, http:// or mailto:");
      const { from, to } = this._one({ text, which });
      return this.settled(() => { view.dispatch(state.tr.removeMark(from, to, marks.hyperlink).addMark(from, to, marks.hyperlink.create({ href: url })).scrollIntoView()); return {}; });
    }
    let at = state.doc.content.size;
    if (after !== undefined) { const place = state.doc.resolve(this._one({ text: after, which }).from); at = place.after(kind === "table" || kind === "page-break" ? 1 : place.depth); }
    const line = words => nodes.paragraph.create(null, words ? state.schema.text(words) : null);
    const made = {
      paragraphs: () => { if (!paragraphs?.length) throw contractError("NOTHING_TO_INSERT", "There are no paragraphs"); return paragraphs.map(line); },
      table: () => {
        const width = Math.max(0, ...(rows || []).map(row => row.length));
        if (!width) throw contractError("NOTHING_TO_INSERT", "The table has no cells");
        return [nodes.table.create(null, rows.map(row => nodes.tableRow.create(null, Array.from({ length: width }, (_, column) => nodes.tableCell.create(null, line(row[column])))))), line("")];
      },
      "page-break": () => [nodes.pageBreak.create(), line("")],
      picture: () => [nodes.paragraph.create(null, nodes.image.create(picture))]
    }[kind]();
    return this.settled(() => { view.dispatch(state.tr.insert(at, made).scrollIntoView()); return {}; });
  }

  /** Comments with the words they are about. */
  comments() {
    const about = new Map();
    this.view.state.doc.descendants(node => { for (const { type, attrs } of node.marks) if (type.name === "comment" && node.isText) about.set(attrs.commentId, (about.get(attrs.commentId) || "") + node.text); });
    const said = ({ content }) => (content || []).map(paragraph => (paragraph.content || []).flatMap(run => run.content || []).map(part => part.text || "").join("")).join("\n");
    return (this.api.getComments?.() || []).map(comment => ({ id: comment.id, text: said(comment).slice(0, 2000), author: comment.author || null, date: comment.date || null,
      ...(comment.parentId === undefined || comment.parentId === null ? { about: (about.get(comment.id) || "").slice(0, 500), resolved: Boolean(comment.done) } : { answers: comment.parentId }) }));
  }

  async comment({ action, id, text, about, which }) {
    const author = this.adapter.author || "User";
    if (action === "add" || action === "answer") { if (!text?.trim()) throw contractError("COMMENT_EMPTY", "A comment needs words"); }
    if (action !== "add" && !this.comments().some(comment => comment.id === id)) throw contractError("COMMENT_NOT_FOUND", "There is no comment with this id; office.writer.comments lists them");
    return this.settled(async () => {
      if (action === "answer") return { id: this.api.replyToComment(id, text, author) };
      if (action !== "add") { this.api.settleComment(id, action); return { id }; }
      const { from, to } = this._one({ text: about, which }), { view } = this;
      const block = view.state.doc.resolve(from), paraId = block.parent.attrs.paraId;
      const made = paraId ? this.api.addComment({ paraId, text, author }) : null;
      if (made === null) throw contractError("COMMENT_REFUSED", "The editor can't put a comment on these words");
      const { comment } = view.state.schema.marks, mark = comment.create({ commentId: made });   // the editor marks the whole paragraph
      view.dispatch(view.state.tr.removeMark(block.start(), block.end(), mark).addMark(from, to, mark));
      return { id: made };
    }, () => JSON.stringify(this.comments()));
  }

  /** Tracked changes in the order of the text. */
  changes() { return this.api.trackedChanges().map(({ type, text, deletedText, author, date, from, to }, index) => ({ number: index + 1, kind: type, text: text.slice(0, 500), ...(deletedText ? { deleted: deletedText.slice(0, 500) } : {}), author: author || null, date: date || null, from, to })); }

  async settleChanges({ accept, numbers }) {
    const all = this.changes(), chosen = numbers ? all.filter(({ number }) => numbers.includes(number)) : all;
    if (!chosen.length || (numbers && chosen.length !== new Set(numbers).size)) throw contractError("CHANGE_NOT_FOUND", `There are ${all.length} tracked changes; office.writer.changes lists them`);
    return this.settled(() => {
      for (const { from, to } of [...chosen].reverse()) this.api.settleChange(accept, from, to);   // from the end, so the places before stay right
      return { settled: chosen.length, left: this.changes().length };
    });
  }

  /** Paper, direction and margins of the last section, which is the whole document unless it has sections. */
  page() {
    const { pageWidth = 12240, pageHeight = 15840, marginTop = 1440, marginBottom = 1440, marginLeft = 1440, marginRight = 1440 } = this.adapter.currentDocument?.package?.document?.finalSectionProperties || {};
    const landscape = pageWidth > pageHeight, [short, long] = landscape ? [pageHeight, pageWidth] : [pageWidth, pageHeight], mm = value => Math.round(value / TWIPS_PER_MM * 10) / 10;
    const paper = Object.keys(PAPER).find(name => Math.abs(PAPER[name][0] - short) < 30 && Math.abs(PAPER[name][1] - long) < 30) || null;
    return { paper, orientation: landscape ? "landscape" : "portrait", widthMm: mm(pageWidth), heightMm: mm(pageHeight), marginsMm: { top: mm(marginTop), bottom: mm(marginBottom), left: mm(marginLeft), right: mm(marginRight) } };
  }

  async setPage({ paper, orientation, marginsMm = {} }) {
    const now = this.page(), section = this.adapter.currentDocument?.package?.document?.finalSectionProperties || {};
    const landscape = (orientation || now.orientation) === "landscape";
    const [short, long] = paper ? PAPER[paper] : [section.pageWidth ?? 12240, section.pageHeight ?? 15840].sort((a, b) => a - b);
    const [pageWidth, pageHeight] = landscape ? [long, short] : [short, long];
    const margins = { ...now.marginsMm, ...marginsMm };
    if (margins.left + margins.right > pageWidth / TWIPS_PER_MM - 20 || margins.top + margins.bottom > pageHeight / TWIPS_PER_MM - 20) throw contractError("MARGINS_TOO_WIDE", "These margins leave no room for text on this paper");
    const wanted = { pageWidth, pageHeight, orientation: landscape ? "landscape" : "portrait" };
    for (const [side, value] of Object.entries(marginsMm)) wanted[`margin${side[0].toUpperCase()}${side.slice(1)}`] = Math.round(value * TWIPS_PER_MM);
    if (Object.entries(wanted).every(([key, value]) => section[key] === value || (key === "orientation" && now.orientation === value))) return this.page();
    await this.settled(() => { this.api.setPageSetup(wanted); });
    return this.page();
  }
}
