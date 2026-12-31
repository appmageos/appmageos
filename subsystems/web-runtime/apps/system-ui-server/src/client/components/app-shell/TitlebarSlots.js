// The title bar standard for single-window, non-tabbed built-in apps.
//
// An app declares what it wants in its title bar in four slots (leading, title, center,
// trailing); every item is bound to a command the app already has (its command()), so a
// click runs the same code path as the UI Controller and the Assistant, and the catalogue lists it
// with no extra work. The shell owns everything about the window: the window buttons, drag,
// double-click to maximize, the right-click window menu, the drawer, and the overflow (⋯) menu.
//
//   titlebar: {
//     leading:  [item, ...]          navigation: back, Chats, a view switch (at most 3)
//     title:    { text, crumbs, menu } | false     plain text, never a button; part of the drag area; { name } instead of a text is shown as written
//     center:   item                  one search or one segmented switch (a switch may also lead)
//     trailing: [item, ...]          page actions, status badges, account (at most 3)
//   }
//   item: { id, kind, command, input, param, icon, label, priority, showLabel, mini,
//           hidden(), badge(), pressed(), value(), enabled(), avatar(), items, options, popover, ... }
//
// Collapse order while the items do not fit beside the drag reserve: labels (lowest priority
// first) → search becomes an icon that expands over the bar → the segmented switch becomes a menu
// → items move into ⋯ (lowest priority first; priority >= 90 never does) → the title shrinks
// (never below 120 px on desktop, 64 px on a phone). Spec: app-spec.md, "Title bar".

import { escapeHtml } from "../../core/Security.js";
const plainWords = (text) => String(text).trim().toLowerCase();

/**
 * The first value the app takes after a person's search is its form of their words: `item.shown`. Only a value that comes after
 * it is news for the box. `ended`: the command is over, so what the app holds now is its answer, also when nothing changed.
 */
function answeredWith(item, own, value, ended = false) {
  if (own.answered || own !== item.own || !(ended || value !== own.before || plainWords(value) === own.words)) return;
  own.answered = true;
  item.shown = value;
}

export const TITLEBAR_KINDS = Object.freeze(["button", "toggle", "search", "segmented", "menu", "account", "status"]);
export const TITLEBAR_LIMITS = Object.freeze({ leading: 3, center: 1, trailing: 3 });
/** Items at or above this priority stay in the bar down to phone width. */
export const KEEP_PRIORITY = 90;

/** Empty drag space the bar always keeps: max(96 px, 10%) on desktop/tablet, the 64 px title on a phone. */
export function dragReserve(width, size) {
  if (size === "phone") return 64;
  return Math.max(96, Math.round((Number(width) || 0) * 0.1));
}

/** The smallest a title may get when the bar is short of room. */
export function titleFloor(size) { return size === "phone" ? 64 : 120; }

const call = (value, fallback) => (typeof value === "function" ? value() : value ?? fallback);

/**
 * What a title-bar item sends to its command for one click. `input` is the item's fixed input (an
 * object, a bare value, or a function read at click time, e.g. the view a filter applies to); the
 * click adds its own part (`{[param]: value}` for a search, a segment or a toggle with `param`).
 * An item with `bare: true` drives a command whose input is a single value (a string or a boolean),
 * so it sends that value itself.
 */
export function titlebarPayload(item, input) {
  // A normalized search item keeps its <input> element in `input`; its declared input is `fixedInput`.
  const fixed = Object.hasOwn(item, "fixedInput") ? item.fixedInput : item.input;
  const base = typeof fixed === "function" ? fixed() : fixed;
  if (item.bare) {
    if (item.param && input && typeof input === "object" && Object.hasOwn(input, item.param)) return input[item.param];
    return input ?? base ?? {};
  }
  return { ...(base && typeof base === "object" ? base : {}), ...(input && typeof input === "object" ? input : {}) };
}

/**
 * Every click a person can make in a declared title bar, as { item, command, payload }: buttons,
 * toggles (with their next state), status items, a search with a sample query, each segment and
 * each menu or account row. Human-only items are listed with command null. App tests run each one
 * through the app's titlebarCommand and check that exactly that command ran (no bar-only path).
 */
export function titlebarClicks(spec, { query = "probe" } = {}) {
  const items = [...(spec.leading || []), ...(spec.center ? [spec.center] : []), ...(spec.trailing || []), ...(spec.title?.menu ? [{ id: "title-menu", kind: "menu", items: spec.title.menu }] : [])];
  const out = [];
  for (const item of items) {
    const id = String(item.id || item.command || item.kind);
    if (item.humanOnly) { out.push({ item: id, command: null, humanOnly: true }); continue; }
    if (item.kind === "search") out.push({ item: id, command: item.command, payload: titlebarPayload(item, { [item.param]: query }) });
    else if (item.kind === "segmented") for (const option of item.options) out.push({ item: `${id}=${option.value}`, command: item.command, payload: titlebarPayload(item, { [item.param]: option.value }) });
    else if (["menu", "account"].includes(item.kind)) {
      const rows = typeof item.items === "function" ? item.items() : item.items || [];
      for (const row of rows) if (row.command) out.push({ item: `${id}/${row.id || row.command}`, command: row.command, payload: titlebarPayload(row, undefined) });
    } else if (item.kind === "toggle" && item.param) out.push({ item: id, command: item.command, payload: titlebarPayload(item, { [item.param]: !(call(item.pressed, false) === true) }) });
    else out.push({ item: id, command: item.command, payload: titlebarPayload(item, undefined) });
  }
  return out;
}
const icon = (name) => (name ? `<i class="bi bi-${escapeHtml(String(name).replace(/[^a-z0-9-]/giu, ""))}" aria-hidden="true"></i>` : "");

/**
 * Places a menu as a dropdown anchored to its button, inside the window, at every width
 * (never a bottom sheet). Below the button and aligned with its start edge; it flips above
 * when there is more room there, shifts sideways to stay 8 px inside the window, and scrolls when
 * taller than the room it has. Returns where it went (for tests).
 */
export function placeMenu(menu, anchor, gap = 4, margin = 8) {
  // The window is the app's root (it fills the native window), clipped to the viewport.
  const frame = anchor.closest?.(".oas-root")?.getBoundingClientRect();
  const view = {
    left: Math.max(0, frame?.left ?? 0), top: Math.max(0, frame?.top ?? 0),
    right: Math.min(window.innerWidth, frame?.right ?? window.innerWidth), bottom: Math.min(window.innerHeight, frame?.bottom ?? window.innerHeight)
  };
  view.width = view.right - view.left;
  const box = anchor.getBoundingClientRect();
  const rtl = getComputedStyle(anchor).direction === "rtl";
  Object.assign(menu.style, { boxSizing: "border-box", position: "fixed", insetInlineStart: "auto", insetInlineEnd: "auto", insetBlockStart: "auto", insetBlockEnd: "auto", left: "0px", top: "0px", maxBlockSize: "", maxInlineSize: `${Math.max(0, view.width - 2 * margin)}px` });
  const width = Math.min(menu.offsetWidth, view.width - 2 * margin);
  const below = view.bottom - box.bottom - gap - margin;
  const above = box.top - view.top - gap - margin;
  const natural = menu.scrollHeight;
  const up = natural > below && above > below;
  const room = Math.max(0, up ? above : below);
  const height = Math.min(natural, room);
  let left = rtl ? box.right - width : box.left;
  left = Math.max(view.left + margin, Math.min(left, view.right - margin - width));
  const top = up ? box.top - gap - height : box.bottom + gap;
  Object.assign(menu.style, { left: `${Math.round(left)}px`, top: `${Math.round(top)}px`, maxBlockSize: `${Math.floor(room)}px` });
  menu.dataset.placement = up ? "above" : "below";
  return { left: Math.round(left), top: Math.round(top), width: Math.round(width), height: Math.round(height), placement: menu.dataset.placement };
}

export class AppTitlebar {
  get log() { return this._log || (this._log = new window.Logger(this.constructor.name)); }

