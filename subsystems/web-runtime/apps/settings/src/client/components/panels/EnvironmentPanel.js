import { PersonError, failureText } from "../OperationError.js";

// Settings > Environment & PATH: the person's own variables and the folders searched before the computer's own.
const PROBLEMS = Object.freeze({
  INVALID_VARIABLE_NAME: "A name has letters, digits and _ only, and doesn't start with a digit: {names}",
  INVALID_VARIABLE_VALUE: "A value is one line of text.",
  INVALID_PATH_FOLDER: "A folder starts with / or ~/: {names}",
  TWICE: "This name is there twice: {names}",
  PATH_AS_VARIABLE: "PATH has its own list above. Add the folders there.",
});

export default class EnvironmentPanel {
  static id = "environment";
  static label = "Environment & PATH";
  static icon = "bi bi-terminal";
  static position = 137;
  static adminOnly = false;
  static immediate = true;

  get log() { return this.shell?.log || (this._log ||= new window.Logger("EnvironmentPanel")); }

  t(key, replacements) { return this.shell?.t ? this.shell.t(key, replacements) : key; }

  async render(shell, container) {
    this.shell = shell;
    this.container = container;
    const { values } = await shell.rpc("SystemRpc.getEnvironmentOverrides");
    const folders = String(values.PATH || "").split(":").filter(Boolean);
    const variables = Object.entries(values).filter(([name]) => name !== "PATH");
    const esc = (text) => shell.escapeHtml(this.t(text));
    container.innerHTML = `
      <section class="settings-device-panel">
        <header class="settings-device-header">
          <div><h2>${esc("Folders with your own programs (PATH)")}</h2><p>${esc("They are searched from top to bottom, before the folders of this computer.")}</p></div>
          <button type="button" class="settings-btn" data-add-path>${esc("Add folder")}</button>
        </header>
        <div data-path-list class="settings-device-list">${folders.map((folder) => this.pathRow(folder)).join("")}</div>
        <header class="settings-device-header">
          <div><h2>${esc("Environment variables")}</h2><p>${esc("Changes apply after signing in again.")}</p></div>
          <button type="button" class="settings-btn" data-add-variable>${esc("Add variable")}</button>
        </header>
        <div data-env-list class="settings-device-list">${variables.map(([name, value]) => this.row(name, value)).join("")}</div>
        <button type="button" data-save-env class="settings-btn settings-btn-primary">${esc("Save environment")}</button>
        <p data-env-status class="settings-help" role="status"></p>
      </section>`;
  }

  button(attribute, label, icon) {
    const text = this.shell.escapeHtml(this.t(label));
    return `<button type="button" class="settings-btn" ${attribute} title="${text}" aria-label="${text}"><i class="bi ${icon}" aria-hidden="true"></i></button>`;
  }

  row(name = "", value = "") {
    const esc = (text) => this.shell.escapeHtml(text);
    return `<div class="settings-network-row" data-env-row>
      <input class="settings-input" data-env-key aria-label="${esc(this.t("Name"))}" placeholder="${esc(this.t("Name"))}" value="${esc(name)}" spellcheck="false">
      <input class="settings-input" data-env-value aria-label="${esc(this.t("Value"))}" placeholder="${esc(this.t("Value"))}" value="${esc(value)}" spellcheck="false">
      ${this.button("data-remove", "Remove", "bi-trash")}</div>`;
  }

  pathRow(folder = "") {
    const esc = (text) => this.shell.escapeHtml(text);
    return `<div class="settings-network-row" data-path-row>
      <input class="settings-input" data-path-value aria-label="${esc(this.t("Folder"))}" placeholder="~/bin" value="${esc(folder)}" spellcheck="false">
      ${this.button("data-up", "Move up", "bi-arrow-up")}${this.button("data-down", "Move down", "bi-arrow-down")}${this.button("data-remove", "Remove", "bi-trash")}</div>`;
  }

  async bindEvents(shell, container) {
    const list = (selector, html) => {
      const at = container.querySelector(selector);
      at.insertAdjacentHTML("beforeend", html);
      at.lastElementChild?.querySelector("input")?.focus();
    };
    container.querySelector("[data-add-path]").addEventListener("click", () => list("[data-path-list]", this.pathRow()));
    container.querySelector("[data-add-variable]").addEventListener("click", () => list("[data-env-list]", this.row()));
    container.querySelector("[data-save-env]").addEventListener("click", () => this.saveAll());
    // The rows come and go: one listener for all of them, on this page's own element.
    container.querySelector(".settings-device-panel").addEventListener("click", ({ target }) => {
      const row = target.closest("[data-path-row], [data-env-row]");
      if (!row) return;
      if (target.closest("[data-remove]")) row.remove();
      else if (target.closest("[data-up]")) row.previousElementSibling?.before(row);
      else if (target.closest("[data-down]")) row.nextElementSibling?.after(row);
    });
  }

  /** What the rows say; a row that was left empty is not meant. */
  read() {
    const text = (row, selector) => row.querySelector(selector).value;
    const values = {}, refuse = (code, names) => { throw Object.assign(new Error(code), { code, details: { names } }); };
    for (const row of this.container.querySelectorAll("[data-env-row]")) {
      const name = text(row, "[data-env-key]").trim(), value = text(row, "[data-env-value]");
      if (!name && !value) continue;
      if (name === "PATH") refuse("PATH_AS_VARIABLE", []);
      if (Object.hasOwn(values, name)) refuse("TWICE", [name]);
      values[name] = value;
    }
    const folders = [...this.container.querySelectorAll("[data-path-row]")].map((row) => text(row, "[data-path-value]").trim()).filter(Boolean);
    return folders.length ? { ...values, PATH: folders.join(":") } : values;
  }

  async saveAll() {
    const button = this.container.querySelector("[data-save-env]"), status = this.container.querySelector("[data-env-status]");
    button.disabled = true;
    let said, type = "success";
    try {
      await this.shell.rpc("SystemRpc.saveEnvironmentOverrides", { values: this.read() });
      said = this.t("Saved. Sign out and back in to apply changes.");
    } catch (error) {
      this.log.warn("Environment not saved", { code: error?.code });
      const words = PROBLEMS[error?.code];
      const known = words ? new PersonError(this.t(words, { names: (error.details?.names || []).map((name) => name || "—").join(", ") })) : error;
      said = failureText(known, this.t("The environment was not saved"), (key, params) => this.t(key, params));
      type = "error";
    } finally { button.disabled = false; }
    status.textContent = said;
    this.shell.showStatus?.(said, type);
  }

  async save() { return { success: true }; }
}
