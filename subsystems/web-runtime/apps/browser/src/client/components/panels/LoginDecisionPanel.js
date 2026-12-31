/**
 * Saved-login bubbles (save, update, choose, unlock, error, manage, remove).
 * Account labels only: no password value ever reaches this panel, and the
 * password row is a fixed run of dots that does not reveal its length.
 * Trusted gestures go through the non-agent interaction channel
 * (host.interact); synthetic clicks and stale renders are ignored.
 * Escape is handled by the overlay host (dismissOnEscape), which closes the
 * surface and so dismisses the prompt.
 */
const ICON = {
  key: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="7.5" cy="15.5" r="4.5"/><path d="m10.7 12.3 9.3-9.3M16 7l3 3M14 9l2 2"/></svg>',
  user: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="8" r="4"/><path d="M4 21a8 8 0 0 1 16 0"/></svg>',
  lock: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="11" width="16" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/></svg>',
  alert: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M12 7v6M12 16.5v.01"/></svg>',
  close: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M6 6l12 12M18 6 6 18"/></svg>',
  trash: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3"/></svg>',
  chevron: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m9 6 6 6-6 6"/></svg>',
  disclosure: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m6 9 6 6 6-6"/></svg>',
  spark: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3v4M12 17v4M3 12h4M17 12h4M6 6l2.5 2.5M15.5 15.5 18 18M6 18l2.5-2.5M15.5 8.5 18 6"/></svg>'
};
const MASK = "•".repeat(10);
const OUTCOME = { filled: "Filled", generated: "Saved", failed: "Failed", denied: "Declined", cancelled: "Cancelled" };
let sequence = 0;
const hostOf = origin => { try { return new URL(origin).host || String(origin || ""); } catch { return String(origin || ""); } };

export class LoginDecisionPanel {
  constructor(host) { this.host = host; }

  /** host.t with placeholders; a host whose t ignores replacements still gets them filled. */
  text(key, values = null) {
    const out = String(this.host.t(key, values) ?? key);
    return values ? out.replace(/\{\{?(\w+)\}?\}/g, (match, name) => name in values ? String(values[name]) : match) : out;
  }

  icon(name, className = "obtp-login-icon") {
    const node = this.host.el("span", className);
    node.setAttribute("aria-hidden", "true");
    node.innerHTML = ICON[name];
    return node;
  }

  /** Site identity: favicon when supplied, else a letter tile from the host name. */
  siteTile(origin, favicon) {
    const tile = this.host.el("span", "obtp-login-tile");
    tile.setAttribute("aria-hidden", "true");
    if (typeof favicon === "string" && /^(data:image\/|https?:)/.test(favicon)) {
      const img = this.host.el("img", "obtp-login-favicon");
      img.setAttribute("src", favicon);
      img.setAttribute("alt", "");
      tile.append(img);
    } else {
      let name = "";
      try { name = new URL(origin).hostname.replace(/^www\./, ""); } catch { name = String(origin || ""); }
      tile.textContent = (name.match(/[\p{L}\p{N}]/u)?.[0] || "?").toUpperCase();
    }
    return tile;
  }

  avatar(username) {
    const tile = this.host.el("span", "obtp-login-avatar", (String(username || "").match(/[\p{L}\p{N}]/u)?.[0] || "").toUpperCase());
    tile.setAttribute("aria-hidden", "true");
    if (!tile.textContent) tile.append(this.icon("user"));
    return tile;
  }

  relative(ms) {
    const seconds = (Number(ms) - Date.now()) / 1000;
    const steps = [["second", 60], ["minute", 60], ["hour", 24], ["day", 7], ["week", 4.35], ["month", 12], ["year", Infinity]];
    let value = seconds;
    for (const [unit, size] of steps) {
      if (Math.abs(value) < size) {
        try {
          return new Intl.RelativeTimeFormat(globalThis.document?.documentElement?.lang || undefined, { numeric: "auto" }).format(Math.round(value), unit);
        } catch { break; }
      }
      value /= size;
    }
    return new Date(ms).toLocaleString();
  }

  timeNode(ms, key, className = "obtp-login-meta") {
    const date = new Date(ms);
    const node = this.host.el("time", className, this.text(key, { time: this.relative(ms) }));
    node.setAttribute("datetime", date.toISOString());
    node.setAttribute("title", date.toLocaleString());
    return node;
  }

