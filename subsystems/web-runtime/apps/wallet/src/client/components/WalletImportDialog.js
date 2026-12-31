import { escapeHtml } from "@appmage/app-sdk";
import { problemWords } from "../WalletWords.js";

/**
 * Import from another password manager or browser: choose its CSV file, see what is in it, save.
 * The service reads the file once and keeps what it held; this window only ever gets counts.
 */
export class WalletImportDialog {
  constructor(app) {
    this.app = app;
    this.step = "choose"; // choose | review | done
    this.path = app.activeKeyring.path;
    this.file = "";
    this.found = null;
    this.replace = false;
    this.error = "";
    this.busy = false;
  }

  /** The lines of the dialog's body for where it is, and its main button. */
  content() {
    const { app, found, result } = this, t = (text, values) => app.t(text, values);
    if (this.step === "choose") return {
      lines: [
        t("In your other password manager or browser, export your passwords as a CSV file. Then choose that file here."),
        t("The file is not encrypted: delete it after the import.")
      ],
      action: ["btn-choose-file", t(this.busy ? "Reading the file…" : "Choose file")]
    };
    if (this.step === "review") return {
      lines: [
        t("New: {count}", { count: found.fresh }),
        found.same && t("Already saved: {count}", { count: found.same }),
        found.different && t("Saved here with another password: {count}", { count: found.different }),
        found.withoutPassword && t("Entries without a password, not imported: {count}", { count: found.withoutPassword }),
        found.leftOut && t("Entries with notes or two-factor codes: {count}. Wallet can't keep these: copy them elsewhere before you delete the file.", { count: found.leftOut })
      ],
      replace: found.different > 0,
      action: found.fresh + found.different ? ["btn-save-dialog", t(this.busy ? "Importing…" : "Import")] : null
    };
    return {
      lines: [
        t("Imported: {count}", { count: result.added }),
        result.replaced && t("Passwords replaced: {count}", { count: result.replaced }),
        result.kept && t("Kept as they were here: {count}", { count: result.kept }),
        found.leftOut && t("Entries with notes or two-factor codes: {count}. Wallet can't keep these: copy them elsewhere before you delete the file.", { count: found.leftOut }),
        t("Now delete {file}, also from the Trash. Anyone who opens it can read your passwords.", { file: this.file })
      ],
      action: ["btn-show-file", t("Show in Files")]
    };
  }

  render() {
    const { app } = this, t = text => app.t(text), { lines, action, replace } = this.content();
    const dialog = app.el("div", "osa-wallet-dialog-overlay");
    dialog.setAttribute("data-human-only", ""); // the person's file and the person's yes
    dialog.innerHTML = `
      <div class="osa-wallet-dialog osa-wallet-import" role="dialog" aria-modal="true" aria-label="${t("Import passwords")}">
        <div class="osa-wallet-dialog-header">${t("Import passwords")}</div>
        <div class="osa-wallet-dialog-body">
          ${lines.filter(Boolean).map(line => `<p>${escapeHtml(line)}</p>`).join("")}
          ${replace ? `<label class="osa-wallet-check"><input type="checkbox" class="import-replace" ${this.replace ? "checked" : ""}> ${t("Replace these with the passwords in the file")}</label>` : ""}
          <div class="error-message dialog-error" role="alert" style="display:${this.error ? "block" : "none"};">${escapeHtml(this.error)}</div>
        </div>
        <div class="osa-wallet-dialog-footer">
          <button class="os-btn os-btn-secondary btn-close-dialog">${t(this.step === "done" ? "Done" : "Cancel")}</button>
          ${action ? `<button class="os-btn os-btn-primary ${escapeHtml(action[0])}" ${this.busy ? "disabled" : ""}>${escapeHtml(action[1])}</button>` : ""}
        </div>
      </div>`;
    dialog.querySelector(".btn-close-dialog").addEventListener("click", () => this.close());
    dialog.querySelector(".import-replace")?.addEventListener("change", event => { this.replace = event.target.checked === true; });
    dialog.querySelector(".btn-choose-file")?.addEventListener("click", () => this.choose());
    dialog.querySelector(".btn-save-dialog")?.addEventListener("click", () => this.save());
    dialog.querySelector(".btn-show-file")?.addEventListener("click", () => this.showFile());
    return dialog;
  }

  get open() { return this.app.importDialog === this && !this.app.destroyed; }
  update(values) { Object.assign(this, values); if (this.open) this.app.renderModals(); }
  fail(code) {
    if (this.step === "choose") this.app.model?.waitAgain("import"); // a file is needed again, and the person gets the time for it
    this.update({ busy: false, error: this.app.t(problemWords(code, "The passwords could not be imported.")) });
  }

  async choose() {
    if (this.busy) return;
    const file = await this.app.showFileSelector("open-file", [".csv", ".txt"]);
    if (!file || !this.open) return;
    this.update({ busy: true, error: "" });
    const found = await this.app.rpc("KeyringRpc.readLoginImport", { path: this.path, file, windowId: this.app.revealWindowId }).catch(() => null);
    if (!found?.ok) return this.fail(found?.code);
    if (!this.open) return this.forget(found.importId);
    this.update({ step: "review", busy: false, file, found });
  }

  async save() {
    if (this.busy) return;
    this.update({ busy: true, error: "" });
    const result = await this.app.rpc("KeyringRpc.finishLoginImport", { importId: this.found.importId, windowId: this.app.revealWindowId, replace: this.replace }).catch(() => null);
    if (!result?.ok) {
      if (result?.code === "IMPORT_GONE") this.step = "choose"; // a lock or five minutes: the file is needed again
      return this.fail(result?.code);
    }
    this.app.model?.importDone(result);
    this.update({ step: "done", busy: false, result });
    await this.app.loadActiveSecrets();
  }

  async showFile() {
    const opened = await this.app.rpc("DesktopAppRegistryRpc.launchApp", { id: "org.appmage.Files", filePath: this.file.slice(0, this.file.lastIndexOf("/")) || "/" }).catch(() => null);
    if (!opened || opened.success === false) this.update({ error: this.app.t("Files couldn't be opened.") });
  }

  forget(importId) {
    if (importId) this.app.rpc("KeyringRpc.cancelLoginImport", { importId, windowId: this.app.revealWindowId }).catch(() => {});
  }

  close() {
    if (this.step === "review") this.forget(this.found.importId);
    this.app.importDialog = null;
    if (this.step !== "done") this.app.model?.finishRequest("import", "cancelled", "The user cancelled the dialog");
    this.app.renderModals();
  }
}
