import { DesktopComponentBase } from "@appmage/app-sdk/component";

/**
 * Back/Forward/Reload/Home button group -- previously inlined directly in
 * OsBrowserToolbar, each button reaching into `this.bus` itself. Split out
 * as its own class (matching Find/Downloads already being separate
 * concerns) and changed to emit events instead of calling the bus
 * directly: this group only ever needs to say "the user asked for back/
 * forward/reload/stop/home", not know how that turns into a bus call --
 * OsBrowserToolbar (which already owns the bus reference for progress/
 * loading state) is the one that turns intent into action, the same
 * event-then-forward shape Find/Downloads/Home already used.
 */
export class OsBrowserNavGroup extends DesktopComponentBase {
  static styles = `
    .oba-nav-group { display: flex; align-items: center; gap: 2px; }
  `;

  constructor(config = {}) {
    super(config);
    this.isLoading = false;
    this.applyStyles("OsBrowserNavGroup-style", this.constructor.styles);
  }

  async render() {
    this.container = this.el("div", "oba-nav-group");

    this.btnBack = this.button("oba-btn", '<i class="bi bi-arrow-left"></i>', () => this.emit("back-requested"));
    this.btnBack.title = this.t("Back (Alt+Left)");
    this.btnBack.disabled = true;

    this.btnForward = this.button("oba-btn", '<i class="bi bi-arrow-right"></i>', () => this.emit("forward-requested"));
    this.btnForward.title = this.t("Forward (Alt+Right)");
    this.btnForward.disabled = true;

    this.btnReload = this.button("oba-btn", '<i class="bi bi-arrow-clockwise"></i>', () => {
      this.emit(this.isLoading ? "stop-requested" : "reload-requested");
    });
    this.btnReload.title = this.t("Reload (Ctrl+R / F5)");

    this.btnHome = this.button("oba-btn", '<i class="bi bi-house"></i>', () => this.emit("home-requested"));
    this.btnHome.title = this.t("Home");

    this.container.append(this.btnBack, this.btnForward, this.btnReload, this.btnHome);
    return this.container;
  }

  setNavState(canGoBack, canGoForward, isLoading) {
    if (canGoBack !== undefined) this.btnBack.disabled = !canGoBack;
    if (canGoForward !== undefined) this.btnForward.disabled = !canGoForward;
    this.isLoading = Boolean(isLoading);
    this.btnReload.innerHTML = this.isLoading ? `<i class="bi bi-x-lg"></i>` : `<i class="bi bi-arrow-clockwise"></i>`;
    this.btnReload.title = this.isLoading ? this.t("Stop (Esc)") : this.t("Reload (Ctrl+R / F5)");
  }
}
