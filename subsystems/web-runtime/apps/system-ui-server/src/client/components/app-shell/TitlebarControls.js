import { DesktopComponentBase } from "../DesktopComponentBase.js";

export class TitlebarControls extends DesktopComponentBase {
  static styles = `
    .otc-root { display: flex; align-items: stretch; block-size: 100%; }
    /* Sized to match .oas-menu-button exactly (20px) so the menu glyph and the
       window controls read as one consistent control row, not mismatched sizes. */
    /* min-inline-size:0 + overflow:hidden: without them a grid/flex item won't
       shrink below its icon glyph's intrinsic content size, so the explicit
       inline-size below gets silently ignored and adjacent buttons visually
       collide instead of actually shrinking. font-size on the icon itself is
       what actually has to shrink to fit the smaller box. */
    .otc-button { inline-size: 22px; min-inline-size: 0; block-size: 100%; min-block-size: 20px; border: 0; display: grid; place-items: center; overflow: hidden; color: var(--bs-body-color); background: transparent; cursor: pointer; }
    .otc-button i { font-size: var(--os-text-sm); }
    @media (hover: hover) { .otc-button:hover { background: var(--os-hover-bg); } .otc-close:hover { color: var(--os-on-color); background: #c42b1c; } }
    .otc-button:active { opacity: .78; }
    .otc-button:focus-visible { outline: none; box-shadow: inset var(--os-focus-ring); }
    /* Single-window (no tab-strip) chrome is slimmer; matches the 15px .oas-menu-button there too */
    .oas-root[data-tabs-enabled="false"] .otc-button { inline-size: 22px; min-block-size: 20px; }
    .oas-root[data-tabs-enabled="false"] .otc-button i { font-size: var(--os-text-sm); }
    @media (max-width: 575.98px) { .otc-button { inline-size: 44px; min-block-size: var(--os-button-height); } .oas-root[data-tabs-enabled="false"] .otc-button { min-block-size: 38px; } }
  `;

  constructor(config) {
    super(config);
    this.applyStyles();
  }

  async initialize() {
    this.container = this.el("div", "otc-root");
    this.container.setAttribute("data-i18n-aria-label", "Window controls");
    this.container.setAttribute("aria-label", this.t("Window controls"));
    this.maximizeButton = this.control("toggle-maximize", "square", "Maximize or restore");
    // config.controls limits the buttons (a dialog window shows only Close); default: all three.
    const wanted = Array.isArray(this.config?.controls) ? this.config.controls : ["minimize", "toggle-maximize", "close"];
    const buttons = { minimize: () => this.control("minimize", "dash-lg", "Minimize"), "toggle-maximize": () => this.maximizeButton, close: () => this.control("close", "x-lg", "Close", "otc-close") };
    this.container.append(...wanted.filter((name) => buttons[name]).map((name) => buttons[name]()));
    // Reflect real native window state (maximized vs restored) on the
    // button icon, not just the last click -- covers double-click titlebar,
    // keyboard shortcuts, and any other native maximize/restore trigger.
    // Uses the same bi-fullscreen-exit "restore" glyph convention already
    // established by WindowControlsApplet.js for the panel's window pill.
    this._offMaximizeChange = window.AppMageWindow?.onMaximizeChange?.(maximized => {
      this._setMaximizeIcon(Boolean(maximized));
    });
    await super.initialize();
  }

  _setMaximizeIcon(maximized) {
    if (!this.maximizeButton) return;
    const icon = this.maximizeButton.querySelector("i");
    if (icon) icon.className = maximized ? "bi bi-fullscreen-exit" : "bi bi-square";
    const label = maximized ? "Restore" : "Maximize";
    this.maximizeButton.setAttribute("data-i18n-aria-label", label);
    this.maximizeButton.setAttribute("data-i18n-title", label);
    this.maximizeButton.setAttribute("aria-label", this.t(label));
    this.maximizeButton.title = this.t(label);
  }

  destroy() {
    this._offMaximizeChange?.();
    this._offMaximizeChange = null;
    super.destroy?.();
  }

  control(action, icon, label, extraClass = "") {
    const button = this.button(`otc-button ${extraClass}`.trim(), `<i class="bi bi-${icon}" aria-hidden="true"></i>`, async () => {
      if (action === "close") {
        const hookResult = await window.__appRequestClose?.();
        if (hookResult === false) return;
        // Asked and answered: the native window must not ask again.
        window.AppMageWindow?.control(action, { confirmed: true });
        return;
      }
      window.AppMageWindow?.control(action);
    });
    button.setAttribute("data-i18n-aria-label", label);
    button.setAttribute("data-i18n-title", label);
    button.setAttribute("aria-label", this.t(label));
    button.title = this.t(label);
    button.dataset.action = action; // theme-ux.css orders and colours the buttons by it
    // Window buttons are not tab stops and never take focus from a click, as on Windows and
    // macOS: focus stays in the app, so no focus ring is left on them after a click or when the
    // window opens from the keyboard. Alt+Space / Super
    // shortcuts reach the same actions by keyboard.
    button.tabIndex = -1;
    button.addEventListener("mousedown", (event) => event.preventDefault());
    return button;
  }

  async render() { return this.container; }
}
