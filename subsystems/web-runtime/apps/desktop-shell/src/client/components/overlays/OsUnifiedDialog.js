import { DesktopComponentBase } from "@appmage/app-sdk/component";
import { HIDE_WEBKIT_CAPS_LOCK_SIGN } from "../../OneCapsLockSign.js";

/** Cached renderer for non-secret dialogs. Secret entry never reaches this DOM. */
export class OsUnifiedDialog extends DesktopComponentBase {
  static styles = `
    .oud {
      position: absolute;
      inset: 0;
      display: grid;
      place-items: center;
      padding: 16px;
      box-sizing: border-box;
      /* The dimmed page behind. The card above it is opaque, so nothing behind shows through the text. */
      background: color-mix(in srgb, var(--os-scrim-color, #000) 50%, transparent);
      -webkit-backdrop-filter: blur(8px);
      backdrop-filter: blur(8px);
      color: var(--os-text-primary, var(--bs-body-color));
      font-family: var(--os-font-ui, Inter, system-ui, -apple-system, sans-serif);
      z-index: 10000;
    }
    .oud-card {
      /* One content edge for every row: the origin line, the icon, the footer buttons. */
      --oud-pad: 24px;
      --oud-icon: 40px;
      --oud-gap: 16px;
      inline-size: min(520px, 100%);
      max-block-size: min(640px, calc(100vh - 32px));
      display: flex;
      flex-direction: column;
      overflow: hidden;
      box-sizing: border-box;
      border: 1px solid var(--os-border-color, rgba(255, 255, 255, 0.12));
      border-radius: var(--os-card-radius, 14px);
      /* Fully opaque in every theme: a theme's translucent overlay tint over its solid surface,
         over the colour scheme's own opaque canvas (a theme whose surface is translucent too). */
      background:
        linear-gradient(var(--os-surface-overlay, transparent), var(--os-surface-overlay, transparent)),
        linear-gradient(var(--os-surface-1, Canvas), var(--os-surface-1, Canvas)),
        Canvas;
      box-shadow: 0 24px 80px color-mix(in srgb, var(--os-shadow-color, #000) 60%, transparent), 0 4px 16px color-mix(in srgb, var(--os-shadow-color, #000) 25%, transparent);
      outline: 0;
    }
    .oud-origin {
      display: flex;
      align-items: center;
      gap: 8px;
      padding: 14px var(--oud-pad) 0;
      font-size: calc(var(--os-text-base, 14px) * 0.786);
      font-weight: 500;
      line-height: 1.3;
      color: var(--os-text-muted, var(--os-text-secondary, var(--bs-secondary-color)));
    }
    .oud-origin i {
      color: inherit;
      font-size: 1em;
    }
    .oud-origin span {
      min-inline-size: 0;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .oud-main {
      display: grid;
      grid-template-columns: var(--oud-icon) minmax(0, 1fr);
      column-gap: var(--oud-gap);
      align-items: start;
      padding: 16px var(--oud-pad) 22px;
      overflow: auto;
      min-block-size: 0;
    }
    .oud-icon {
      inline-size: var(--oud-icon);
      block-size: var(--oud-icon);
      border-radius: var(--os-radius-md, 10px);
      display: grid;
      place-items: center;
      background: color-mix(in srgb, var(--os-accent, var(--bs-primary, #e64612)) 14%, transparent);
      color: var(--os-accent, var(--bs-primary, #e64612));
      font-size: calc(var(--os-text-base, 14px) * 1.286);
    }
    .oud-card[data-tone=danger] .oud-icon {
      background: color-mix(in srgb, var(--bs-danger, #dc3545) 14%, transparent);
      color: var(--bs-danger, #dc3545);
    }
    .oud-copy {
      min-inline-size: 0;
      max-inline-size: 62ch;
    }
    .oud-copy h2 {
      /* The first line sits on the icon's centre; a long title simply wraps below it. */
      display: flex;
      align-items: center;
      min-block-size: var(--oud-icon);
      margin: 0;
      font-size: calc(var(--os-text-base, 14px) * 1.214);
      font-weight: 650;
      line-height: 1.3;
      letter-spacing: -0.01em;
      overflow-wrap: anywhere;
      color: var(--os-text-primary, var(--bs-body-color));
    }
    .oud-copy p, .oud-list {
      margin: 6px 0 0;
      color: var(--os-text-secondary, var(--bs-secondary-color));
      font-size: calc(var(--os-text-base, 14px) * 0.964);
      line-height: 1.5;
      overflow-wrap: anywhere;
    }
    .oud-copy p {
      white-space: pre-wrap;
    }
    .oud-copy p:empty {
      display: none;
    }
    /* A real list: each item wraps under its own text (hanging indent), not under the bullet. */
    .oud-list {
      display: grid;
      gap: 6px;
      margin-block-start: 10px;
      padding: 0;
      padding-inline-start: 1.25em;
      list-style: disc outside;
    }
    .oud-list li {
      padding-inline-start: 0.2em;
    }
    .oud-list li::marker {
      color: var(--os-accent, var(--bs-primary, #e64612));
    }
    .oud-copy .oud-detail {
      margin-block-start: 12px;
    }
    .oud-help {
      display: block;
      margin-top: 8px;
      color: var(--os-text-secondary, var(--bs-secondary-color));
      font-size: calc(var(--os-text-base) * 0.821);
      line-height: 1.4;
    }
    .oud-option {
      display: flex;
      align-items: flex-start;
      gap: 10px;
      margin-block-start: 14px;
      padding: 10px 12px;
      border: 1px solid var(--os-border-color, rgba(255, 255, 255, 0.12));
      border-radius: var(--os-radius-sm);
      color: var(--os-text-primary, var(--bs-body-color));
      font-size: calc(var(--os-text-base, 14px) * 0.964);
      line-height: 1.4;
      cursor: pointer;
      transition: background var(--os-motion-duration-fast) var(--os-motion-easing-standard), border-color var(--os-motion-duration-fast) var(--os-motion-easing-standard);
    }
    .oud-option:hover {
      background: var(--os-hover-bg, rgba(255, 255, 255, 0.06));
    }
    .oud-option:has(input:checked) {
      border-color: var(--bs-danger, #dc3545);
    }
    .oud-option input {
      flex-shrink: 0;
      inline-size: 1.15em;
      block-size: 1.15em;
      margin: 0.12em 0 0;
      accent-color: var(--bs-danger, #dc3545);
      cursor: inherit;
    }
    .oud-switch {
      margin-block-start: 6px;
    }
    .oud-copy p + .oud-switch {
      margin-block-start: 14px;
    }
    .oud-switch:has(input:checked) {
      border-color: var(--os-accent, var(--bs-primary, #e64612));
    }
    .oud-switch input {
      accent-color: var(--os-accent, var(--bs-primary, #e64612));
    }
    .oud-option input:focus-visible {
      outline: var(--os-focus-outline-width, 2px) solid var(--os-focus-border, var(--os-accent, #e64612));
      outline-offset: var(--os-focus-outline-offset, 2px);
    }
    .oud-input, .oud-choice {
      inline-size: 100%;
      box-sizing: border-box;
      margin-top: 14px;
      padding: 10px 13px;
      border: 1px solid var(--os-border-color, rgba(255, 255, 255, 0.12));
      border-radius: var(--os-radius-sm);
      background: var(--os-surface-2, rgba(255, 255, 255, 0.05));
      color: inherit;
      font-size: var(--os-text-base);
      outline: 0;
      transition: border-color var(--os-motion-duration-fast) var(--os-motion-easing-standard), box-shadow var(--os-motion-duration-fast) var(--os-motion-easing-standard);
    }
    .oud-input:focus, .oud-choice:focus {
      /* focus-ring-on-click: .oud-choice is a <select>, a form field like the text input beside it. */
      border-color: var(--os-accent, var(--bs-primary, #e64612));
      box-shadow: 0 0 0 3px color-mix(in srgb, var(--os-accent, var(--bs-primary, #e64612)) 22%, transparent);
    }
    .oud-input-wrap {
      position: relative;
      display: flex;
      align-items: center;
      width: 100%;
      margin-block-start: 6px;
    }
    .oud-input-wrap .oud-input {
      width: 100%;
      margin-block-start: 0;
      padding-inline-end: 76px;
    }
    .oud-trailing-icons {
      position: absolute;
      inset-inline-end: 6px;
      inset-block-start: 50%;
      transform: translateY(-50%);
      display: flex;
      align-items: center;
      gap: 6px;
      z-index: 2;
      pointer-events: none;
    }
    .oud-caps-lock {
      color: var(--os-warning);
      display: flex;
      align-items: center;
      justify-content: center;
      width: 18px;
      height: 18px;
      flex-shrink: 0;
      transition: opacity var(--os-motion-duration-fast) var(--os-motion-easing-standard);
    }
    .oud-caps-lock.hidden { display: none !important; }
    .oud-password-toggle {
      width: 30px;
      height: 30px;
      border: 0;
      border-radius: var(--os-radius-sm);
      background: transparent;
      color: var(--os-text-muted, rgba(255, 255, 255, 0.6));
      cursor: pointer;
      pointer-events: auto;
      display: flex;
      align-items: center;
      justify-content: center;
      flex-shrink: 0;
      transition: background var(--os-motion-duration-fast) var(--os-motion-easing-standard), color var(--os-motion-duration-fast) var(--os-motion-easing-standard);
    }
    .oud-password-toggle:hover {
      background: color-mix(in srgb, var(--os-text-primary) 8%, transparent);
      color: var(--os-text-primary, #ffffff);
    }
    .oud-password-toggle .hidden { display: none !important; }
${HIDE_WEBKIT_CAPS_LOCK_SIGN}    .oud-input[type="password"]::-ms-reveal, .oud-input[type="password"]::-ms-clear { display: none !important; }
    .oud-actions {
      display: flex;
      flex-wrap: wrap;
      justify-content: flex-end;
      align-items: center;
      gap: 10px;
      padding: 14px var(--oud-pad);
      border-block-start: 1px solid var(--os-border-color, rgba(255, 255, 255, 0.08));
    }
    .oud-btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      height: var(--os-button-height);
      min-inline-size: 96px;
      padding: 0 18px;
      border: 1px solid transparent;
      border-radius: var(--os-button-radius);
      font-size: var(--os-button-size);
      font-weight: 550;
      font-family: inherit;
      cursor: pointer;
      outline: 0;
      user-select: none;
      box-sizing: border-box;
      transition: transform var(--os-motion-duration-fast) var(--os-motion-easing-standard), background var(--os-motion-duration-fast) var(--os-motion-easing-standard), border-color var(--os-motion-duration-fast) var(--os-motion-easing-standard), box-shadow var(--os-motion-duration-fast) var(--os-motion-easing-standard);
    }
    .oud-btn:active:not(:disabled) {
      transform: scale(0.97);
    }
    .oud-btn:disabled {
      opacity: 0.45;
      cursor: not-allowed;
      transform: none;
      box-shadow: none;
    }
    .oud-btn-secondary {
      background: var(--os-surface-3, rgba(255, 255, 255, 0.08));
      color: var(--os-text-primary, var(--bs-body-color));
      border: 1px solid var(--os-border-color, rgba(255, 255, 255, 0.12));
    }
    .oud-btn-secondary:hover:not(:disabled) {
      background: var(--os-hover-bg, rgba(255, 255, 255, 0.14));
      border-color: color-mix(in srgb, var(--os-text-primary) 20%, transparent);
    }
    .oud-btn-primary {
      background: var(--os-accent, var(--bs-primary, #e64612));
      color: var(--os-on-color);
      border: 1px solid transparent;
    }
    .oud-btn-primary:hover:not(:disabled) {
      background: color-mix(in srgb, var(--os-accent, var(--bs-primary, #e64612)) 88%, var(--os-on-color));
    }
    .oud-btn-danger, .oud-danger {
      background: var(--bs-danger, #dc3545) !important;
      color: var(--os-on-color) !important;
      border: 1px solid transparent !important;
    }
    .oud-btn-danger:hover:not(:disabled), .oud-danger:hover:not(:disabled) {
      background: color-mix(in srgb, var(--bs-danger, #dc3545) 88%, var(--os-on-color)) !important;
    }
    /* One clean focus ring, the OS's own (framework-base.css): no glow or second ring around it. */
    .oud-actions .oud-btn:focus-visible {
      outline: var(--os-focus-outline-width, 2px) solid var(--os-focus-border, var(--os-accent, #e64612));
      outline-offset: var(--os-focus-outline-offset, 2px);
      box-shadow: none;
    }
    /* Right-to-left needs no overrides: the grid and the footer use logical directions, so the
       icon sits at the start edge and the primary button at the end edge in either direction. */
    @media (max-width: 420px) {
      .oud-card { --oud-pad: 18px; --oud-icon: 36px; --oud-gap: 12px; }
      .oud-actions .oud-btn { flex: 1 1 auto; }
    }
    @media (prefers-reduced-motion: no-preference) {
      .oud-card {
        animation: oud-in var(--os-motion-duration-fast) cubic-bezier(0.16, 1, 0.3, 1);
      }
      @keyframes oud-in {
        from {
          opacity: 0;
          transform: translateY(8px) scale(0.97);
        }
        to {
          opacity: 1;
          transform: translateY(0) scale(1);
        }
      }
    }
    @media(forced-colors:active) {
      .oud-card, .oud-input, .oud-choice {
        border: 2px solid CanvasText;
      }
      .oud-icon {
        forced-color-adjust: none;
      }
      .oud-actions .oud-btn:focus-visible {
        outline: 3px solid Highlight;
      }
    }
  `;