  /**
   * @param {{ host: object, root: HTMLElement, chrome: HTMLElement, spacer: HTMLElement,
   *           trailingHost: HTMLElement, windowControls: HTMLElement, workspace: HTMLElement,
   *           config: object, appName: string, appIcon?: string }} options
   * host: the app shell; it gives t(), applicationContract, titlebarCommand(id, input) and log.
   */
  constructor({ host, root, chrome, spacer, trailingHost, windowControls, workspace, config, appName, appIcon }) {
    this.host = host;
    this.root = root;
    this.chrome = chrome;
    this.spacer = spacer;
    this.windowControls = windowControls;
    this.workspace = workspace;
    this.appName = appName || "";
    this.appIcon = appIcon || "";
    this.items = new Map();
    this.order = [];
    this.spec = this.normalize(config || {});
    this.root.setAttribute("data-titlebar", "");
    chrome.setAttribute("aria-label", this.t(this.appName));

    this.leadingHost = this.slot("leading");
    this.titleHost = this.el("div", "oas-tb-title-host");
    this.centerHost = this.slot("center");
    this.trailingHost = trailingHost;
    trailingHost.classList.add("oas-tb-slot", "oas-tb-trailing");
    this.moreWrap = this.el("div", "oas-tb-more-wrap");
    this.moreButton = this.el("button", "oas-tb-item oas-tb-more");
    this.moreButton.type = "button";
    this.moreButton.innerHTML = icon("three-dots");
    this.label(this.moreButton, "More");
    this.moreButton.setAttribute("aria-haspopup", "menu");
    this.moreButton.setAttribute("aria-expanded", "false");
    this.moreButton.addEventListener("click", (event) => { event.stopPropagation(); this.togglePopover(this.moreButton, () => this.overflowMenu()); });
    this.moreWrap.append(this.moreButton);

    spacer.classList.add("oas-tb-spacer");
    spacer.replaceChildren();
    // ≡ (and the phone drawer/back buttons AdaptiveLayout puts after it), leading, title, center,
    // the drag reserve, trailing, ⋯, then the window buttons: the tab order follows the DOM.
    // An app that shows no title of its own gets the shell's identity (icon and name) at the start,
    // only while it fits: it is the first thing dropped when space is tight.
    if (this.spec.title === false && this.appName) {
      this.identity = this.el("div", "oas-tb-identity");
      this.identity.setAttribute("aria-hidden", "true"); // the bar is already named after the app
      if (this.appIcon) {
        const image = this.el("img", "oas-tb-identity-icon");
        image.alt = "";
        image.decoding = "async";
        image.addEventListener("error", () => image.remove(), { once: true });
        image.src = `/assets/icons?name=${encodeURIComponent(this.appIcon)}`;
        this.identity.append(image);
      }
      this.identityName = this.el("span", "oas-tb-identity-name");
      this.identity.append(this.identityName);
      spacer.before(this.identity);
    }
    spacer.before(this.leadingHost, this.titleHost, this.centerHost);
    trailingHost.after(this.moreWrap);

    this.renderTitle();
    for (const slot of ["leading", "center", "trailing"]) for (const item of this.spec[slot]) this.renderItem(item);
    this.sync();

    this._onKey = (event) => this.onKey(event);
    document.addEventListener("keydown", this._onKey);
    this._onOutside = (event) => {
      if (!this.popover || this.popover.contains(event.target) || this.popoverAnchor?.contains(event.target)) return;
      this.closePopover(false);
    };
    document.addEventListener("pointerdown", this._onOutside, true);
    this._unsubscribe = host.applicationContract?.subscribe?.(() => this.sync()) || null;
    this.observer = typeof ResizeObserver === "function" ? new ResizeObserver(() => this.scheduleLayout()) : null;
    this.observer?.observe(chrome);
    this._onSize = () => this.scheduleLayout();
    root.addEventListener("os-adaptive-size", this._onSize);
    this.scheduleLayout();
  }

  t(text, vars) { try { return this.host.t ? this.host.t(text, vars) : text; } catch { return text; } }

  el(tag, className = "") {
    const node = document.createElement(tag);
    if (className) node.className = className;
    return node;
  }

  slot(name) { const node = this.el("div", `oas-tb-slot oas-tb-${name}`); node.dataset.tbSlot = name; return node; }

  /** Gives a control its translated name (aria-label and tooltip), kept when it shows only an icon or moves into ⋯. */
  label(node, text, hint = "") {
    node.setAttribute("data-i18n-aria-label", text);
    node.setAttribute("aria-label", this.t(text));
    node.title = hint ? `${this.t(text)} (${hint})` : this.t(text);
  }

  // ---- declaration -------------------------------------------------------------------------------------------------------------------

  normalize(config) {
    const contract = this.host.applicationContract;
    const fail = (message) => { throw Object.assign(new Error(`Title bar: ${message}`), { code: "INVALID_DEFINITION" }); };
    const out = { leading: [], center: [], trailing: [], title: config.title, mini: config.mini === true };
    for (const slot of ["leading", "center", "trailing"]) {
      const list = slot === "center" ? (config.center ? [config.center] : []) : (config[slot] || []);
      if (!Array.isArray(list)) fail(`${slot} must be a list`);
      if (list.length > TITLEBAR_LIMITS[slot]) fail(`${slot} holds at most ${TITLEBAR_LIMITS[slot]} item(s)`);
      for (const raw of list) {
        const item = { kind: "button", priority: 50, ...raw, slot, fixedInput: raw.input };
        if (!TITLEBAR_KINDS.includes(item.kind)) fail(`unknown kind ${item.kind}`);
        if (slot === "center" && !["search", "segmented"].includes(item.kind)) fail("center holds one search or one segmented switch");
        if (item.kind === "search" && slot !== "center") fail("search belongs in center");
        if (item.kind === "segmented" && slot === "trailing") fail("a segmented switch is navigation: leading or center");
        // Every item is a command the app already has, except a human approval gate (an
        // administrator unlock), which is never a command and stays the person's to press.
        // A menu may list its rows from live data (items as a function); each row's command is then checked when it is shown.
        const commands = [item.command, ...(typeof item.items === "function" ? [] : item.items || []).map((entry) => entry.command)].filter(Boolean);
        if (!item.command && !item.humanOnly && !["menu", "account"].includes(item.kind)) fail(`${item.id || item.kind} needs a command`);
        if (item.humanOnly && typeof item.onActivate !== "function") fail(`${item.id} is human-only and needs onActivate`);
        for (const id of commands) if (!contract?.commands?.get(id)) fail(`unknown command ${id}`);
        if (item.kind === "segmented" && (!item.param || !Array.isArray(item.options) || item.options.length < 2)) fail("a segmented switch needs param and at least two options");
        if (item.kind === "search" && !item.param) fail("search needs param");
        item.id = String(item.id || item.command || item.kind);
        if (this.items.has(item.id)) fail(`duplicate item ${item.id}`);
        item.priority = Number(item.priority) || 0;
        this.items.set(item.id, item);
        this.order.push(item);
        out[slot].push(item);
      }
    }
    return out;
  }

  // ---- rendering ---------------------------------------------------------------------------------------------------------------------

  renderTitle() {
    const title = this.spec.title;
    this.titleHost.replaceChildren();
    this.titleHost.hidden = title === false;
    if (title === false) return;
    this.titleText = this.el("span", "oas-tb-title");
    this.titleShown = null;
    this.titleText.dir = "auto"; // a name in another direction than the window is shortened at its end, not its beginning
    this.titleText.id = `oas-tb-title-${Math.random().toString(36).slice(2, 9)}`;
    this.titleHost.append(this.titleText);
    // The workspace is named by the title; the window title (document.title) still announces it.
    this.workspace?.setAttribute("aria-labelledby", this.titleText.id);
    if (Array.isArray(title?.menu) && title.menu.length) {
      const menu = this.el("button", "oas-tb-item oas-tb-title-menu");
      menu.type = "button";
      menu.innerHTML = icon("chevron-down");
      this.label(menu, title.menuLabel || "More actions");
      menu.setAttribute("aria-haspopup", "menu");
      menu.addEventListener("click", (event) => { event.stopPropagation(); this.togglePopover(menu, () => this.rows(title.menu)); });
      this.titleHost.append(menu);
    }
  }