  render({ mode, origin, username, update, accounts = [], exclusions = [], favicon }) {
    const { host } = this;
    const request = host.request;
    const kind = mode || (update ? "update" : "save");
    const id = "obtp-login-" + (++sequence);
    const card = host.el("section", "obtp-login obtp-login-" + kind);
    card.setAttribute("data-login-mode", kind);
    card.setAttribute("role", kind === "remove" ? "alertdialog" : "dialog");
    card.setAttribute("aria-modal", "false");
    card.setAttribute("tabindex", "-1");
    const title = {
      choose: this.text("Sign in to {site}", { site: hostOf(origin) }),
      manage: this.text("Password manager"),
      remove: this.text("Remove saved password?"),
      unlock: this.text("Wallet is locked"),
      error: this.text("Couldn't use the saved login"),
      update: this.text("Update password?"),
      save: this.text("Save password?")
    }[kind];
    card.setAttribute("aria-labelledby", id + "-title");
    card.setAttribute("aria-label", title);
    const described = [];
    let initial = null;
    let primary = null;

    const activate = (action, event) => {
      if (!event || !event.isTrusted || request !== host.request || !card.isConnected) return;
      return host.interact(action);
    };
    const button = (label, action, variant = "", parent = null) => {
      const control = host.el("button", "obtp-btn" + (variant ? " obtp-btn-" + variant : ""), label);
      control.type = "button";
      control.setAttribute("data-login-action", action);
      control.addEventListener("click", event => activate(action, event));
      parent?.append(control);
      return control;
    };

    // Header: site identity (or mode icon), title, origin, close.
    const header = host.el("header", "obtp-login-head");
    if (kind === "manage") header.append(this.icon("key", "obtp-login-tile obtp-login-tile-accent"));
    else if (kind === "unlock") header.append(this.icon("lock", "obtp-login-tile obtp-login-tile-accent"));
    else if (kind === "error") header.append(this.icon("alert", "obtp-login-tile obtp-login-tile-warn"));
    else header.append(this.siteTile(origin, favicon));
    const heading = host.el("div", "obtp-login-heading");
    const h2 = host.el("h2", "obtp-title obtp-login-title", title);
    h2.setAttribute("id", id + "-title");
    if (kind === "choose" && origin) h2.setAttribute("title", origin);
    heading.append(h2);
    if (origin && kind !== "choose") {
      const site = host.el("bdi", "obtp-login-origin", origin);
      site.setAttribute("id", id + "-origin");
      site.setAttribute("dir", "ltr");
      site.setAttribute("title", origin);
      described.push(id + "-origin");
      heading.append(site);
    } else if (kind === "choose") {
      const hint = host.el("p", "obtp-login-hint", this.text("Choose an account"));
      hint.setAttribute("id", id + "-hint");
      described.push(id + "-hint");
      heading.append(hint);
    }
    header.append(heading);
    const close = host.el("button", "obtp-login-close");
    close.type = "button";
    close.setAttribute("data-login-action", kind === "remove" ? "cancel" : "dismiss");
    close.setAttribute("aria-label", this.text("Close"));
    close.setAttribute("title", this.text("Close"));
    close.append(this.icon("close"));
    close.addEventListener("click", event => activate(kind === "remove" ? "cancel" : "dismiss", event));
    header.append(close);
    card.append(header);

    const body = host.el("div", "obtp-login-body");
    card.append(body);
    const note = (key, values) => {
      const p = host.el("p", "obtp-login-note", this.text(key, values));
      p.setAttribute("id", id + "-note");
      described.push(id + "-note");
      body.append(p);
    };

    // Save / update / remove: the credential that the decision is about.
    if (["save", "update", "remove"].includes(kind)) {
      const credential = host.el("dl", "obtp-login-credential");
      for (const [label, icon, value, cls] of [
        [this.text("Username"), "user", username || this.text("No username"), username ? "" : " obtp-login-empty"],
        [this.text("Password"), "key", MASK, " obtp-login-mask"]
      ]) {
        const row = host.el("div", "obtp-login-field");
        row.append(this.icon(icon));
        const pair = host.el("div", "obtp-login-pair");
        const term = host.el("dt", "obtp-login-label", label);
        const value_ = host.el("dd", "obtp-login-value" + cls);
        const bdi = host.el("bdi", "", value);
        if (icon === "key") {
          value_.setAttribute("aria-label", this.text("Hidden"));
          bdi.setAttribute("aria-hidden", "true");
        }
        value_.append(bdi);
        pair.append(term, value_);
        row.append(pair);
        credential.append(row);
      }
      body.append(credential);
      if (kind === "save") note("Saved to your Wallet.");
      if (kind === "update") note("The saved password for this account will be replaced.");
      if (kind === "remove") note("You can't undo this.");
    }
    if (kind === "unlock") note("Unlock Wallet to use saved passwords.");
    if (kind === "error") note("Check that Wallet is unlocked, then try again.");

    // Choose: account picker. Nothing is selected or focused-as-selected.
    if (kind === "choose") {
      const list = host.el("div", "obtp-login-list");
      list.setAttribute("role", "listbox");
      list.setAttribute("aria-labelledby", id + "-title");
      const options = [];
      for (const [index, account] of accounts.entries()) {
        const row = host.el("div", "obtp-login-account obtp-login-option");
        row.setAttribute("role", "none");
        const name = account.username || this.text("Saved account");
        const option = button(name, "choose-" + index);
        option.className = "obtp-login-pick";
        option.setAttribute("role", "option");
        option.setAttribute("aria-selected", "false");
        option.setAttribute("tabindex", index === 0 ? "0" : "-1");
        const meta = account.lastUsed ? this.timeNode(account.lastUsed, "Last used {time}") : host.el("span", "obtp-login-meta", this.text("Not used yet"));
        meta.setAttribute("id", id + "-meta-" + index);
        option.setAttribute("aria-describedby", id + "-meta-" + index);
        const textCol = host.el("div", "obtp-login-account-text");
        textCol.append(option, meta);
        if (account.createdByAssistant) textCol.append(host.el("span", "obtp-login-meta", this.text("Created by the Assistant")));
        row.append(this.avatar(account.username), textCol, this.icon("chevron", "obtp-login-chevron"));
        list.append(row);
        options.push(option);
      }
      // not-a-text-field: only the account rows (options) are moved between
      list.addEventListener("keydown", event => {
        const at = options.indexOf(event.target);
        if (at < 0) return;
        const next = { ArrowDown: at + 1, ArrowUp: at - 1, Home: 0, End: options.length - 1 }[event.key];
        if (next === undefined) return;
        event.preventDefault();
        const target = options[(next + options.length) % options.length];
        for (const option of options) option.setAttribute("tabindex", option === target ? "0" : "-1");
        target.focus();
      });
      body.append(list);
      initial = card;
    }

    // Manage: accounts grouped by site, each with removal and Assistant history.
    if (kind === "manage") {
      let previous;
      let group;
      let rows;
      for (const [index, account] of accounts.entries()) {
        if (previous !== account.origin) {
          group = host.el("section", "obtp-login-group");
          const head = host.el("h3", "obtp-login-site");
          head.append(this.siteTile(account.origin), host.el("bdi", "", account.origin));
          group.append(head);
          rows = host.el("ul", "obtp-login-rows");
          rows.setAttribute("role", "list");
          group.append(rows);
          body.append(group);
          previous = account.origin;
        }
        const item = host.el("li", "obtp-login-entry");
        const row = host.el("div", "obtp-login-account");
        const name = account.username || this.text("Saved account");
        const textCol = host.el("div", "obtp-login-account-text");
        textCol.append(host.el("bdi", "obtp-login-username", { name }),
          account.lastUsed ? this.timeNode(account.lastUsed, "Last used {time}") : host.el("span", "obtp-login-meta", this.text("Not used yet")));
        if (account.createdByAssistant) textCol.append(host.el("span", "obtp-login-meta", this.text("Created by the Assistant")));
        const remove = button(this.text("Remove"), "remove-" + index, "danger-ghost");
        remove.setAttribute("aria-label", this.text("Remove {account}", { account: name }));
        remove.prepend?.(this.icon("trash"));
        row.append(this.avatar(account.username), textCol, remove);
        item.append(row, this.assistantUses(account, index, id, button));
        rows.append(item);
      }
      if (exclusions.length) {
        const never = host.el("section", "obtp-login-group obtp-login-never");
        never.append(host.el("h3", "obtp-login-section-title", this.text("Never saved")));
        for (const [index, site] of exclusions.entries()) {
          const allow = button(this.text("Allow saving for {site}", { site }), "allow-" + index, "link", never);
          allow.setAttribute("dir", "auto");
        }
        body.append(never);
      }
      if (!accounts.length && !exclusions.length) {
        const empty = host.el("div", "obtp-login-empty-state");
        empty.append(this.icon("key"), host.el("p", "", this.text("No saved logins or excluded sites.")));
        body.append(empty);
      }
      initial = card;
    }

    // Footer actions. Primary sits at the inline end; "Never" is tucked at the start.
    const actions = host.el("footer", "obtp-actions obtp-login-actions");
    const start = host.el("div", "obtp-login-actions-start");
    const end = host.el("div", "obtp-login-actions-end");
    actions.append(start, end);
    if (kind === "save") button(this.text("Never"), "never", "link", start).setAttribute("title", this.text("Never save for this site"));
    if (kind === "remove") {
      initial = button(this.text("Cancel"), "cancel", "", end);
      button(this.text("Confirm removal"), "confirm", "danger", end);
    } else {
      button(["save", "update"].includes(kind) ? this.text("Not now") : this.text("Close"), "dismiss", "", end);
      if (kind === "unlock") primary = button(this.text("Unlock Wallet"), "unlock", "primary", end);
      if (kind === "update") primary = button(this.text("Update"), "update", "primary", end);
      if (kind === "save") primary = button(this.text("Save"), "save", "primary", end);
    }
    card.append(actions);
    if (described.length) card.setAttribute("aria-describedby", described.join(" "));

    // Keyboard: Tab is trapped inside the bubble, Enter on the bubble itself is the primary action.
    card.addEventListener("keydown", event => {
      if (event.key === "Enter" && primary && event.target === card) {
        event.preventDefault?.();
        return activate(primary.getAttribute("data-login-action"), event);
      }
      if (event.key !== "Tab" || typeof card.querySelectorAll !== "function") return;
      const order = [...card.querySelectorAll("button:not([disabled]), summary")]
        .filter(node => node.getAttribute("tabindex") !== "-1" && node.getClientRects().length > 0);
      if (!order.length) return;
      const active = card.ownerDocument.activeElement;
      if (event.shiftKey && (active === order[0] || active === card)) { event.preventDefault(); order.at(-1).focus(); }
      else if (!event.shiftKey && active === order.at(-1)) { event.preventDefault(); order[0].focus(); }
    });

    host.container.append(card);
    const target = initial || primary || card;
    (globalThis.requestAnimationFrame || setTimeout)(() => { if (card.isConnected) target.focus?.({ preventScroll: true }); });
  }

