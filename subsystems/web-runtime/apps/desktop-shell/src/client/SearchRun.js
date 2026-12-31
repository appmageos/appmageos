// One search in a search box (the launcher, the box on the desktop): what was asked, what has been found so far, and
// whether sources are still searching. The answer comes after a tenth of a second at most with what was found by then;
// slower sources send theirs afterwards ("omnisearch:stream"), and a last message says that all have answered.

import { firstResults } from "./ReportedResults.js";

const folded = (text) => String(text || "").trim().toLowerCase();
let count = 0;

/** The server ends a search after 2 seconds. Should its last message get lost, the box stops waiting by itself. */
const LAST_WORD_MS = 2500;

/** After this time an Enter is a second one, not the end of a double press. */
const SECOND_ENTER_MS = 400;
/** So long a key can still be meant for the list before. */
const NEW_LIST_MS = 100;

/**
 * The shown results with the late ones sorted in, or null when there is nothing new. The order is the server's: it gives
 * every result its `rank`. The rows up to `held` (the one chosen, or the one under the moving pointer) stay where they are.
 */
export function withLateResults(shown, late, held = -1) {
  const known = new Set(shown.map((item) => item.id));
  const added = (late?.items || []).filter((item) => item?.id && !known.has(item.id));
  if (!added.length) return null;
  const top = shown.slice(0, held + 1);
  const below = [...shown.slice(held + 1), ...added].sort((a, b) => b.rank - a.rank);
  return firstResults([...top, ...below], late.limit || Infinity, top.length);
}

export class SearchRun {
  /** `onLate(late)` gets results that come after the answer, `onEnd()` is called when all sources have answered. */
  constructor(query, { onLate = () => {}, onEnd = () => {}, lastWordMs = LAST_WORD_MS } = {}) {
    this.query = String(query || "").trim();
    this.id = `${Date.now().toString(36)}-${++count}`;
    this.answered = false;
    this.ended = false;
    this.failed = [];          // sources that could not be searched: they failed, or did not answer in time
    this.choseOld = false;     // a row of the list before was chosen while this one was still asked for
    this._waiting = null;      // Enter was pressed before there was a result: "open", or "show"
    this._quietUntil = 0;
    this._early = [];
    Object.assign(this, { _onLate: onLate, _onEnd: onEnd, _lastWordMs: lastWordMs });
    this.settled = new Promise((resolve) => { this._settle = resolve; });
  }

  isFor(text) { return folded(text) === folded(this.query); }

  /** What the call takes besides the category. */
  get request() { return { query: this.query, searchId: this.id }; }

  /**
   * Enter was pressed while the list is not there. The person hasn't seen what they would open, so it opens the first result
   * only if that does nothing but open (`opens`, from the source's declaration). Everything else (a restart, a program, a
   * clipboard entry), and everything asked for as administrator, is shown and chosen and needs an Enter of its own.
   */
  enterEarly({ elevated = false } = {}) {
    if (this._waiting !== "show") this._waiting = elevated || this.choseOld ? "show" : "open";
  }

  /** The first result is there: true when the waiting Enter opens it now. */
  opensNow(first) {
    const waiting = this._waiting;
    if (!waiting || !first) return false;
    this._waiting = null;
    if (waiting === "open" && first.opens === true) return true;
    this._quietUntil = performance.now() + SECOND_ENTER_MS;
    return false;
  }

  /** A key that was still meant for what was on screen a moment ago; nothing may come of it. */
  get tooSoon() { return performance.now() < this._quietUntil; }

  forgetEnter() { this._waiting = null; }

  /** The first answer is on screen: what came before it is added now. */
  answer(response) {
    this.answered = true;
    if (this.choseOld) this._quietUntil = performance.now() + NEW_LIST_MS;
    this.failed = response?.failed || [];
    if (!response?.pending?.length) this.end();
    else this._timer = setTimeout(() => { this.failed = [...this.failed, ...response.pending]; this.end(); }, this._lastWordMs);
    for (const late of this._early.splice(0)) this.take(late);
  }

