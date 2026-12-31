import { KeyboardLayoutButton } from "@appmage/app-sdk/component";

const SWITCH_KEYS = { "super-space": "Super + Space", "alt-shift": "Alt + Shift", "ctrl-shift": "Ctrl + Shift", "caps-lock": "Caps Lock" };

/**
 * The keyboard on the account step. User and computer names take only a-z, and the login screen starts
 * with the same layout, so the step starts with the one that types those letters; its name, the key that
 * switches and a button are on the page. Nothing shows with one keyboard layout.
 */
export class AccountKeyboard {
  constructor(app) {
    this.app = app;
    this.entered = false;
    this.switchKey = "";
  }

  /** The form was drawn (again): once per visit the layout with a-z is made the active one. */
  attach(host) {
    this.button?.destroy();
    this.button = null;
    if (!host) return;
    this.host = host;
    this.button = new KeyboardLayoutButton({ appClient: this.app.appClient, onChange: (keyboard) => this.show(host, keyboard), returnFocus: () => {} });
    this.words = document.createElement("span");
    host.replaceChildren(this.button.render(), this.words);
    if (this.entered) return;
    this.entered = true;
    this.enter().catch((error) => this.app.log.warn("installer.account-keyboard", { code: error?.code || "KEYBOARD_NOT_CHANGED" }));
  }

  /** A keyboard was turned on while this page is open: it became the active one, and a-z is needed here. */
  applied() {
    if (this.button) this.enter().catch((error) => this.app.log.warn("installer.account-keyboard", { code: error?.code || "KEYBOARD_NOT_CHANGED" }));
  }

  async enter() {
    // A keyboard picked just before is still being applied, and becomes active when it is.
    await this.app.keyboardApplied;
    const state = await this.app.rpc("OSConfigurationRpc.getKeyboardState", {}).catch(() => null);
    this.switchKey = SWITCH_KEYS[state?.switchKey] || "";
    if ((state?.layouts?.length || 0) > 1) await this.app.rpc("OSConfigurationRpc.switchKeyboardLayout", { latin: true });
    await this.button?.refresh();
  }

  show(host, { layouts, index }) {
    const active = layouts[index];
    host.hidden = layouts.length < 2 || !active;
    if (host.hidden) return;
    const t = (key, values) => this.app.t(key, values);
    const now = active.latin ? t("You are typing with {name}.", { name: active.name })
      : t("You are typing with {name}. The username and computer name need the letters a to z.", { name: active.name });
    this.words.textContent = `${now} ${this.switchKey ? t("Press {keys} or click the button to change the keyboard.", { keys: t(this.switchKey) }) : t("Click the button to change the keyboard.")}`;
  }

  leave() {
    this.entered = false;
    this.button?.destroy();
    this.button = null;
  }
}
