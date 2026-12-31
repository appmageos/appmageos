import { TITLE_KINDS, titleParams } from "../tabs/titles.js";

// Add title: what kind, its text and how long. Add runs studio.timeline.edit (op insert with a template) at the
// playhead, the same command an agent calls. Changing a title later is the clip panel's work (tabs/ClipPanel.js).
export class TitleDialog {
  constructor(app) {
    this.app = app;
    this.dialog = null;
  }

  get log() { return this.app.log; }

  open(session) {
    this.close();
    const t = (s) => this.app.t(s);
    const dialog = this.app.el("dialog", "studio-dialog");
    dialog.setAttribute("aria-labelledby", "studio-title-dialog");
    dialog.innerHTML = `
      <form method="dialog" class="studio-dialog-form">
        <h2 id="studio-title-dialog">${t("Add title")}</h2>
        <label class="studio-field"><span>${t("Kind")}</span>
          <select name="kind" class="studio-select os-field">${TITLE_KINDS.map(k => `<option value="${k.id}">${t(k.label)}</option>`).join("")}</select></label>
        <label class="studio-field"><span>${t("Text")}</span><input name="text" type="text" maxlength="300" required autocomplete="off"></label>
        <label class="studio-field" data-second><span>${t("Second line (optional)")}</span><input name="second" type="text" maxlength="300" autocomplete="off"></label>
        <label class="studio-field"><span>${t("Length in seconds")}</span><input name="duration" type="number" min="1" max="60" step="0.5" value="3"></label>
        <p class="studio-hint">${t("It starts where the playhead is. You can move it on the timeline.")}</p>
        <p class="studio-dialog-error" role="alert" hidden></p>
        <div class="studio-dialog-actions">
          <button type="button" class="studio-btn" data-cancel>${t("Cancel")}</button>
          <button type="submit" class="studio-btn primary" data-add>${t("Add")}</button>
        </div>
      </form>`;
    const field = (name) => dialog.querySelector(`[name=${name}]`);
    const kind = () => TITLE_KINDS.find(k => k.id === field("kind").value) ?? TITLE_KINDS[0];
    field("kind").addEventListener("change", () => { dialog.querySelector("[data-second]").hidden = !kind().second; });
    dialog.querySelector("[data-cancel]").addEventListener("click", () => this.close());
    dialog.addEventListener("close", () => this.close());
    this.app.bindCommand(dialog.querySelector("[data-add]"), {
      commandId: "studio.timeline.edit",
      input: () => {
        if (!field("text").value.trim()) { field("text").focus(); throw Object.assign(new Error(t("Write the title's text first.")), { code: "INVALID_INPUT" }); }
        return session.scope({ op: "insert", template: kind().template, params: titleParams(kind(), { text: field("text").value, second: field("second").value }),
          at: session.playhead(), duration: Math.min(60, Math.max(1, Number(field("duration").value) || 3)) });
      },
      onError: (error) => this.showError(session.editRefusal(error)),
    });
    dialog.querySelector("form").addEventListener("submit", (event) => event.preventDefault());
    this.app.root.append(dialog);
    this.dialog = dialog;
    dialog.showModal?.();
    field("text").focus();
  }

  showError(text) {
    const line = this.dialog?.querySelector(".studio-dialog-error");
    if (!line) return;
    line.textContent = text;
    line.hidden = false;
  }

  close() {
    const dialog = this.dialog;
    if (!dialog) return;
    this.dialog = null;
    this.app.releaseCommandBindings(dialog);
    if (dialog.open) dialog.close();
    dialog.remove();
  }
}
