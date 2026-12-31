import { appName, appNameMark } from "@appmage/app-sdk/app-name";
import { escapeHtml } from "@appmage/app-sdk/component";
import { QUICK_LINKS_MAX } from "../../DesktopWidgetModel.js";

/** The apps of a Quick Links widget in its settings: order, remove and add. Saved with the rest of the dialog. */
export class QuickLinksField {
  /** owner: a component (t). links: the widget's links. apps(): every app of this computer ({ id, name, icon }). */
  constructor(owner, { links, apps }) {
    this.owner = owner;
    this.links = links.map(link => ({ ...link }));
    this.before = JSON.stringify(this.links.map(link => link.appId));
    this.loadApps = apps;
    this.apps = null;
  }

  mount(host) {
    this.box = this.owner.el("fieldset");
    host.appendChild(this.box);
    this.box.addEventListener("click", event => {
      const button = event.target.closest("[data-link-step],[data-link-remove]");
      if (!button) return;
      const at = Number(button.dataset.at), step = Number(button.dataset.linkStep || 0);
      const [link] = this.links.splice(at, 1);
      if (step) this.links.splice(at + step, 0, link);
      this.draw(step ? { at: at + step, step } : { at: Math.min(at, this.links.length - 1) });
    });
    this.box.addEventListener("change", event => {
      if (event.target.name !== "addLink" || !event.target.value) return;
      const app = this.apps.find(item => item.id === event.target.value);
      if (app) this.links.push({ appId: app.id, label: app.name, image: app.icon });
      this.draw({ add: true });
    });
    this.draw();
    this.loadApps().then(apps => { this.apps = apps; }, () => { this.apps = []; this.unavailable = true; }).then(() => this.draw());
  }

  /** Draws the list again; the keyboard stays where the person was. */
  draw(focus = null) {
    const t = (text, values) => escapeHtml(this.owner.t(text, values));
    const rows = this.links.map((link, at) => {
      const app = { id: link.appId, name: link.label }, name = appName(app, (text) => this.owner.t(text));
      const step = (by, icon, text) => `<button type="button" data-link-step="${by}" data-at="${at}" title="${t(text)}" aria-label="${escapeHtml(`${this.owner.t(text)}: ${name}`)}" ${at + by < 0 || at + by >= this.links.length ? "disabled" : ""}><i class="bi bi-${icon}"></i></button>`;
      return `<div class="config-link"><span ${appNameMark(app)}>${escapeHtml(name)}</span>${step(-1, "arrow-up", "Move up")}${step(1, "arrow-down", "Move down")}<button type="button" data-link-remove data-at="${at}" title="${t("Remove")}" aria-label="${escapeHtml(`${this.owner.t("Remove")}: ${name}`)}"><i class="bi bi-x-lg"></i></button></div>`;
    }).join("");
    const free = (this.apps || []).filter(app => !this.links.some(link => link.appId === app.id)).sort((a, b) => String(a.name).localeCompare(String(b.name)));
    const add = this.unavailable ? `<p class="config-note" role="status">${t("The apps can't be listed right now.")}</p>`
      : `<label>${t("Add an app")}<select name="addLink" ${!this.apps || this.links.length >= QUICK_LINKS_MAX ? "disabled" : ""}><option value=""></option>${free.map(app => `<option value="${escapeHtml(app.id)}" ${appNameMark(app)}>${escapeHtml(appName(app, (text) => this.owner.t(text)))}</option>`).join("")}</select></label>`;
    this.box.innerHTML = `<legend>${t("Apps")}</legend>${rows}${add}`;
    if (!focus) return;
    const wanted = focus.add ? null : this.box.querySelector(`${focus.step ? `[data-link-step="${focus.step}"]` : "[data-link-remove]"}[data-at="${focus.at}"]:not(:disabled)`) || this.box.querySelector(`[data-link-remove][data-at="${focus.at}"]`);
    (wanted || this.box.querySelector("[name=addLink]"))?.focus();
  }

  /** The new links, or null when they are as before. */
  value() { return JSON.stringify(this.links.map(link => link.appId)) === this.before ? null : this.links; }
}
