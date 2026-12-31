import { contractError } from "@appmage/app-sdk";
import { rectOf } from "./PdfText.js";

/**
 * The highlights, drawings and notes of an open PDF. They are written as annotations of the PDF standard at the end of the
 * file, whose own bytes stay as they are, so every reader shows them. The pages on screen draw them from the same data.
 */

const KEY = "pdfjs_internal_editor_";
const HIGHLIGHT = 9, INK = 15, NOTE = 101;   // NOTE: a kind added to the bundled worker
const KINDS = { Highlight: "highlight", Ink: "drawing", Text: "note" };
const YELLOW = [253, 224, 71], RED = [239, 68, 68], NOTE_SIZE = 20, INK_WIDTH = 2;
const ANNOTATE = 32, SIGNED = "/ByteRange";

/** What the file itself says about being changed: null, "signed" or "protected". */
export async function lockOf(pdf, bytes) {
  const allowed = await pdf.getPermissions();
  if (allowed && !allowed.includes(ANNOTATE)) return "protected";
  const mark = [...SIGNED].map(letter => letter.charCodeAt(0));
  for (let at = bytes.indexOf(mark[0]); at >= 0; at = bytes.indexOf(mark[0], at + 1)) if (mark.every((code, index) => bytes[at + index] === code)) return "signed";
  return null;
}

export class PdfMarks {
  /** `changed(pages)` is called with the pages to draw again. */
  constructor({ pdf, pdfjs, author = null, changed = () => {} }) {
    Object.assign(this, { pdf, pdfjs, author, changed });
    this.list = [];      // new marks, and { id, isGone } or { id, text } for one of the file
    this.before = [];
    this.after = [];
    this.inFile = new Map();
  }

  /** The marks of the file on this page. */
  async read(page) {
    if (!this.inFile.has(page)) {
      this.inFile.set(page, this.pdf.getPage(page).then(item => item.getAnnotations()).then(items => items.filter(({ subtype, id }) => KINDS[subtype] && /^\d+R/u.test(id)).map(item => ({
        id: item.id, page, kind: KINDS[item.subtype], rect: [...item.rect], quads: item.quadPoints ? Array.from({ length: item.quadPoints.length / 8 }, (_, index) => [...item.quadPoints.slice(index * 8, index * 8 + 8)]) : null,
        text: item.contentsObj?.str || "", author: item.titleObj?.str || null, popup: item.popupRef || null, isFromFile: true
      })), error => { this.inFile.delete(page); throw error; }));
    }
    return this.inFile.get(page);
  }

  /** What is on the page now, the marks of the file and the new ones. */
  async on(page) {
    const known = new Map(this.list.map(mark => [mark.id, mark]));
    const old = (await this.read(page)).filter(({ id }) => !known.get(id)?.isGone).map(mark => (known.has(mark.id) ? { ...mark, text: known.get(mark.id).text } : mark));
    return [...old, ...this.list.filter(mark => mark.page === page && !mark.isFromFile)];
  }

  get isChanged() { return this.list.length > 0; }

  _put(list) {
    this.before.push(this.list);
    this.after = [];
    this._show(list);
  }

  _show(list) {
    const pages = new Set([...this.list, ...list].filter(mark => !this.list.includes(mark) || !list.includes(mark)).map(({ page }) => page));
    this.list = list;
    this._store();
    this.changed([...pages]);
  }

  undo() { if (!this.before.length) return false; this.after.push(this.list); this._show(this.before.pop()); return true; }
  redo() { if (!this.after.length) return false; this.before.push(this.list); this._show(this.after.pop()); return true; }

  _add(marks) {
    const made = marks.map(mark => ({ id: `new-${crypto.randomUUID()}`, author: this.author, ...mark }));
    this._put([...this.list, ...made]);
    return made;
  }

  highlight(places) { return this._add(places.map(({ page, quads, text = "" }) => ({ page, kind: "highlight", quads, rect: rectOf(quads.flat()), text }))); }
  draw(page, points) { return this._add([{ page, kind: "drawing", points, rect: rectOf(points).map((value, index) => value + (index < 2 ? -INK_WIDTH : INK_WIDTH)), text: "" }])[0]; }
  note(page, [x, y], text) { return this._add([{ page, kind: "note", rect: [x, y - NOTE_SIZE, x + NOTE_SIZE, y], text }])[0]; }

  setText(mark, text) {
    if (mark.text === text) return;
    const next = { ...mark, text };
    this._put([...this.list.filter(({ id }) => id !== mark.id), next]);
  }

  remove(marks) {
    const ids = new Set(marks.map(({ id }) => id));
    if (ids.size) this._put([...this.list.filter(({ id }) => !ids.has(id)), ...marks.filter(({ isFromFile }) => isFromFile).map(mark => ({ ...mark, isGone: true }))]);
  }

  /** The marks as the PDF engine takes them, for the pages on screen, for printing and for the file. */
  _store() {
    const storage = this.pdf.annotationStorage;
    for (const key of Object.keys(storage.getAll() || {})) if (key.startsWith(KEY)) storage.remove(key);
    for (const mark of this.list) storage.setValue(KEY + mark.id, this._annotation(mark));
  }

  _annotation({ id, page, kind, rect, quads, points, text, author, isFromFile, isGone, popup }) {
    const base = { pageIndex: page - 1, rect, rotation: 0, user: author || undefined, structTreeParentId: null, ...(isFromFile ? { id, popupRef: popup } : {}) };
    if (isGone) return { ...base, annotationType: NOTE, deleted: true };
    if (kind === "note") return { ...base, annotationType: NOTE, color: YELLOW, contents: text };
    if (kind === "drawing") {
      const outline = [NaN, NaN, NaN, NaN, points[0], points[1]];
      for (let index = 2; index < points.length; index += 2) outline.push(NaN, NaN, NaN, NaN, points[index], points[index + 1]);
      return { ...base, annotationType: INK, color: RED, opacity: 1, thickness: INK_WIDTH, paths: { lines: [outline], points: [points] } };
    }
    return { ...base, annotationType: HIGHLIGHT, color: YELLOW, opacity: 1, quadPoints: quads.flat(), outlines: quads.map(([ax, ay, bx, by, cx, cy, dx, dy]) => [ax, ay, bx, by, dx, dy, cx, cy]) };
  }

  /** The whole file with these marks. It is read again before anybody gets it: a file that would not open is never written. */
  async toBytes() {
    if (!this.isChanged) return this.pdf.getData();
    const bytes = await this.pdf.saveDocument();
    const task = this.pdfjs.getDocument({ data: bytes.slice(), verbosity: 0 });
    try {
      const copy = await task.promise;
      if (copy.numPages !== this.pdf.numPages) throw new Error("The copy has other pages");
      for (const page of new Set(this.list.map(mark => mark.page))) {
        const there = await copy.getPage(page).then(item => item.getAnnotations()), wanted = (await this.on(page)).length, found = there.filter(({ subtype, id }) => KINDS[subtype] && /^\d+R/u.test(id)).length;
        if (found !== wanted) throw new Error(`Page ${page} has ${found} marks instead of ${wanted}`);
      }
    } catch (error) {
      throw Object.assign(contractError("DOCUMENT_CANNOT_WRITE", "The PDF with its marks could not be read again"), { cause: error });
    } finally { await task.destroy(); }
    return bytes;
  }
}