  renderItem(item) {
    const host = item.slot === "leading" ? this.leadingHost : item.slot === "center" ? this.centerHost : this.trailingHost;
    const wrap = this.el("div", "oas-tb-cell");
    wrap.dataset.tbItem = item.id;
    wrap.dataset.tbKind = item.kind;
    if (item.mini) wrap.dataset.tbMini = "";
    item.wrap = wrap;
    if (item.kind === "search") this.renderSearch(item, wrap);
    else if (item.kind === "segmented") this.renderSegmented(item, wrap);
    else {
      const button = this.el("button", `oas-tb-item oas-tb-${item.kind}`);
      button.type = "button";
      button.innerHTML = `${item.kind === "account" ? '<span class="oas-tb-avatar" aria-hidden="true"></span>' : icon(item.icon)}<span class="oas-tb-label"></span><span class="oas-tb-badge" hidden></span>`;
      if (item.showLabel) wrap.dataset.tbShowLabel = "";
      if (item.mirror) button.classList.add("oas-tb-mirror"); // a direction icon (previous/next) that flips in RTL
      if (item.command) {
        button.dataset.command = item.command;
        if (item.input && typeof item.input !== "function") button.dataset.commandInput = JSON.stringify(item.input);
      }
      if (item.humanOnly) button.setAttribute("data-human-only", "");
      if (item.kind === "toggle") button.setAttribute("aria-pressed", "false");
      if (["menu", "account"].includes(item.kind)) { button.setAttribute("aria-haspopup", "menu"); button.setAttribute("aria-expanded", "false"); }
      button.addEventListener("click", (event) => { event.stopPropagation(); this.activate(item, button); });
      item.button = button;
      wrap.append(button);
    }
    host.append(wrap);
  }

  renderSearch(item, wrap) {
    const box = this.el("div", "oas-tb-search");
    box.setAttribute("role", "search");
    const input = this.el("input", "oas-tb-search-input");
    input.type = "search";
    input.dataset.command = item.command;
    input.dataset.commandParam = item.param;
    input.placeholder = this.t(item.placeholder || "Search");
    input.setAttribute("data-i18n-placeholder", item.placeholder || "Search");
    input.setAttribute("data-i18n-aria-label", item.label || item.placeholder || "Search");
    input.setAttribute("aria-label", this.t(item.label || item.placeholder || "Search"));
    input.setAttribute("aria-keyshortcuts", "Control+F");
    const back = this.el("button", "oas-tb-item oas-tb-search-close");
    back.type = "button";
    back.innerHTML = icon("chevron-left");
    this.label(back, "Close search");
    back.addEventListener("click", () => this.closeSearch(true));
    box.innerHTML = icon("search");
    box.prepend(back);
    box.append(input);
    if (item.shortcut) { const kbd = this.el("kbd", "oas-tb-kbd"); kbd.textContent = item.shortcut.replace("+", " "); kbd.setAttribute("aria-hidden", "true"); box.append(kbd); }
    const toggle = this.el("button", "oas-tb-item oas-tb-search-toggle");
    toggle.type = "button";
    toggle.innerHTML = icon("search");
    this.label(toggle, item.label || item.placeholder || "Search", item.shortcut);
    toggle.addEventListener("click", (event) => { event.stopPropagation(); this.openSearch(); });
    let timer;
    input.addEventListener("input", () => {
      clearTimeout(timer);
      item.pending = true;
      this.markSearch(item);
      timer = setTimeout(() => {
        item.pending = false;
        const held = () => String(call(item.value, "") ?? "");
        const own = item.own = { before: held(), words: plainWords(input.value), answered: false };
        item.sending = (item.sending || 0) + 1;
        const sent = this.run(item, { [item.param]: input.value });
        setTimeout(() => answeredWith(item, own, held()), 0);
        Promise.resolve(sent).finally(() => {
          answeredWith(item, own, held(), true);
          item.sending -= 1;
          // What came from elsewhere meanwhile is shown now.
          if (!item.sending) this.sync();
        });
      }, item.debounceMs ?? 250);
    });
    input.addEventListener("keydown", (event) => {
      if (event.key === "Escape" && this.root.hasAttribute("data-tb-search-open")) { event.preventDefault(); event.stopPropagation(); this.closeSearch(true); }
    });
    // Leaving an open search that holds no query closes it (focus moving to its own close button does not).
    input.addEventListener("blur", (event) => {
      if (box.contains(event.relatedTarget) || input.value.trim()) return;
      this.closeSearch(false);
    });
    if (item.minWidth) this.centerHost.style.setProperty("--oas-tb-search-min", `${Number(item.minWidth)}px`);
    if (item.maxWidth) this.centerHost.style.setProperty("--oas-tb-search-max", `${Number(item.maxWidth)}px`);
    item.input = input;
    item.toggle = toggle;
    wrap.append(box, toggle);
    this.searchItem = item;
  }