  /** The `items` option as plain, non-empty strings (anything else is ignored). */
  static listItems(items) {
    if (!Array.isArray(items)) return [];
    return items.filter(item => typeof item === "string" || typeof item === "number")
      .map(item => String(item).trim()).filter(Boolean);
  }

  async render() {
    this.applyStyles("OsUnifiedDialog-style", this.constructor.styles);
    this.element = this.el("section", "oud");
    return this.element;
  }

  activate(request) {
    this.request = request;
    const p = request.props || {};
    const type = p.type || "alert";
    const destructive = Boolean(p.isDestructive || type === "destructive" || type==="type-to-confirm");
    const icon = p.icon || (destructive ? "warning" : "info");
    const role = destructive || p.severity === "error" ? "alertdialog" : "dialog";

    this.element.replaceChildren();
    const card = this.el("article", "oud-card");
    card.setAttribute("role",role);
    card.tabIndex = -1;
    card.setAttribute("aria-modal", "true");
    card.setAttribute("aria-labelledby", "oud-title");
    card.dataset.tone = destructive ? "danger" : "normal";

    const origin = this.el("div", "oud-origin");
    origin.innerHTML = '<i class="bi bi-shield-check"></i><span></span>';
    origin.querySelector("span").textContent = p.originLabel || p.appName || this.t("AppMageOS system dialog");

    const main = this.el("div", "oud-main");
    const iconNode = this.el("div", "oud-icon");
    iconNode.setAttribute("aria-hidden", "true");
    iconNode.innerHTML = `<i class="bi bi-${icon === "warning" ? "exclamation-triangle-fill" : icon === "error" ? "x-octagon-fill" : "info-circle-fill"}"></i>`;

    const copy = this.el("div", "oud-copy");
    copy.setAttribute("data-i18n-skip", ""); // an open question stays as it was asked; its buttons follow the language
    // label-ok: the heading the asking app wrote in the shown language
    const title = this.el("h2", "", p.title || this.t("AppMageOS"));
    title.id = "oud-title";
    copy.append(title);
    // Message, then an optional real list (`items`), then an optional trailing note (`detail`).
    // Text only (textContent): callers pass translated strings, never markup.
    const described = [];
    if (p.message) {
      const message = this.el("p", "oud-message", String(p.message));
      message.id = "oud-description";
      described.push(message.id);
      copy.append(message);
    }
    const items = OsUnifiedDialog.listItems(p.items);
    if (items.length) {
      const list = this.el("ul", "oud-list");
      list.id = "oud-items";
      for (const item of items) list.append(this.el("li", "", item));
      described.push(list.id);
      copy.append(list);
    }
    if (p.detail) {
      const detail = this.el("p", "oud-detail", String(p.detail));
      detail.id = "oud-detail";
      described.push(detail.id);
      copy.append(detail);
    }
    // A question that answers itself (`countdown: {seconds, text}`, "{seconds}" in the text): at zero it is dismissed.
    clearInterval(this.countdown);
    if (Number(p.countdown?.seconds) > 0) {
      const line = this.el("p", "oud-detail oud-countdown");
      line.setAttribute("role", "timer");
      const end = performance.now() + Number(p.countdown.seconds) * 1000;
      const count = () => {
        const left = Math.max(0, Math.ceil((end - performance.now()) / 1000));
        line.textContent = String(p.countdown.text || "{seconds}").replace("{seconds}", left);
        if (left > 0) return;
        clearInterval(this.countdown);
        this.finish("cancel", { cancelled: true });
      };
      count();
      this.countdown = setInterval(count, 250);
      copy.append(line);
    }
    if (described.length) card.setAttribute("aria-describedby", described.join(" "));

    let input = null;
    const isPassword = Boolean(p.password || type === "prompt-password");
    if (["prompt", "prompt-password", "type-to-confirm"].includes(type)) {
      const wrap = this.el("div", "oud-input-wrap");
      input = this.el("input", "oud-input");
      input.type = isPassword ? "password" : "text";
      input.autocomplete = isPassword ? "current-password" : "off";
      input.placeholder = p.placeholder || "";
      input.value = p.defaultValue || "";
      input.setAttribute("aria-label", p.inputLabel || p.placeholder || this.t("Response"));
      wrap.append(input);

      if (isPassword) {
        wrap.append(this.passwordTools(input));
      }

      copy.append(wrap);
      if (type === "type-to-confirm" && p.confirmText) {
        copy.append(this.el("small", "oud-help", `${this.t("Type")} “${p.confirmText}” ${this.t("to continue")}.`));
      }
    } else if (type === "choice" && !Array.isArray(p.actions)) {
      input = this.el("select", "oud-choice");
      input.setAttribute("aria-label", p.inputLabel || this.t("Choose an option"));
      for (const option of p.options || []) {
        const node = this.el("option", "", option.label);
        node.value = String(option.value);
        input.append(node);
      }
      input.value = String(p.defaultValue ?? "");
      copy.append(input);
    }

    // One optional checkbox (`option: {label, primary}`), always off at first: what it adds is never
    // the default. Its state is part of the answer ({option: boolean}).
    let option = null;
    if (p.option?.label) {
      const row = this.el("label", "oud-option");
      option = this.el("input", "oud-option-box");
      option.type = "checkbox";
      option.checked = false;
      option.dataset.action = "option";
      row.append(option, this.el("span", "", String(p.option.label)));
      if (p.humanOnly === true) row.setAttribute("data-human-only", "");
      copy.append(row);
    }

    // Switches for a question with `actions` (`switches: [{id, label, on}]`): each starts as the question says, and
    // the answer holds all of them ({switches: {id: boolean}}).
    const switches = (Array.isArray(p.actions) && Array.isArray(p.switches) ? p.switches : []).map(({ id, label, on }) => {
      const row = this.el("label", "oud-option oud-switch");
      const box = this.el("input", "oud-option-box");
      box.type = "checkbox";
      box.setAttribute("role", "switch");
      box.checked = on === true;
      box.dataset.switch = String(id);
      row.append(box, this.el("span", "", String(label)));
      if (p.humanOnly === true) row.setAttribute("data-human-only", "");
      copy.append(row);
      return box;
    });

    main.append(iconNode, copy);
    card.append(origin, main);

    const actions = this.el("footer", "oud-actions");
    // An approval (an app's first-use permission, an agent-approval) is the person's answer:
    // the Assistant and stored automations cannot press its buttons (UiController, agent-actor).
    if (p.humanOnly === true) actions.setAttribute("data-human-only", "");
    const secondary = this.button(p.labels?.secondary || this.t("Cancel"), false);
    const primary = this.button(p.labels?.primary || (type === "confirm" || destructive ? this.t("Continue") : this.t("OK")), true, destructive);

    if (Array.isArray(p.actions) && p.actions.length) {
      for (const action of p.actions) {
        const button = this.button(action.label, Boolean(action.primary), action.tone === "danger");
        if (action.tone === "danger") button.classList.add("oud-danger", "oud-btn-danger");
        button.dataset.action = action.id;
        button.onclick = () => this.finish(action.id, { value: action.value ?? action.id, ...(switches.length ? { switches: Object.fromEntries(switches.map((box) => [box.dataset.switch, box.checked === true])) } : {}) });
        actions.append(button);
      }
    } else {
      if (type !== "alert") {
        // Opt-in (`secondaryAnswers: true`): the secondary button is an answer of its own ("Continue
        // without"), told apart from a dismissal (Escape, close, timeout), which stays a cancel. The
        // page's AppMageDialog resolves it as false and a dismissal as null. Without it, the
        // secondary button is Cancel, as every existing caller expects.
        const answers = p.secondaryAnswers === true;
        secondary.dataset.action = answers ? "secondary" : "cancel";
        secondary.onclick = () => (answers ? this.finish("secondary", { value: false }) : this.finish("cancel", { cancelled: true }));
        actions.append(secondary);
      }
      if (destructive) primary.classList.add("oud-danger", "oud-btn-danger");
      primary.dataset.action = p.primaryAction || "confirm";

      const validate = () => {
        primary.disabled = type === "type-to-confirm" && String(input?.value || "") !== String(p.confirmText || "");
      };
      input?.addEventListener("input", validate);
      validate();

      primary.onclick = () => {
        if (primary.disabled) return;
        this.finish(primary.dataset.action, input ? { value: input.value } : { value: option ? { option: option.checked === true } : true });
      };
      // The confirm button always says what it will do now.
      const plain = primary.textContent;
      option?.addEventListener("change", () => {
        primary.textContent = option.checked && p.option.primary ? String(p.option.primary) : plain;
      });
      actions.append(primary);
    }

    card.append(actions);
    this.element.append(card);

    // Keyboard navigation: Escape to cancel, Enter to submit/confirm, Tab to trap focus
    this.keyHandler = event => {
      if (event.key === "Escape") {
        if (p.behavior?.dismissOnEscape !== false) {
          event.preventDefault();
          event.stopPropagation();
          this.finish("cancel", { cancelled: true });
        }
        return;
      }
      if (event.key === "Enter") {
        const activeEl = document.activeElement;
        // On a button, Enter presses that button and no other.
        if (activeEl?.dataset?.action) return;
        // Enter on the checkbox must not confirm; Space turns it on and off.
        if (activeEl && (activeEl === option || switches.includes(activeEl))) {
          event.preventDefault();
          return;
        }
        // Nothing destructive starts from an Enter that is not on its button or in its text field.
        if (destructive && !(input && activeEl === input)) return;
        // If primary is enabled, trigger primary submission
        if (primary && !primary.disabled) {
          event.preventDefault();
          event.stopPropagation();
          primary.click();
        }
        return;
      }
      this.trapFocus(event, card);
    };

    card.addEventListener("keydown", this.keyHandler);
    queueMicrotask(() => {
      const safe = actions.querySelector('[data-action="cancel"], [data-action="secondary"]');
      // Destructive dialogs, and any that ask for it (`focusCancel: true`, e.g. the installer's
      // confirmation), open with the safe answer focused so Enter never starts the action.
      (destructive || p.focusCancel === true ? safe : input || primary || actions.querySelector("button"))?.focus();
    });
  }