  /** A message of the stream; one of another search is ignored. */
  take(late) {
    if (this.ended || late?.searchId !== this.id) return;
    if (!this.answered) { this._early.push(late); return; }
    if (late.items?.length) this._onLate(late);
    if (late.done) { this.failed = [...(late.failed || []), ...(late.skipped || [])]; this.end(); }
  }

  end() {
    if (this.ended) return;
    this.cancel();
    this._onEnd();
  }

  /** Another search took its place, or the box was closed. */
  cancel() {
    this.ended = true;
    clearTimeout(this._timer);
    this._settle();
  }

  /** What an empty list means now: "searching", "unsure" (a source could not be searched) or "none". */
  get empty() { return !this.ended ? "searching" : this.failed.length ? "unsure" : "none"; }
}

/** The text for an empty list, by SearchRun.empty. */
export const EMPTY_TEXT = {
  searching: "Searching…",
  unsure: "Nothing found so far, but some places couldn't be searched.",
  none: "No matches found for \"{query}\".",
};

/** A click comes right after the button or the finger is lifted; the list may change after it. */
const CLICK_MS = 50;

/**
 * What the person is doing on a list with the mouse or a finger, so that late results don't change what they are about to
 * choose. `view` is what scrolls. A pointer that only lies over the list since before the search chooses nothing.
 */
export class ListPointer {
  constructor(list, view, rowSelector) {
    Object.assign(this, { list, view, rowSelector, _doing: null, _down: new Set(), _waiting: [] });
    const page = globalThis.window;
    list?.addEventListener?.("pointermove", (event) => { if (event.pointerType !== "touch" && (event.movementX || event.movementY)) this._doing ||= "pointing"; });
    list?.addEventListener?.("pointerdown", (event) => {
      this._down.add(event.pointerId);
      if (event.pointerType === "touch") this._doing = "scrolling";
      else this._doing ||= "pointing";
    });
    view?.addEventListener?.("wheel", () => { this._doing = "scrolling"; }, { passive: true });
    // It may be lifted anywhere, or never be seen again.
    const lifted = (event) => { if (this._down.delete(event.pointerId) && !this._down.size) setTimeout(() => this._free(), CLICK_MS); };
    const listeners = [["pointerup", lifted, true], ["pointercancel", lifted, true], ["blur", () => { this._down.clear(); this._free(); }]];
    for (const listener of listeners) page?.addEventListener?.(...listener);
    this.stop = () => { for (const listener of listeners) page?.removeEventListener?.(...listener); };
  }

  /** A new search: its list has not been touched, and begins at its first row. */
  reset() {
    this._doing = null;
    this._waiting = [];
    if (this.view?.scrollTop) this.view.scrollTop = 0;
  }

  /** Runs `change` now, or once no button and no finger is down on the list: a click must land on the row it was aimed at. */
  whenFree(change) {
    if (this._down.size || this._waiting.length) this._waiting.push(change);
    else change();
  }

  _free() { if (!this._down.size) for (const change of this._waiting.splice(0)) change(); }

  /**
   * The last row that must stay where it is, as its place in the list, or -1. That is the row under a moving pointer; for
   * a person who scrolls with the wheel or a finger, everything down to the last row in sight.
   */
  get held() {
    if (!this._doing) return -1;
    const rows = Array.from(this.list?.querySelectorAll?.(this.rowSelector) || []);
    if (this._doing === "pointing") return rows.findIndex((row) => row.matches(":hover"));
    const end = this.view.getBoundingClientRect().bottom;
    return rows.findLastIndex((row) => row.getBoundingClientRect().top < end);
  }

  /** Draws the list again at the place it was scrolled to. */
  redraw(draw) {
    const at = this.view?.scrollTop;
    draw();
    if (at && this.view.scrollTop !== at) this.view.scrollTop = at;
  }
}