  /** Collapsible "Used by the Assistant" history for one saved account. */
  assistantUses(account, accountIndex, id, button) {
    const { host } = this;
    const uses = Array.isArray(account.assistantUses) ? account.assistantUses : [];
    if (!uses.length) {
      const none = host.el("p", "obtp-login-assistant-none");
      none.append(this.icon("spark"), host.el("span", "", this.text("Not used by the Assistant")));
      return none;
    }
    const details = host.el("details", "obtp-login-assistant");
    const summary = host.el("summary", "obtp-login-assistant-summary");
    summary.append(this.icon("spark"), host.el("span", "", this.text("Used by the Assistant")),
      host.el("span", "obtp-login-count", String(uses.length)), this.icon("disclosure", "obtp-login-disclosure"));
    summary.setAttribute("aria-label", this.text("Used by the Assistant, {count} times", { count: uses.length }));
    details.append(summary);
    const list = host.el("ul", "obtp-login-assistant-list");
    list.setAttribute("role", "list");
    list.setAttribute("id", id + "-uses-" + accountIndex);
    for (const [entryIndex, use] of uses.entries()) {
      const item = host.el("li");
      const when = use.time ? this.relative(use.time) : "";
      const outcome = this.text(OUTCOME[use.outcome] || "Used");
      const control = button("", "use-" + accountIndex + "-" + entryIndex, "", item);
      control.className = "obtp-login-use";
      const time = host.el("time", "obtp-login-use-time", when);
      if (use.time) {
        time.setAttribute("datetime", new Date(use.time).toISOString());
        time.setAttribute("title", new Date(use.time).toLocaleString());
      }
      const badge = host.el("span", "obtp-login-outcome", outcome);
      badge.setAttribute("data-outcome", OUTCOME[use.outcome] ? use.outcome : "other");
      control.append(time, badge, this.icon("chevron", "obtp-login-chevron"));
      control.setAttribute("aria-label", this.text("Open Assistant conversation: {time}, {outcome}", { time: when, outcome }));
      list.append(item);
    }
    details.append(list);
    return details;
  }
}
