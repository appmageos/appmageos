import { escapeMediaText as esc } from "../../MediaSearch.js";

/** Rows or cards drawn at a time: a page with thousands of them at once would stand still. */
export const LIST_STEP = 200;

/**
 * Shows a long list a part at a time and draws the next part when its end comes near, or when "Show more" is
 * pressed. The view draws the first `shown` items itself and puts footerHtml() below them; the footer also says
 * when the list could not be loaded, wholly or in part, with Try again.
 *   append(from, to)  draws those items after the ones already there and binds them
 *   retry()           loads what is missing
 */
export class MediaIncrementalList {
  constructor({ t = (key) => key } = {}) {
    this.t = t;
    this.shown = LIST_STEP;
    this.failed = false;
  }

  /** A new list starts at its beginning again. */
  reset() { this.shown = LIST_STEP; this.failed = false; }

  footerHtml(total) {
    return `<div class="media-show-more" style="text-align: center; padding: 12px;"${total > this.shown ? "" : " hidden"}>
      <div class="media-show-more-count" role="status" style="opacity: 0.6; font-size: var(--os-text-xs);">${esc(this._count(total))}</div>
      <button type="button" class="media-btn media-btn-ghost media-btn-show-more">${esc(this.t("Show more"))}</button>
    </div>
    <div class="media-list-problem" role="alert" style="position: sticky; bottom: 0; text-align: center; padding: 12px; background: var(--os-surface-0, Canvas);"${this.failed ? "" : " hidden"}>
      <div class="media-list-problem-text" style="padding-bottom: 8px;">${esc(this._problem(total))}</div>
      <button type="button" class="media-btn media-btn-ghost media-btn-list-retry">${esc(this.t("Try again"))}</button>
    </div>`;
  }

  attach(root, { total, append, retry = () => {} }) {
    this.detach();
    this._total = total;
    root.querySelector?.(".media-btn-list-retry")?.addEventListener("click", (event) => {
      event.currentTarget.disabled = true; // until the answer: update() shows how it went
      retry();
    });
    const footer = root.querySelector?.(".media-show-more");
    if (!footer) return;
    const more = () => {
      const from = this.shown;
      const count = total();
      if (from >= count) return;
      this.shown = Math.min(count, from + LIST_STEP);
      append(from, this.shown);
      this.update(root);
      // The end may still be in view after a short step: an observer reports only changes.
      this._observer?.unobserve(footer);
      this._observer?.observe(footer);
    };
    footer.querySelector(".media-btn-show-more").addEventListener("click", more);
    if (typeof IntersectionObserver !== "function") return;
    this._observer = new IntersectionObserver((entries) => { if (entries.some((entry) => entry.isIntersecting)) more(); }, { rootMargin: "600px" });
    this._observer.observe(footer);
  }

  /** More records arrived, or a page failed, while the list is on screen: only what is below it changes. */
  update(root) {
    const count = this._total?.() || 0;
    const footer = root?.querySelector?.(".media-show-more");
    if (footer) {
      footer.hidden = this.shown >= count;
      footer.querySelector(".media-show-more-count").textContent = this._count(count);
    }
    const problem = root?.querySelector?.(".media-list-problem");
    if (!problem) return;
    problem.querySelector(".media-list-problem-text").textContent = this._problem(count);
    problem.querySelector(".media-btn-list-retry").disabled = false;
    problem.hidden = !this.failed;
  }

  detach() { this._observer?.disconnect(); this._observer = null; }

  _count(total) { return this.t("Showing {shown} of {count}", { shown: Math.min(this.shown, total), count: total }); }
  _problem(total) { return total ? this.t("Only the first {count} could be loaded.", { count: total }) : this.t("This list could not be loaded."); }
}
