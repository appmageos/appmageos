import { ACTIVE } from "./jobs.js";

// Studio's running work as rows: what it is, how far, Cancel, and why it did not work. A row is updated in place
// (progress arrives twice a second), so a press on Cancel is never lost to a redraw.
export class JobList {
  /**
   * @param session   the ProjectTab
   * @param host      the element the rows fill
   * @param words     (job) => { title, state, error, note }: what a row says
   * @param empty     what to say without rows (null: nothing)
   * @param finished  (job) => a command for a job that is done: { label, commandId, input }, or null
   * @param another   (job) => a second command for a job that ended: { label, commandId, input }, or null
   * @param dismiss   (job) => void: offers a button that takes a finished row away
   */
  constructor({ session, host, words, empty = null, finished = null, another = null, dismiss = null }) {
    Object.assign(this, { session, host, words, empty, finished, another, dismiss });
    this.rows = new Map();
  }

  update(jobs) {
    const { host } = this;
    const wanted = new Set(jobs.map(j => j.id));
    for (const [id, row] of this.rows) if (!wanted.has(id)) { this.release(row); this.rows.delete(id); }
    if (!jobs.length) { host.replaceChildren(...(this.empty ? [Object.assign(this.session.el("p"), { textContent: this.empty })] : [])); return; }
    const order = jobs.map(job => {
      if (!this.rows.has(job.id)) this.rows.set(job.id, this.build(job));
      const row = this.rows.get(job.id);
      this.paint(row, job);
      return row.root;
    });
    if (order.length !== host.children.length || order.some((el, i) => host.children[i] !== el)) host.replaceChildren(...order);
  }

  build(job) {
    const { session } = this;
    const root = session.el("div", "studio-job");
    root.dataset.job = job.id;
    const title = session.el("span", "studio-job-title");
    title.setAttribute("data-i18n-skip", "");
    const percent = session.el("span", "studio-job-percent");
    const button = session.el("button", "studio-btn studio-job-button");
    button.type = "button";
    const bar = session.el("div", "studio-progress");
    const fill = session.el("span");
    bar.setAttribute("role", "progressbar");
    bar.setAttribute("aria-valuemin", "0");
    bar.setAttribute("aria-valuemax", "100");
    bar.append(fill);
    const error = session.el("small", "studio-job-error");
    error.setAttribute("role", "alert");
    const note = session.el("small", "studio-job-note");
    note.setAttribute("role", "status");
    const more = session.el("button", "studio-btn studio-job-more");
    more.type = "button";
    more.hidden = true;
    root.append(title, percent, button, bar, error, note, more);
    return { root, title, percent, button, bar, fill, error, note, more, use: null };
  }

  paint(row, job) {
    const { session } = this;
    const active = ACTIVE.has(job.status);
    const words = this.words(job);
    const percent = Math.round((job.fraction ?? 0) * 100);
    row.title.textContent = `${words.title} — ${words.state}`;
    row.percent.textContent = active ? `${percent}%` : "";
    row.fill.style.inlineSize = `${percent}%`;
    row.bar.hidden = !active;
    row.bar.setAttribute("aria-valuenow", String(percent));
    row.bar.setAttribute("aria-label", words.title);
    row.error.hidden = !words.error;
    row.error.textContent = words.error ?? "";
    row.note.hidden = !words.note;
    row.note.textContent = words.note ?? "";
    const done = job.status === "done" ? this.finished?.(job) ?? null : null;
    const use = active ? "cancel" : done ? "open" : this.dismiss ? "dismiss" : "none";
    const another = active ? null : this.another?.(job) ?? null;
    if (`${use}${another ? "+" : ""}` === row.use) return;
    this.release(row);
    row.use = `${use}${another ? "+" : ""}`;
    row.more.hidden = !another;
    if (another) {
      row.more.textContent = another.label;
      row.more.setAttribute("aria-label", `${another.label}: ${words.title}`);
      session.app.bindCommand(row.more, { commandId: another.commandId, input: another.input, onError: error => session.notice(session.renderRefusal(error)) });
    }
    row.button.hidden = use === "none";
    row.button.textContent = use === "cancel" ? session.t("Cancel") : done ? done.label : session.t("Close");
    row.button.setAttribute("aria-label", `${row.button.textContent}: ${words.title}`);
    if (use === "cancel") session.bind(row.button, { commandId: "studio.job.cancel", input: () => session.scope({ job: job.id }) });
    else if (use === "open") session.bind(row.button, { commandId: done.commandId, input: done.input });
    else row.button.disabled = false;
    row.button.onclick = use === "dismiss" ? () => this.dismiss(job) : null;
  }

  release(row) {
    if (row.use && !["dismiss", "none"].includes(row.use)) this.session.app.releaseCommandBindings(row.root);
    row.button.onclick = null;
  }

  destroy() {
    for (const row of this.rows.values()) this.release(row);
    this.rows.clear();
  }
}