  renderSegmented(item, wrap) {
    const group = this.el("div", "oas-tb-segmented");
    group.setAttribute("role", "radiogroup");
    group.setAttribute("data-i18n-aria-label", item.label || "View");
    group.setAttribute("aria-label", this.t(item.label || "View"));
    item.segments = item.options.map((option) => {
      const button = this.el("button", "oas-tb-segment");
      button.type = "button";
      button.setAttribute("role", "radio");
      button.dataset.command = item.command;
      button.dataset.commandInput = JSON.stringify(titlebarPayload(item, { [item.param]: option.value }));
      button.dataset.value = option.value;
      button.innerHTML = `${icon(option.icon)}<span class="oas-tb-label"></span>`;
      button.querySelector(".oas-tb-label").textContent = this.t(option.label);
      button.querySelector(".oas-tb-label").setAttribute("data-i18n", option.label);
      this.label(button, option.label);
      button.addEventListener("click", (event) => { event.stopPropagation(); this.choose(item, option.value); });
      return button;
    });
    // not-a-text-field: the group holds buttons only
    group.addEventListener("keydown", (event) => {
      const keys = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 };
      if (!(event.key in keys)) return;
      event.preventDefault();
      const rtl = getComputedStyle(group).direction === "rtl" && event.key.startsWith("Arrow") && /Left|Right/u.test(event.key) ? -1 : 1;
      const at = item.segments.indexOf(document.activeElement);
      const next = item.segments[(at + keys[event.key] * rtl + item.segments.length) % item.segments.length];
      next.focus();
      this.choose(item, next.dataset.value);
    });
    group.append(...item.segments);
    const menu = this.el("button", "oas-tb-item oas-tb-segment-menu");
    menu.type = "button";
    menu.setAttribute("aria-haspopup", "menu");
    menu.setAttribute("aria-expanded", "false");
    menu.innerHTML = '<span class="oas-tb-segment-current"></span><i class="bi bi-chevron-down oas-tb-chevron" aria-hidden="true"></i>';
    menu.addEventListener("click", (event) => { event.stopPropagation(); this.togglePopover(menu, () => this.segmentRows(item)); });
    item.menuButton = menu;
    wrap.append(group, menu);
  }

  // ---- state -------------------------------------------------------------------------------------------------------------------------

  /** Re-reads every dynamic field (value, hidden, badge, pressed, label, enabled) from the app. */
  sync() {
    if (this.destroyed) return;
    let changed = false;
    if (this.identityName) {
      const name = this.t(this.appName);
      if (this.identityName.textContent !== name) { this.identityName.textContent = name; changed = true; }
    }
    if (this.titleText) {
      const title = this.spec.title || {};
      const crumbs = call(title.crumbs, null);
      // { name } is what a person called something (a conversation, a folder): shown as written, never translated,
      // and marked, so that a language change does not take it for one of our words. Of several parts each has its own element.
      const parts = (Array.isArray(crumbs) && crumbs.length ? crumbs : [call(title.text, this.appName) || this.appName])
        .map((part) => part?.name ? { text: String(part.name), written: true } : { text: this.t(String(part)), written: false });
      const shown = JSON.stringify(parts);
      if (this.titleShown !== shown) {
        this.titleShown = shown;
        const show = (node, { text, written }) => {
          node.textContent = text;
          if (written) node.setAttribute("data-i18n-skip", ""); else node.removeAttribute("data-i18n-skip");
          return node;
        };
        // One text sits in the title itself: an inner element would be wider than what the title shows of it.
        if (parts.length === 1) show(this.titleText, parts[0]);
        else {
          this.titleText.removeAttribute("data-i18n-skip");
          this.titleText.replaceChildren(...parts.flatMap((part, index) => index ? [" › ", show(this.el("span"), part)] : [show(this.el("span"), part)]));
        }
        changed = true;
      }
    }
    for (const item of this.order) {
      const hidden = call(item.hidden, false) === true;
      if (item.wrap.hidden !== hidden) { item.wrap.hidden = hidden; changed = true; }
      const definition = item.command ? this.host.applicationContract?.commands?.get(item.command) : null;
      const disabled = call(item.enabled, true) === false || definition?.enabled?.() === false;
      if (item.button) {
        const text = this.t(String(call(item.label, item.kind) || ""));
        const labelNode = item.button.querySelector(".oas-tb-label");
        if (labelNode.textContent !== text) { labelNode.textContent = text; changed = true; }
        this.label(item.button, String(call(item.label, item.kind) || ""), item.shortcut);
        if (item.kind === "toggle") item.button.setAttribute("aria-pressed", String(call(item.pressed, false) === true));
        if (item.icon && typeof item.icon === "function") item.button.querySelector("i.bi")?.setAttribute("class", `bi bi-${item.icon()}`);
        item.button.disabled = disabled;
        const badge = call(item.badge, null);
        const badgeNode = item.button.querySelector(".oas-tb-badge");
        const shown = badge !== null && badge !== undefined && badge !== 0 && badge !== "";
        if (badgeNode.hidden === shown) { badgeNode.hidden = !shown; changed = true; }
        if (shown && badgeNode.textContent !== String(badge)) { badgeNode.textContent = String(badge); badgeNode.classList.remove("oas-tb-badge-pop"); void badgeNode.offsetWidth; badgeNode.classList.add("oas-tb-badge-pop"); }
        if (item.kind === "account") this.syncAvatar(item);
      } else if (item.kind === "segmented") {
        const value = call(item.value, item.options[0].value);
        for (const segment of item.segments) {
          const on = segment.dataset.value === value;
          segment.setAttribute("aria-checked", String(on));
          segment.tabIndex = on ? 0 : -1;
          segment.disabled = disabled;
        }
        const option = item.options.find((entry) => entry.value === value) || item.options[0];
        const current = item.menuButton.querySelector(".oas-tb-segment-current");
        const html = `${icon(option.icon)}<span class="oas-tb-label">${this.escape(this.t(option.label))}</span>`;
        if (current.innerHTML !== html) { current.innerHTML = html; changed = true; }
        // This name is composed from two translated labels during each sync.
        const name = `${this.t(item.label || "View")}: ${this.t(option.label)}`;
        item.menuButton.setAttribute("aria-label", name);
        item.menuButton.title = name;
        item.menuButton.disabled = disabled;
      } else if (item.kind === "search") {
        this.syncSearch(item);
        item.input.disabled = disabled;
        item.toggle.disabled = disabled;
        this.markSearch(item);
      }
    }
    if (changed) this.scheduleLayout();
  }

  syncAvatar(item) {
    const avatar = call(item.avatar, null) || {};
    const node = item.button.querySelector(".oas-tb-avatar");
    const initials = String(avatar.initials || "").slice(0, 2).toUpperCase();
    const html = initials ? this.escape(initials) : icon(avatar.icon || "person-circle");
    if (node.innerHTML !== html) node.innerHTML = html;
    node.dataset.signedIn = String(Boolean(initials));
  }

  /**
   * While a person types here the box is theirs: what the app makes of their words ("Tea " becomes "tea") stays out of it.
   * A text that comes from elsewhere, as when the Assistant searches, is shown, also while the box has the focus.
   */
  syncSearch(item) {
    const value = String(call(item.value, "") ?? "");
    if (item.sending) answeredWith(item, item.own, value);
    else if (value.trim() === item.input.value.trim()) item.shown = value;
    const theirs = item.pending || (document.activeElement === item.input && (item.sending || value === item.shown));
    if (!theirs) {
      if (item.input.value !== value) item.input.value = value;
      item.shown = value;
    }
  }

  /** A collapsed search that still filters keeps a mark on its icon, and the icon names the query. */
  markSearch(item) {
    const query = item.input.value.trim();
    const name = this.t(item.label || item.placeholder || "Search");
    item.toggle.toggleAttribute("data-tb-query", Boolean(query));
    item.toggle.setAttribute("aria-label", query ? `${name}: ${query}` : name);
    item.toggle.title = query ? `${name}: ${query}` : item.shortcut ? `${name} (${item.shortcut})` : name;
  }

  escape(value) { return escapeHtml(value); }

  /** Changes declared fields at runtime: this.titlebar.update({ title: { text }, items: { "settings.apply": { hidden: !dirty } } }). */
  update({ title, items } = {}) {
    if (title !== undefined && this.spec.title !== false) this.spec.title = { ...(this.spec.title || {}), ...title };
    for (const [id, patch] of Object.entries(items || {})) {
      const item = this.items.get(id);
      if (!item) throw Object.assign(new Error(`Title bar: unknown item ${id}`), { code: "TARGET_NOT_FOUND" });
      for (const key of ["hidden", "badge", "pressed", "label", "value", "enabled", "avatar", "icon"]) if (key in patch) item[key] = patch[key];
    }
    this.sync();
  }

  /** The value a segmented switch or a search box shows now (what a person sees, for command verification). */
  shownValue(id) {
    const item = this.items.get(id);
    if (item?.kind === "segmented") return item.segments.find((segment) => segment.getAttribute("aria-checked") === "true")?.dataset.value ?? null;
    if (item?.kind === "search") return item.input.value;
    return null;
  }

  // ---- actions -----------------------------------------------------------------------------------------------------------------------

  run(item, input) {
    if (!item.command) return null;
    return Promise.resolve(this.host.titlebarCommand(item.command, titlebarPayload(item, input)))
      .catch((error) => { this.log.warn("Title bar command failed", { commandId: item.command, code: error?.code, message: error?.message }); return null; })
      .finally(() => this.sync());
  }

  choose(item, value) {
    if (call(item.value, null) === value) return null;
    for (const segment of item.segments) segment.setAttribute("aria-checked", String(segment.dataset.value === value));
    return this.run(item, { [item.param]: value });
  }

  async activate(item, anchor) {
    if (item.humanOnly) { this.closePopover(false); try { await item.onActivate(); } finally { this.sync(); } return; }
    if (["menu", "account"].includes(item.kind)) { this.togglePopover(anchor, () => this.rows(call(item.items, []), item)); return; }
    // A toggle with param sends the state it turns to: { [param]: !pressed }.
    if (item.kind === "toggle" && item.param) { this.closePopover(false); await this.run(item, { [item.param]: !(call(item.pressed, false) === true) }); return; }
    if (item.kind === "status" && typeof item.popover === "function") {
      const result = await this.run(item);
      this.togglePopover(anchor, () => { const body = this.el("div", "oas-tb-popover-body"); item.popover(body, result); return [body]; }, { force: true });
      return;
    }
    this.closePopover(false);
    await this.run(item);
  }

  openSearch() {
    if (!this.searchItem) return false;
    if (this.searchItem.wrap.dataset.tbCollapsed === "true") {
      this.closePopover(false);
      this.root.setAttribute("data-tb-search-open", "");
      this.chrome.style.setProperty("--oas-tb-window-controls", `${this.windowControls?.getBoundingClientRect?.().width || 0}px`);
    }
    this.searchItem.input.focus();
    this.searchItem.input.select?.();
    return true;
  }

  closeSearch(focusToggle) {
    if (!this.root.hasAttribute("data-tb-search-open")) return;
    this.root.removeAttribute("data-tb-search-open");
    if (this._layoutAfterSearch) { this._layoutAfterSearch = false; this.layout(); }
    // Focus goes back to the search's place in the bar as laid out now: its icon, ⋯ when the icon
    // itself does not fit, or the field when the bar has grown wide enough to show it.
    if (focusToggle && this.searchItem) {
      const wrap = this.searchItem.wrap;
      (wrap.dataset.tbOverflow === "true" ? this.moreButton : wrap.dataset.tbCollapsed === "true" ? this.searchItem.toggle : this.searchItem.input).focus();
    }
  }

  onKey(event) {
    if (this.destroyed || event.defaultPrevented) return;
    if (event.key === "F6" && !event.ctrlKey && !event.altKey && !event.metaKey) {
      event.preventDefault();
      if (this.chrome.contains(document.activeElement)) {
        const target = this.workspace.querySelector("button:not([disabled]), [href], input:not([disabled]), select, textarea, [tabindex]:not([tabindex='-1'])");
        if (target) target.focus(); else { this.workspace.tabIndex = -1; this.workspace.focus(); }
      } else {
        const controls = this.focusables();
        (controls.find((node) => node.closest(".oas-tb-slot, .oas-tb-title-host")) || controls[0])?.focus();
      }
      return;
    }
    if (this.searchItem && (event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === "f") {
      if (this.root.getAttribute("data-window-mode") === "mini" || this.searchItem.wrap.hidden) return;
      event.preventDefault();
      this.openSearch();
      return;
    }
    if (event.key === "Escape" && this.popover) { event.preventDefault(); this.closePopover(true); }
  }

  /** The title bar's own controls in tab order (window buttons are never tab stops). */
  focusables() {
    return [...this.chrome.querySelectorAll("button, input")].filter((node) => !node.disabled && node.tabIndex !== -1 && node.offsetParent !== null && !node.closest(".oas-window-controls, .oas-menu"));
  }

  // ---- popovers (menus, the queue, ⋯) --------------------------------------------------------------------------------------------------

  togglePopover(anchor, build, { force = false } = {}) {
    if (this.popover && this.popoverAnchor === anchor && !force) { this.closePopover(true); return; }
    this.closePopover(false);
    const menu = this.el("div", "oas-menu oas-tb-popover");
    menu.setAttribute("role", "menu");
    menu.append(...build());
    if (!menu.childElementCount) return;
    this.chrome.append(menu);
    placeMenu(menu, anchor);
    anchor.setAttribute("aria-expanded", "true");
    this.popover = menu;
    this.popoverAnchor = anchor;
    // not-a-text-field: the menu holds menu items only
    menu.addEventListener("keydown", (event) => {
      if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
      const rows = [...menu.querySelectorAll("[role^='menuitem']:not([disabled])")];
      if (!rows.length) return;
      event.preventDefault();
      const at = rows.indexOf(document.activeElement);
      const next = event.key === "Home" ? 0 : event.key === "End" ? rows.length - 1 : (at + (event.key === "ArrowDown" ? 1 : -1) + rows.length) % rows.length;
      rows[next].focus();
    });
    (menu.querySelector("[role^='menuitem'][aria-checked='true'], [role^='menuitem']:not([disabled])") || menu).focus?.({ preventScroll: true });
  }

  closePopover(focusAnchor) {
    if (!this.popover) return;
    this.popover.remove();
    this.popoverAnchor?.setAttribute("aria-expanded", "false");
    if (focusAnchor) this.popoverAnchor?.focus?.();
    this.popover = null;
    this.popoverAnchor = null;
  }

  row({ label, icon: iconName, hint = "", role = "menuitem", checked = null, disabled = false, command = null, input = null, onSelect }) {
    const row = this.el("button", "oas-menu-item oas-tb-row");
    row.type = "button";
    row.setAttribute("role", role);
    if (checked !== null) row.setAttribute("aria-checked", String(checked));
    if (command) { row.dataset.command = command; if (input !== null && input !== undefined) row.dataset.commandInput = JSON.stringify(input); }
    row.disabled = disabled;
    row.innerHTML = `${checked === true ? icon("check2") : icon(iconName)}<span class="oas-menu-label"></span><span class="oas-menu-hint"></span>`;
    row.querySelector(".oas-menu-label").textContent = label;
    row.querySelector(".oas-menu-hint").textContent = hint;
    row.addEventListener("click", (event) => { event.stopPropagation(); this.closePopover(false); onSelect?.(); });
    return row;
  }

  heading(text) { const node = this.el("div", "oas-tb-menu-heading"); node.textContent = text; return node; }

  /** Rows of a menu or account item: { command, input, label, icon, hint, hidden } each (or a heading/human-only onActivate). */
  rows(entries, owner = null) {
    const out = [];
    if (owner?.kind === "account") {
      const avatar = call(owner.avatar, null) || {};
      const head = this.el("div", "oas-tb-account-head");
      head.innerHTML = `<span class="oas-tb-avatar" data-signed-in="${Boolean(avatar.initials)}" aria-hidden="true">${avatar.initials ? this.escape(String(avatar.initials).slice(0, 2).toUpperCase()) : icon(avatar.icon || "person-circle")}</span><span><strong></strong><small></small></span>`;
      head.querySelector("strong").textContent = avatar.name || this.t("Not signed in"); head.querySelector("strong").toggleAttribute("data-i18n-skip", Boolean(avatar.name));
      head.querySelector("small").textContent = avatar.detail || this.t(String(call(owner.label, "Account")));
      out.push(head);
    }
    for (const entry of entries) {
      if (call(entry.hidden, false) === true) continue;
      if (entry.command && !this.host.applicationContract?.commands?.get(entry.command)) { this.log.warn("Title bar menu row names an unknown command", { commandId: entry.command }); continue; }
      if (entry.heading) { out.push(this.heading(this.t(entry.heading))); continue; }
      const radio = entry.checked !== undefined;
      const row = this.row({ label: this.t(String(call(entry.label, ""))), icon: call(entry.icon, null), hint: entry.hint || "", command: entry.command, input: entry.input,
        role: radio ? "menuitemradio" : "menuitem", checked: radio ? call(entry.checked, false) === true : null,
        onSelect: () => (typeof entry.onActivate === "function" ? Promise.resolve(entry.onActivate()).finally(() => this.sync()) : this.run(entry, entry.input)) });
      if (entry.humanOnly) row.setAttribute("data-human-only", "");
      out.push(row);
    }
    return out;
  }

  segmentRows(item) {
    const value = call(item.value, null);
    return item.options.map((option) => this.row({ label: this.t(option.label), icon: option.icon, role: "menuitemradio", checked: option.value === value,
      command: item.command, input: titlebarPayload(item, { [item.param]: option.value }), onSelect: () => this.choose(item, option.value) }));
  }

  /** ⋯: the items that did not fit, in bar order, then (on a phone) the shell's Window group. */
  overflowMenu() {
    const groups = [];
    const moved = this.order.filter((item) => item.wrap.dataset.tbOverflow === "true" && !item.wrap.hidden);
    if (moved.length) {
      const group = this.el("div", "oas-menu-group");
      for (const item of moved) {
        if (item.kind === "segmented") { group.append(this.heading(this.t(item.label || "View")), ...this.segmentRows(item)); continue; }
        if (item.kind === "search") { group.append(this.row({ label: this.t(item.label || item.placeholder || "Search"), icon: "search", hint: item.shortcut || "", onSelect: () => this.openSearch() })); continue; }
        if (["menu", "account"].includes(item.kind)) { group.append(...this.rows(call(item.items, []), item)); continue; }
        const badge = call(item.badge, null);
        const label = this.t(String(call(item.label, item.kind)));
        group.append(this.row({ label, icon: typeof item.icon === "function" ? item.icon() : item.icon, hint: badge ? String(badge) : item.shortcut || "",
          role: item.kind === "toggle" ? "menuitemcheckbox" : "menuitem", checked: item.kind === "toggle" ? call(item.pressed, false) === true : null,
          disabled: item.button?.disabled === true, command: item.command, input: item.input,
          onSelect: () => (item.kind === "status" && typeof item.popover === "function" ? this.activate(item, this.moreButton) : this.activate(item, item.button)) }));
      }
      groups.push(group);
    }
    if (this.root.getAttribute("data-os-size") === "phone") {
      const group = this.el("div", "oas-menu-group");
      group.append(this.heading(this.t("Window")));
      if (this.host.config?.mini) group.append(this.row({ label: this.t(this.host.windowMode === "mini" ? "Expand" : "Mini window"), icon: "pip", onSelect: () => this.host.setWindowMode?.(this.host.windowMode === "mini" ? "normal" : "mini") }));
      group.append(
        this.row({ label: this.t("Minimize"), icon: "dash-lg", onSelect: () => window.AppMageWindow?.control?.("minimize") }),
        this.row({ label: this.t(window.AppMageWindow?.isMaximized?.() ? "Restore" : "Maximize"), icon: "square", onSelect: () => window.AppMageWindow?.control?.("toggle-maximize") }));
      groups.push(group);
    }
    return groups;
  }

  // ---- layout and collapse ---------------------------------------------------------------------------------------------------------

  scheduleLayout() {
    if (this.popover && this.popoverAnchor?.isConnected) placeMenu(this.popover, this.popoverAnchor);
    if (this._layoutFrame || this.destroyed) return;
    const raf = typeof requestAnimationFrame === "function" ? requestAnimationFrame : (fn) => setTimeout(fn, 16);
    this._layoutFrame = raf(() => { this._layoutFrame = null; this.layout(); });
  }

  /**
   * Width the bar's in-flow children really need: their boxes, the gaps between them and the bar's
   * padding. A slot the browser has squeezed below its content (a search field at its minimum)
   * counts what spills out of it, so a squeezed slot never reads as fitting while it draws over its
   * neighbours (Settings' search ran under the administrator lock on a phone).
   * The title clips its own text (ellipsis), so it counts only its box.
   */
  needed() {
    const bar = getComputedStyle(this.chrome);
    let sum = (parseFloat(bar.paddingInlineStart) || 0) + (parseFloat(bar.paddingInlineEnd) || 0);
    let count = 0;
    for (const child of this.chrome.children) {
      const style = getComputedStyle(child);
      if (style.display === "none" || style.position === "absolute" || style.position === "fixed") continue;
      const width = child.getBoundingClientRect().width;
      // scrollWidth rounds up and clientWidth down at a fractional scale (WebKit, 1.058: three slots
      // each read 1 px over and a 1018 px Settings bar hid its search and lock), each by less than
      // 1 px, so up to 2 px is rounding, not content spilling out.
      const over = child.scrollWidth - child.clientWidth;
      const spill = child === this.titleHost || over <= 2 ? 0 : over;
      sum += width + spill + (parseFloat(style.marginInlineStart) || 0) + (parseFloat(style.marginInlineEnd) || 0);
      count += 1;
    }
    return sum + Math.max(0, count - 1) * (parseFloat(bar.columnGap) || 0);
  }

  /**
   * The bar's exact inner width. Not clientWidth: that is a whole number, rounded down at a fractional
   * scale, while needed() adds exact widths and the drag space fills the bar to its last fraction. A bar
   * of 1099.7 px then never read as fitting, whatever was taken out, and every control went into ⋯
   * (Contacts at 1100 px, LIVE-27).
   */
  room() {
    const bar = getComputedStyle(this.chrome);
    return this.chrome.getBoundingClientRect().width - (parseFloat(bar.borderInlineStartWidth) || 0) - (parseFloat(bar.borderInlineEndWidth) || 0);
  }

  fits() { return this.needed() <= this.room() + 0.5; }

  /** Lays the bar out from scratch at its current width and returns the collapse steps it took. */
  layout() {
    if (this.destroyed || !this.chrome.isConnected) return [];
    // The open search lies over the bar out of flow, so the bar cannot be measured as it will be once
    // it closes; it is laid out again then (items under it are hidden and cannot be used meanwhile).
    if (this.root.hasAttribute("data-tb-search-open")) { this._layoutAfterSearch = true; return this.steps || []; }
    const width = this.chrome.clientWidth;
    if (!width) return [];
    const size = this.root.getAttribute("data-os-size") || "desktop";
    const phone = size === "phone";
    const reserve = dragReserve(width, size);
    const hasTitle = this.spec.title !== false;
    this.chrome.style.setProperty("--oas-tb-reserve", `${phone && hasTitle ? 0 : reserve}px`);
    this.chrome.style.setProperty("--oas-tb-title-floor", `${titleFloor(size)}px`);
    // While items collapse the title keeps up to a quarter of the bar (its floor on a phone, where
    // it is the drag area); only after every other step does it shrink to its floor.
    const want = phone ? titleFloor(size) : Math.max(titleFloor(size), Math.round(width * 0.25));
    const natural = hasTitle ? Math.ceil(this.titleHost.scrollWidth) : 0;
    this.chrome.style.setProperty("--oas-tb-title-want", `${Math.max(titleFloor(size), Math.min(natural, want))}px`);
    this.root.setAttribute("data-tb-title-fit", "full");
    for (const item of this.order) {
      delete item.wrap.dataset.tbOverflow;
      delete item.wrap.dataset.tbCollapsed;
      item.wrap.dataset.tbLabel = item.showLabel || item.kind === "segmented" ? "on" : "off";
      for (const segment of item.segments || []) delete segment.dataset.tbLabel;
    }
    this.moreWrap.hidden = !phone;
    const steps = [];
    const visible = (item) => !item.wrap.hidden;
    // 0. The app's identity shows only when it costs nothing: every item fits at full size and the
    //    search keeps the width it has without it. It is the first thing to go.
    if (this.identity) {
      this.identity.hidden = true;
      const slack = this.spacer.getBoundingClientRect().width - (phone && hasTitle ? 0 : reserve);
      this.identity.hidden = false;
      const free = slack >= this.identity.getBoundingClientRect().width;
      this.identity.hidden = !free;
      if (!free) steps.push("identity");
    }
    // 1. Labels, lowest priority first; the selected segment keeps its label longest.
    const labelled = this.order.filter((item) => visible(item) && item.wrap.dataset.tbLabel === "on" && item.kind !== "segmented").sort((a, b) => a.priority - b.priority);
    for (const item of labelled) { if (this.fits()) break; item.wrap.dataset.tbLabel = "off"; steps.push(`label:${item.id}`); }
    for (const item of this.order.filter((entry) => entry.kind === "segmented" && visible(entry))) {
      if (this.fits()) break;
      for (const segment of item.segments) if (segment.getAttribute("aria-checked") !== "true") segment.dataset.tbLabel = "off";
      steps.push(`label:${item.id}`);
    }
    // 2. Search becomes an icon that expands over the bar.
    if (this.searchItem && visible(this.searchItem) && !this.fits()) { this.searchItem.wrap.dataset.tbCollapsed = "true"; steps.push("search"); }
    // 3. The segmented switch becomes a menu on its current value.
    for (const item of this.order.filter((entry) => entry.kind === "segmented" && visible(entry))) {
      if (this.fits()) break;
      item.wrap.dataset.tbCollapsed = "true";
      steps.push(`segmented:${item.id}`);
    }
    // 4. Items move into ⋯, lowest priority first (bar order kept inside ⋯).
    const movable = this.order.filter((item) => visible(item) && item.priority < KEEP_PRIORITY).sort((a, b) => a.priority - b.priority || this.order.indexOf(b) - this.order.indexOf(a));
    for (const item of movable) {
      if (this.fits()) break;
      if (this.moreWrap.hidden) { this.moreWrap.hidden = false; if (this.fits()) break; }
      item.wrap.dataset.tbOverflow = "true";
      steps.push(`overflow:${item.id}`);
    }
    // 5. The title shrinks (to its floor) and is never removed.
    this.root.setAttribute("data-tb-title-fit", "shrink");
    if (hasTitle && (steps.length || !this.fits())) steps.push("title");
    // 6. Narrower than any phone: nothing may draw over anything else, so even the items that
    //    normally stay move into ⋯ (lowest priority first) until the bar fits.
    const kept = this.order.filter((item) => visible(item) && item.wrap.dataset.tbOverflow !== "true").sort((a, b) => a.priority - b.priority || this.order.indexOf(b) - this.order.indexOf(a));
    for (const item of kept) {
      if (this.fits()) break;
      if (this.moreWrap.hidden) { this.moreWrap.hidden = false; if (this.fits()) break; }
      item.wrap.dataset.tbOverflow = "true";
      steps.push(`overflow:${item.id}`);
    }
    if (!this.searchItem || this.searchItem.wrap.dataset.tbCollapsed !== "true") this.closeSearch(false);
    // A late layout can move a focused search toggle into the overflow menu.
    // Move focus before the browser blurs the newly hidden control.
    if (this.searchItem && document.activeElement === this.searchItem.toggle) {
      if (this.searchItem.wrap.dataset.tbOverflow === "true") this.moreButton.focus();
      else if (this.searchItem.wrap.dataset.tbCollapsed !== "true") this.searchItem.input.focus();
    }
    this.steps = steps;
    this.root.dispatchEvent(new CustomEvent("os-titlebar-layout", { detail: { steps, width, size, reserve } }));
    return steps;
  }

  destroy() {
    this.destroyed = true;
    this.closePopover(false);
    this.observer?.disconnect();
    this._unsubscribe?.();
    document.removeEventListener("keydown", this._onKey);
    document.removeEventListener("pointerdown", this._onOutside, true);
    this.root.removeEventListener("os-adaptive-size", this._onSize);
  }
}

