// Home's New video dialog (UI spec §2.1): a title and a frame shape. Create runs studio.project.create through
// the app's command binding, the same command agents call, so the dialog adds nothing a command cannot do.

export const FORMATS = [
  { id: "wide", label: "Wide 16:9", icon: "aspect-ratio" },
  { id: "vertical", label: "Vertical 9:16", icon: "phone" },
  { id: "square", label: "Square 1:1", icon: "square" },
];

/** A document id from a title: lowercase letters, digits and dashes, not one of `taken`. */
export function projectIdFor(title, taken = new Set()) {
  const base = String(title).normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase()
    .replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 56) || "video";
  let id = base;
  for (let n = 2; taken.has(id); n++) id = `${base}-${n}`;
  return id;
}

export class NewVideoDialog {
  constructor(app) {
    this.app = app;
    this.dialog = null;
  }

  get log() { return this.app.log; }

  open() {
    this.close();
    const t = (s) => this.app.t(s);
    const dialog = this.app.el("dialog", "studio-dialog");
    dialog.setAttribute("aria-labelledby", "studio-new-video-title");
    dialog.innerHTML = `
      <form method="dialog" class="studio-dialog-form">
        <h2 id="studio-new-video-title">${t("New video")}</h2>
        <label class="studio-field"><span>${t("Title")}</span>
          <input name="title" type="text" maxlength="300" required autocomplete="off" placeholder="${t("What is it about?")}"></label>
        <fieldset class="studio-shapes"><legend>${t("Shape")}</legend>
          ${FORMATS.map((f, i) => `<label class="studio-shape"><input type="radio" name="format" value="${f.id}"${i === 0 ? " checked" : ""}>
            <i class="bi bi-${f.icon}" aria-hidden="true"></i><span>${t(f.label)}</span></label>`).join("")}
        </fieldset>
        <p class="studio-dialog-error" role="alert" hidden></p>
        <div class="studio-dialog-actions">
          <button type="button" class="studio-btn" data-cancel>${t("Cancel")}</button>
          <button type="submit" class="studio-btn primary" data-create>${t("Create")}</button>
        </div>
      </form>`;
    const title = dialog.querySelector("input[name=title]");
    const create = dialog.querySelector("[data-create]"); // enabled by its command; an empty title is refused there
    dialog.querySelector("[data-cancel]").addEventListener("click", () => this.close());
    dialog.addEventListener("close", () => this.close());
    this.app.bindCommand(create, {
      commandId: "studio.project.create",
      input: () => ({ title: title.value.trim(), format: dialog.querySelector("input[name=format]:checked")?.value ?? "wide" }),
      onError: (error) => this.showError(error),
    });
    dialog.querySelector("form").addEventListener("submit", (event) => event.preventDefault());
    this.app.root.append(dialog);
    this.dialog = dialog;
    dialog.showModal?.();
    title.focus();
  }

  showError(error) {
    const line = this.dialog?.querySelector(".studio-dialog-error");
    if (!line) return;
    // The window's own words (an empty title) are for the person; what the engine or the connection said goes to the log.
    line.textContent = error?.code === "INVALID_INPUT" ? error.message
      : ["STUDIO_DISK_FULL", "ENOSPC"].includes(error?.code) ? this.app.t("There is not enough free space for this video.") : this.app.t("The video could not be created");
    line.hidden = false;
    this.log.warn("Studio new video failed", { message: error?.message, code: error?.code });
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