  /** The Caps Lock sign and the show/hide button that stand inside a password field. */
  passwordTools(input) {
    const capsLock = this.el("div", "caps-lock-indicator oud-caps-lock hidden");
    capsLock.title = this.t("Caps Lock is ON");
    capsLock.innerHTML = `<svg viewBox="0 0 24 24" width="18" height="18"><path fill="currentColor" d="M12 2L4 10h5v8h6v-8h5L12 2zm-3 18h6v2H9v-2z"/></svg>`;

    const toggleBtn = this.el("button", "password-toggle-btn oud-password-toggle");
    toggleBtn.type = "button";
    toggleBtn.tabIndex = -1;
    toggleBtn.title = this.t("Show password");
    toggleBtn.setAttribute("aria-label", this.t("Show password"));
    toggleBtn.innerHTML = `
      <svg class="eye-show-icon" viewBox="0 0 24 24" width="18" height="18"><path fill="currentColor" d="M12 4.5C7 4.5 2.73 7.61 1 12c1.73 4.39 6 7.5 11 7.5s9.27-3.11 11-7.5c-1.73-4.39-6-7.5-11-7.5zM12 17c-2.76 0-5-2.24-5-5s2.24-5 5-5 5 2.24 5 5-2.24 5-5 5zm0-8c-1.66 0-3 1.34-3 3s1.34 3 3 3 3-1.34 3-3-1.34-3-3-3z"/></svg>
      <svg class="eye-hide-icon hidden" viewBox="0 0 24 24" width="18" height="18"><path fill="currentColor" d="M12 7c2.76 0 5 2.24 5 5 0 .65-.13 1.26-.36 1.83l2.92 2.92c1.51-1.26 2.7-2.89 3.44-4.75-1.73-4.39-6-7.5-11-7.5-1.4 0-2.74.25-3.98.7l2.16 2.16C10.74 7.13 11.35 7 12 7zM2 4.27l2.28 2.28.46.46C3.08 8.3 1.78 10.02 1 12c1.73 4.39 6 7.5 11 7.5 1.55 0 3.03-.3 4.38-.84l.42.42L19.73 22 21 20.73 3.27 3 2 4.27zM7.53 9.8l1.55 1.55c-.05.21-.08.43-.08.65 0 1.66 1.34 3 3 3 .22 0 .44-.03.65-.08l1.55 1.55c-.67.33-1.41.53-2.2.53-2.76 0-5-2.24-5-5 0-.79.2-1.53.53-2.2zm4.31-.78l3.15 3.15.02-.16c0-1.66-1.34-3-3-3l-.17.01z"/></svg>
    `;

    const checkCaps = e => {
      if (e.getModifierState) capsLock.classList.toggle("hidden", !e.getModifierState("CapsLock"));
    };
    input.addEventListener("keydown", checkCaps);
    input.addEventListener("keyup", checkCaps);
    input.addEventListener("focus", checkCaps);
    input.addEventListener("blur", () => capsLock.classList.add("hidden"));

    toggleBtn.addEventListener("click", () => {
      const isPass = input.type === "password";
      input.type = isPass ? "text" : "password";
      toggleBtn.querySelector(".eye-show-icon")?.classList.toggle("hidden", isPass);
      toggleBtn.querySelector(".eye-hide-icon")?.classList.toggle("hidden", !isPass);
      toggleBtn.title = this.t(isPass ? "Hide password" : "Show password");
      toggleBtn.setAttribute("aria-label", toggleBtn.title);
      input.focus();
    });

    const trailing = this.el("div", "oud-trailing-icons");
    trailing.append(capsLock, toggleBtn);
    return trailing;
  }