// Styles join the shell's only for an app that declares a title bar (OsAppShellBase), so every
// other app keeps today's bar exactly. Sizes come from the kit: --os-ctrl-sm (32 px) on desktop,
// --os-ctrl-lg (44 px) on a phone.
export const TITLEBAR_STYLES = `
  .oas-root[data-titlebar] .oas-chrome { position: relative; min-block-size: var(--os-ctrl-sm, 32px); align-items: center; gap: 2px; padding-inline-end: 0; }
  .oas-root[data-titlebar] .oas-menu-button { inline-size: 26px; block-size: 26px; }
  .oas-root[data-titlebar] .otc-button { inline-size: 30px; min-block-size: var(--os-ctrl-sm, 32px); }
  .oas-root[data-titlebar] .oas-window-controls { align-self: stretch; margin-inline-start: 0; flex: 0 0 auto; }
  .oas-root[data-titlebar] .oas-menu-wrap { flex: 0 0 auto; }
  .oas-root[data-titlebar] .oas-drag-surface { display: flex; }
  /* Slots and items never shrink below their content (only the title, the search field and the
     drag space do), so a bar that does not fit overflows measurably and collapses, instead of one
     control being squeezed under its neighbour. */
  .oas-tb-slot { display: flex; align-items: center; gap: 2px; flex: 0 0 auto; }
  .oas-tb-slot:empty { display: none; }
  .oas-tb-center { flex: 0 1 auto; padding-inline: var(--os-space-2, 8px); }
  .oas-root[data-titlebar] .oas-actions-host { margin-inline-start: 0; }
  .oas-root[data-titlebar] .oas-tb-spacer { flex: 1 0 var(--oas-tb-reserve, 96px); min-inline-size: var(--oas-tb-reserve, 96px); align-self: stretch; }
  .oas-tb-cell { display: flex; align-items: center; flex: 0 0 auto; }
  .oas-tb-cell[hidden], .oas-tb-cell[data-tb-overflow="true"] { display: none; }
  /* The title is plain text: never a button, part of the drag area (pointer events pass to the bar). */
  .oas-tb-title-host { display: flex; align-items: center; gap: 2px; flex: 0 1 auto; min-inline-size: var(--oas-tb-title-floor, 120px); padding-inline: var(--os-space-2, 8px); overflow: hidden; }
  .oas-tb-title-host[hidden] { display: none; }
  .oas-root[data-tb-title-fit="full"] .oas-tb-title-host { min-inline-size: var(--oas-tb-title-want, 120px); }
  .oas-tb-identity { display: flex; align-items: center; gap: 6px; flex: 0 0 auto; padding-inline: 4px 10px; pointer-events: none; user-select: none; -webkit-user-select: none; }
  .oas-tb-identity[hidden] { display: none; }
  .oas-tb-identity-icon { inline-size: 18px; block-size: 18px; object-fit: contain; }
  .oas-tb-identity-name { white-space: nowrap; font-size: var(--os-text-sm); font-weight: var(--os-font-heading-weight, 600); color: var(--os-text-primary, var(--bs-body-color)); }
  .oas-tb-title { min-inline-size: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; pointer-events: none; font-size: var(--os-text-sm); font-weight: var(--os-font-heading-weight, 600); color: var(--os-text-primary, var(--bs-body-color)); }
  .oas-tb-item { position: relative; display: inline-flex; align-items: center; justify-content: center; gap: 6px; min-inline-size: 26px; block-size: 26px; padding-inline: 6px; border: 0; border-radius: var(--os-radius-sm); color: var(--os-text-primary, var(--bs-body-color)); background: transparent; font: inherit; font-size: var(--os-text-sm); white-space: nowrap; cursor: pointer; -webkit-app-region: no-drag; transition: background var(--os-t-fast), color var(--os-t-fast), transform var(--os-t-fast), box-shadow var(--os-t-fast); }
  .oas-tb-item i { font-size: var(--os-text-sm); transition: transform var(--os-t-fast); }
  @media (hover: hover) { .oas-tb-item:hover:not(:disabled) { background: var(--os-hover-bg); } .oas-tb-item:hover:not(:disabled) i { transform: scale(1.08); } .oas-tb-mirror:dir(rtl):hover:not(:disabled) i { transform: scale(-1.08, 1.08); } }
  .oas-tb-item:active:not(:disabled) { transform: scale(.94); }
  .oas-tb-item:focus-visible, .oas-tb-segment:focus-visible { outline: 2px solid var(--os-accent, var(--bs-primary)); outline-offset: -2px; }
  .oas-tb-item:disabled { opacity: .45; cursor: not-allowed; }
  .oas-tb-item[aria-pressed="true"], .oas-tb-item[aria-expanded="true"] { background: var(--os-active-bg); color: var(--os-active-color, var(--os-accent)); }
  .oas-tb-cell[data-tb-label="off"] .oas-tb-item > .oas-tb-label { display: none; }
  .oas-tb-badge { min-inline-size: 16px; block-size: 16px; padding-inline: 4px; display: inline-grid; place-items: center; border-radius: var(--os-radius-pill); background: var(--os-accent, var(--bs-primary)); color: var(--os-on-color); font-size: var(--os-text-2xs); font-weight: 700; line-height: 1; }
  .oas-tb-badge[hidden] { display: none; }
  .oas-tb-badge-pop { animation: oas-tb-pop var(--os-motion-duration-base, 200ms) var(--os-motion-easing-standard); }
  @keyframes oas-tb-pop { from { transform: scale(.4); opacity: 0; } to { transform: none; opacity: 1; } }
  .oas-tb-avatar { inline-size: 22px; block-size: 22px; display: inline-grid; place-items: center; border-radius: var(--os-radius-pill); background: var(--os-surface-3, var(--bs-tertiary-bg)); color: var(--os-text-secondary); font-size: var(--os-text-2xs); font-weight: 700; letter-spacing: .02em; overflow: hidden; }
  .oas-tb-avatar[data-signed-in="true"] { background: var(--os-accent, var(--bs-primary)); color: var(--os-on-color); }
  .oas-tb-account { padding-inline: 2px; }
  /* Segmented switch: a track with the selected view raised. */
  .oas-tb-segmented { display: inline-flex; align-items: center; gap: 2px; padding: 2px; border-radius: var(--os-radius-md); background: var(--os-surface-2, var(--bs-tertiary-bg)); -webkit-app-region: no-drag; }
  .oas-tb-segment { display: inline-flex; align-items: center; gap: 6px; block-size: 22px; padding-inline: 10px; border: 0; border-radius: var(--os-radius-sm); background: transparent; color: var(--os-text-secondary, var(--bs-secondary-color)); font: inherit; font-size: var(--os-text-sm); white-space: nowrap; cursor: pointer; transition: background var(--os-t-fast), color var(--os-t-fast), box-shadow var(--os-t-fast), transform var(--os-t-fast); }
  .oas-tb-segment i { font-size: var(--os-text-sm); }
  @media (hover: hover) { .oas-tb-segment:hover:not([aria-checked="true"]) { background: var(--os-hover-bg); color: var(--os-text-primary); } }
  .oas-tb-segment:active { transform: scale(.96); }
  .oas-tb-segment[aria-checked="true"] { background: var(--os-surface-0, var(--bs-body-bg)); color: var(--os-text-primary, var(--bs-body-color)); font-weight: 600; box-shadow: var(--os-shadow-sm); }
  .oas-tb-segment[aria-checked="true"] i { color: var(--os-accent, var(--bs-primary)); }
  .oas-tb-segment[data-tb-label="off"] .oas-tb-label { display: none; }
  .oas-tb-segment-menu { display: none; font-weight: 600; }
  .oas-tb-segment-current { display: inline-flex; align-items: center; gap: 6px; }
  .oas-tb-segment-current i { color: var(--os-accent, var(--bs-primary)); }
  .oas-tb-chevron { font-size: var(--os-text-2xs) !important; opacity: .7; }
  .oas-tb-cell[data-tb-collapsed="true"] .oas-tb-segmented { display: none; }
  .oas-tb-cell[data-tb-collapsed="true"] .oas-tb-segment-menu { display: inline-flex; }
  /* Search: a field that narrows, then an icon that opens it over the whole bar. */
  /* The search field narrows from its max to its min with the bar; the centre slot holds those sizes. */
  .oas-tb-center:has(> .oas-tb-cell[data-tb-kind="search"]:not([hidden], [data-tb-collapsed="true"], [data-tb-overflow="true"])) { box-sizing: border-box; flex: 0 1 calc(var(--oas-tb-search-max, 320px) + 2 * var(--os-space-2, 8px)); min-inline-size: calc(var(--oas-tb-search-min, 160px) + 2 * var(--os-space-2, 8px)); }
  .oas-tb-search { display: flex; align-items: center; gap: 6px; box-sizing: border-box; inline-size: 100%; min-inline-size: 0; flex: 1 1 auto; block-size: 26px; padding-inline: 8px; border: var(--os-border-width, 1px) solid transparent; border-radius: var(--os-radius-md); background: var(--os-surface-2, var(--bs-tertiary-bg)); color: var(--os-text-secondary); -webkit-app-region: no-drag; transition: border-color var(--os-t-fast), outline-color var(--os-t-fast), background var(--os-t-fast); }
  .oas-tb-cell[data-tb-kind="search"]:not([data-tb-collapsed="true"]) { flex: 1 1 auto; min-inline-size: 0; }
  @media (hover: hover) { .oas-tb-search:hover { background: var(--os-surface-3, var(--bs-tertiary-bg)); } }
  .oas-tb-search:focus-within { border-color: var(--os-accent, var(--bs-primary)); outline: 2px solid color-mix(in srgb, var(--os-accent, var(--bs-primary)) 30%, transparent); background: var(--os-surface-0, var(--bs-body-bg)); }
  .oas-tb-search > i { font-size: var(--os-text-sm); }
  .oas-tb-search-input:focus, .oas-tb-search-input:focus-visible { outline: none !important; outline-offset: 0 !important; box-shadow: none !important; } /* the pill shows focus (:focus-within), like .desktop-search-input */
  .oas-tb-search-input { flex: 1 1 0; inline-size: 0; min-inline-size: 0; block-size: 100%; border: 0; outline: 0; background: transparent; color: var(--os-text-primary, var(--bs-body-color)); font: inherit; font-size: var(--os-text-sm); }
  .oas-tb-kbd { flex: 0 0 auto; padding: 0 5px; border-radius: var(--os-radius-xs, 4px); background: var(--os-surface-3, var(--bs-tertiary-bg)); color: var(--os-text-muted, var(--bs-secondary-color)); font: inherit; font-size: var(--os-text-2xs); }
  .oas-tb-search:focus-within .oas-tb-kbd { display: none; }
  .oas-tb-search-toggle, .oas-tb-search-close { display: none; }
  .oas-tb-cell[data-tb-collapsed="true"] .oas-tb-search { display: none; }
  .oas-tb-cell[data-tb-collapsed="true"] .oas-tb-search-toggle { display: inline-flex; }
  /* A collapsed search that still filters: a dot on its icon. */
  .oas-tb-search-toggle[data-tb-query]::after { content: ""; position: absolute; inset-block-start: 4px; inset-inline-end: 4px; inline-size: 7px; block-size: 7px; border-radius: var(--os-radius-pill, 999px); background: var(--os-accent, var(--bs-primary)); box-shadow: 0 0 0 2px var(--os-surface-1, var(--bs-body-bg)); animation: oas-tb-pop var(--os-motion-duration-base, 200ms) var(--os-motion-easing-standard); }
  .oas-tb-search-toggle[data-tb-query] { color: var(--os-active-color, var(--os-accent)); }
  /* Open: the field covers the bar from its start to the window buttons (Close stays reachable);
     what it covers is hidden, not drawn through it. */
  .oas-root[data-tb-search-open] .oas-chrome > :not(.oas-tb-center, .oas-window-controls) { visibility: hidden; }
  .oas-root[data-tb-search-open] .oas-tb-search-toggle { visibility: hidden; }
  /* Opened from ⋯ (the icon itself did not fit): the field still opens over the bar. */
  .oas-root[data-tb-search-open] .oas-tb-cell[data-tb-kind="search"][data-tb-overflow="true"] { display: flex; }
  .oas-root[data-tb-search-open] .oas-tb-cell[data-tb-overflow="true"] .oas-tb-search-toggle { display: none; }
  .oas-root[data-tb-search-open] .oas-tb-cell[data-tb-kind="search"] .oas-tb-search { display: flex; position: absolute; z-index: 2; inset-block: 3px; inset-inline-start: 4px; inset-inline-end: calc(var(--oas-tb-window-controls, 0px) + 4px); inline-size: auto; min-inline-size: 0; block-size: auto; padding-inline-start: 2px; background: var(--os-surface-0, var(--bs-body-bg)); transform-origin: center; animation: oas-tb-search-in var(--os-motion-duration-base, 200ms) var(--os-motion-easing-decelerate, var(--os-motion-easing-standard)); }
  .oas-root[data-tb-search-open] .oas-tb-search-close { display: inline-flex; min-inline-size: 24px; block-size: 24px; flex: 0 0 auto; }
  .oas-tb-search-close:dir(rtl) i, .oas-tb-mirror:dir(rtl) i { transform: scaleX(-1); }
  @keyframes oas-tb-search-in { from { opacity: 0; transform: scaleX(.92); } to { opacity: 1; transform: none; } }
  /* Popovers (⋯, menus, the account, a status item's panel) reuse the app menu's look. */
  .oas-tb-more-wrap { display: flex; align-items: center; flex: 0 0 auto; }
  .oas-tb-more-wrap[hidden] { display: none; }
  .oas-tb-popover { position: fixed; min-inline-size: min(240px, calc(100vw - 16px)); overflow: auto; overscroll-behavior: contain; animation: oas-tb-menu-in var(--os-motion-duration-fast, 120ms) var(--os-motion-easing-standard); transform-origin: top; }
  @keyframes oas-tb-menu-in { from { opacity: 0; transform: translateY(-4px); } to { opacity: 1; transform: none; } }
  .oas-tb-row[role="menuitemradio"][aria-checked="true"], .oas-tb-row[role="menuitemcheckbox"][aria-checked="true"] { color: var(--os-active-color, var(--os-accent)); font-weight: 600; }
  .oas-tb-menu-heading { padding: 6px 9px 2px; color: var(--os-text-muted, var(--bs-secondary-color)); font-size: var(--os-text-2xs); font-weight: 700; text-transform: uppercase; letter-spacing: .06em; }
  .oas-tb-account-head { display: flex; align-items: center; gap: 10px; padding: 8px 9px 10px; margin-block-end: 4px; border-block-end: var(--os-border-width, 1px) solid var(--os-border-color, var(--bs-border-color-translucent)); }
  .oas-tb-account-head .oas-tb-avatar { inline-size: 32px; block-size: 32px; font-size: var(--os-text-xs); }
  .oas-tb-account-head strong { display: block; font-size: var(--os-text-sm); }
  .oas-tb-account-head small { display: block; color: var(--os-text-secondary); font-size: var(--os-text-xs); }
  .oas-tb-popover[data-placement="above"] { transform-origin: bottom; }
  /* The shell's ≡ menu is a dropdown under its button too in a title-bar app, never a bottom sheet. */
  @media (max-width: 575.98px) { .oas-root[data-titlebar] .oas-menu:not(.oas-tb-popover) { position: absolute; inset: calc(100% + 2px) auto auto 4px; max-inline-size: calc(100vw - 16px); max-block-size: calc(100dvh - 64px); border-radius: var(--os-radius-md); } }
  .oas-tb-popover-body { display: flex; flex-direction: column; gap: 8px; padding: 4px; }
  /* Mini mode: app items are hidden unless they ask to stay (mini: true); the drag strip is unchanged. */
  .oas-root[data-window-mode="mini"] .oas-tb-cell:not([data-tb-mini]), .oas-root[data-window-mode="mini"] .oas-tb-more-wrap, .oas-root[data-window-mode="mini"] .oas-tb-identity, .oas-root[data-window-mode="mini"] .oas-tb-title-host .oas-tb-item { display: none; }
  /* Phone: a 44 px bar, 40 px targets, the title is the drag area (64 px at least), and
     minimize/maximize/Mini move into ⋯ (its Window group); Close stays visible. */
  .oas-root[data-titlebar][data-os-size="phone"]:not([data-window-mode="mini"]) .oas-chrome { min-block-size: var(--os-ctrl-lg, 44px); }
  .oas-root[data-titlebar][data-os-size="phone"] .oas-tb-item, .oas-root[data-titlebar][data-os-size="phone"] .oas-menu-button { min-inline-size: 40px; block-size: 40px; }
  .oas-root[data-titlebar][data-os-size="phone"] .oas-tb-segment { block-size: 36px; }
  .oas-root[data-titlebar][data-os-size="phone"] .oas-tb-search { block-size: 36px; }
  .oas-root[data-titlebar][data-os-size="phone"][data-tb-search-open] .oas-tb-cell[data-tb-kind="search"] .oas-tb-search { inset-block: 2px; }
  .oas-root[data-titlebar][data-os-size="phone"][data-tb-search-open] .oas-tb-search-close { min-inline-size: 40px; block-size: 36px; }
  .oas-root[data-titlebar][data-os-size="phone"] .oas-tb-title-host { padding-inline: var(--os-space-1, 4px); }
  .oas-root[data-titlebar][data-os-size="phone"]:not([data-window-mode="mini"]) .otc-button:is([data-action="minimize"], [data-action="toggle-maximize"]),
  .oas-root[data-titlebar][data-os-size="phone"]:not([data-window-mode="mini"]) .oas-mini-button { display: none !important; }
  .oas-root[data-titlebar][data-os-size="phone"] .otc-close { inline-size: 44px; min-block-size: var(--os-ctrl-lg, 44px); }
  @media (prefers-reduced-motion: reduce) { .oas-tb-item, .oas-tb-item i, .oas-tb-segment, .oas-tb-search { transition: none; } .oas-tb-badge-pop, .oas-tb-popover, .oas-root[data-tb-search-open] .oas-tb-search, .oas-tb-search-toggle[data-tb-query]::after { animation: none; } }
`;
