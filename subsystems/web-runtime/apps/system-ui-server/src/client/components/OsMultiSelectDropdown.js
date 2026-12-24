import { escapeHtml } from "../core/Security.js";
/**
 * AppMageOS adaptation of AppBuilder's MultiSelectDropdown.
 * Source: the AppBuilder framework's MultiSelectDropdown client component.
 *
 * Kept DOM-only so it can enhance ordinary forms without creating a second
 * component lifecycle. Values are mirrored into the original select, keeping
 * FormData, validation, and existing storage RPC contracts unchanged.
 */
export class OsMultiSelectDropdown {
  constructor(select, config = {}) {
    this.select = select;
    this.config = config;
    this.options = Array.from(select.options).map(option => ({ value:option.value, label:option.textContent || option.value }));
    this.selected = new Set(Array.from(select.selectedOptions).map(option => option.value));
    this.open = false;
    this.onOutside = event => { if (!this.root.contains(event.target)) this.close(); };
  }

  mount() {
    this.root = document.createElement("div");
    this.root.className = "os-msd";
    this.root.innerHTML = `
      <button class="settings-btn os-msd-trigger" type="button" aria-haspopup="listbox" aria-expanded="false">
        <i class="bi bi-people" aria-hidden="true"></i><span></span><i class="bi bi-chevron-down os-msd-caret" aria-hidden="true"></i>
      </button>
      <div class="os-msd-panel" role="listbox" aria-multiselectable="true" hidden>
        <label class="os-msd-search-wrap"><i class="bi bi-search" aria-hidden="true"></i><input class="os-msd-search" type="search" autocomplete="off" placeholder="${escapeHtml(this.config.searchPlaceholder || "Search…")}"></label>
        <div class="os-msd-list"></div>
        <div class="os-msd-footer"><button type="button" data-action="all" data-i18n="Select all">Select all</button><button type="button" data-action="none" data-i18n="Clear">Clear</button></div>
      </div>`;
    this.select.hidden = true;
    this.select.after(this.root);
    this.trigger = this.root.querySelector(".os-msd-trigger");
    this.panel = this.root.querySelector(".os-msd-panel");
    this.search = this.root.querySelector(".os-msd-search");
    this.trigger.addEventListener("click", event => { event.stopPropagation(); this.open ? this.close() : this.show(); });
    this.search.addEventListener("input", () => this.renderList(this.search.value));
    this.root.querySelector('[data-action="all"]').addEventListener("click", () => this.setSelected(this.options.map(option => option.value), true));
    this.root.querySelector('[data-action="none"]').addEventListener("click", () => this.setSelected([], true));
    this.renderList(); this.updateLabel();
    return this;
  }

  renderList(query = "") {
    const list = this.root.querySelector(".os-msd-list");
    list.replaceChildren();
    const normalized = query.trim().toLocaleLowerCase();
    for (const option of this.options.filter(item => !normalized || item.label.toLocaleLowerCase().includes(normalized))) {
      const item = document.createElement("button");
      item.type = "button"; item.className = "os-msd-item"; item.setAttribute("role", "option");
      item.setAttribute("aria-selected", String(this.selected.has(option.value)));
      const icon = document.createElement("i"); icon.className = `bi ${this.selected.has(option.value) ? "bi-check-square-fill" : "bi-square"}`;
      const label = document.createElement("span"); label.textContent = option.label;
      item.append(icon, label);
      item.addEventListener("click", event => { event.stopPropagation(); const values = new Set(this.selected); values.has(option.value) ? values.delete(option.value) : values.add(option.value); this.setSelected([...values], true); });
      list.appendChild(item);
    }
    if (!list.childElementCount) { const empty=document.createElement("p"); empty.className="os-msd-empty"; empty.textContent=(globalThis.translationManager?.t("No matching entries") ?? "No matching entries"); list.appendChild(empty); }
  }

  setSelected(values, emit = false) {
    this.selected = new Set(values);
    for (const option of this.select.options) option.selected = this.selected.has(option.value);
    this.renderList(this.search.value); this.updateLabel();
    if (emit) this.select.dispatchEvent(new Event("change", { bubbles:true }));
  }

  updateLabel() { this.trigger.querySelector("span").textContent = this.selected.size ? `${this.selected.size} selected` : (this.config.placeholder || "Choose…"); }
  show() { this.open=true; this.panel.hidden=false; this.trigger.setAttribute("aria-expanded","true"); queueMicrotask(()=>this.search.focus()); setTimeout(()=>document.addEventListener("pointerdown",this.onOutside),0); }
  close() { if(!this.open)return; this.open=false; this.panel.hidden=true; this.trigger.setAttribute("aria-expanded","false"); document.removeEventListener("pointerdown",this.onOutside); }
  destroy() { this.close(); this.root?.remove(); this.select.hidden=false; }
}