  trapFocus(event, card) {
    if (event.key !== "Tab") return;
    const nodes = [...card.querySelectorAll('button:not(:disabled),input:not(:disabled),select:not(:disabled),[tabindex="0"]')];
    if (!nodes.length) {
      event.preventDefault();
      card.focus();
      return;
    }
    const first = nodes[0];
    const last = nodes.at(-1);
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  }

  button(label, primary = false, danger = false) {
    const primaryClass = primary ? "oud-btn-primary settings-btn-primary" : "oud-btn-secondary";
    const dangerClass = danger ? "oud-btn-danger settings-btn-danger" : "";
    const button = this.el("button", `oud-btn settings-btn ${primaryClass} ${dangerClass}`.trim(), label);
    button.type = "button";
    return button;
  }

  finish(action, payload = {}) {
    const r = this.request;
    if (!r) return;
    this.rpc("DesktopWindowRpc.triggerTransientAction", {
      requestId: r.requestId,
      generation: r.generation,
      action,
      payload
    }).catch(() => {});
  }

  deactivate() {
    const card = this.element?.querySelector(".oud-card");
    if (card && this.keyHandler) card.removeEventListener("keydown", this.keyHandler);
    this.keyHandler = null;
    clearInterval(this.countdown);
    this.request = null;
    this.element?.replaceChildren();
  }
}
