/** Text of a page: what the editor paints letters into, and its formulas. */
const TEXT = ".layout-run-text, .docx-math";
const PAGES = ".paged-editor__pages";
const SETTLED_MS = 900;   // the pages are painted several times while a document opens, a font arrives or somebody types
const SLICE_MS = 8;       // measuring never holds up typing
const NOT_MEASURED = Object.freeze({ checked: false, pages: Object.freeze([]), characters: 0 });

const overlap = (from, to, start, end) => Math.max(0, Math.min(to, end) - Math.max(from, start));

/** How many characters of a painted page lie outside its paper, where nobody can see them. Null when the page has no size (its tab is hidden). */
export function charactersOutside(page) {
  const paper = page.getBoundingClientRect();
  if (!paper.width || !paper.height) return null;
  let outside = 0;
  for (const run of page.querySelectorAll(TEXT)) {
    if (run.parentElement?.closest(TEXT)) continue;   // counted with the text it is part of
    const length = run.textContent.trim().length, box = run.getBoundingClientRect();
    if (!length || !box.width || !box.height) continue;
    // a row with an exact height hides what does not fit in it: the file asks for that, and every program does it
    const cell = run.closest(".layout-table-cell")?.getBoundingClientRect();
    if (cell && overlap(box.top, box.bottom, cell.top, cell.bottom) < box.height / 2) continue;
    if (overlap(box.top, box.bottom, paper.top, paper.bottom) < box.height / 2) { outside += length; continue; }
    const seen = overlap(box.left, box.right, paper.left, paper.right);
    if (box.width - seen > 2) outside += Math.max(1, Math.round(length * (1 - seen / box.width)));
  }
  return outside;
}

/** What decides where a page's text is: the editor's own mark of the page, without the positions that move with every letter typed before it. */
const markOf = (fingerprint) => fingerprint.replace(/,ps:(\d+)(?:,pe:(\d+))?/gu, (_all, from, to) => `,of:${to === undefined ? "" : to - from}`);

/**
 * Finds text that Writer lays out outside the paper, by measuring the pages as they are painted, never by guessing from
 * the file. Long documents paint only the pages near the screen: the others are painted for the measurement, a few
 * milliseconds at a time, and emptied again. `answer` is `{ checked, pages, characters }`; `checked: false` means that it
 * is not known, which is not the same as "everything can be seen". It is not known from every change of the document until
 * its pages are measured. `result` is the last measurement, for a message that must not flicker while somebody types.
 * `told({ same })` is called when the answer changes; `same`: the last measurement is still the same.
 */
export class WriterCutText {
  constructor({ root, paintPage, clearPage, told, log }) {
    Object.assign(this, { root, paintPage, clearPage, told, log });
    this.result = NOT_MEASURED;
    this.waiting = false;
    this.known = new Map();
    this.observer = new MutationObserver(changes => { if (changes.some(({ target }) => target.closest?.(PAGES))) this.later(); });
    this.observer.observe(root, { childList: true, subtree: true });
    this.sizes = new ResizeObserver(() => { if (!this.result.checked) this.later(); });   // a tab that was hidden is shown
    this.sizes.observe(root);
    this.later();
  }

  get answer() { return this.waiting ? NOT_MEASURED : this.result; }

  /** The document or its pages changed: measured again when they have settled. */
  later() {
    if (!this.waiting) {
      this.waiting = true;
      if (this.result.checked) this.told({ same: true });
    }
    clearTimeout(this.timer);
    this.round = null;   // a measurement under way is of pages that are no longer there
    this.timer = setTimeout(() => void this.measure(), SETTLED_MS);
  }

  async measure() {
    const round = this.round = {}, now = () => performance.now();
    try {
      const holder = this.root.querySelector(PAGES), elements = [...holder?.querySelectorAll(":scope > .layout-page") || []];
      if (!elements.length) return;
      const known = new Map(), pages = [];
      let characters = 0, until = now() + SLICE_MS;
      for (const [index, element] of elements.entries()) {
        const outside = this._page(holder, element, index, known);
        if (outside === null) return this._tell(NOT_MEASURED);
        if (outside) { pages.push(Number(element.dataset.pageNumber) || index + 1); characters += outside; }
        this.observer.takeRecords();   // the painting just done here is no change of the document
        if (now() < until) continue;
        await new Promise(resolve => setTimeout(resolve, 16));
        if (this.round !== round) return;
        until = now() + SLICE_MS;
      }
      this.known = known;
      this._tell({ checked: true, pages, characters });
    } catch (error) {
      this.log.warn("The pages could not be measured", { message: error?.message });
      this._tell(NOT_MEASURED);
    }
  }

  _page(holder, element, index, known) {
    const drawn = holder.__pageRenderState, entry = drawn?.pageDataMap.get(element);
    if (!entry || entry.rendered) return charactersOutside(element);   // a short document has all its pages painted
    const mark = markOf(drawn.pageStates[index]?.fingerprint || "");
    let outside = mark ? this.known.get(mark) : undefined;
    if (outside === undefined) {
      this.paintPage(element, drawn.pageDataMap, drawn.totalPages, drawn.currentOptions);
      try { outside = charactersOutside(element); } finally { this.clearPage(element, drawn.pageDataMap); }
    }
    if (mark && outside !== null) known.set(mark, outside);
    return outside;
  }

  _tell(result) {
    const { waiting } = this, same = JSON.stringify(result) === JSON.stringify(this.result);
    this.waiting = false;
    this.result = result;
    if (!same || (waiting && result.checked)) this.told({ same });
  }

  stop() {
    clearTimeout(this.timer);
    this.round = null;
    this.observer.disconnect();
    this.sizes.disconnect();
  }
}
