// The OS dialog for first-party code that is not a DesktopComponentBase (plain helper classes such
// as Chat's timeline or Calendar's month view). Same contract as DesktopComponentBase.showDialog():
// window.AppMageDialog.request() (the shell's session dialog surface, or its trusted native one for
// secrets), awaited. Never window.alert/confirm/prompt: WebKitGTK shows those as its stock GTK
// dialog, and tests/no-script-dialogs-in-client.test.js fails on them.
//
//   import { appDialogs } from "@appmage/app-sdk/component";
//   if (await appDialogs.destructive("Delete this message for everyone? This cannot be undone.",
//       { title: "Delete message", labels: { primary: "Delete", secondary: "Cancel" } })) …
//
// Messages, titles and labels are translation keys; `vars` fills their {placeholders} after
// translation, so a sentence keeps its own word order in every language.

/**
 * The answer of a dialog with its own buttons (`actions`): the pressed button's value. Anything
 * else (Escape, a closed, lost or timed-out dialog) is its Cancel button, or null when it has none,
 * so no caller can take a dismissal for a yes.
 */
export function choiceAnswer(answer, actions) {
  if (!Array.isArray(actions) || !actions.length) return answer;
  const said = answer && typeof answer === "object" ? answer.payload?.value ?? answer.value ?? answer.action : answer;
  const pressed = actions.find((action) => (action.value ?? action.id) === said) || actions.find((action) => action.id === "cancel");
  return pressed ? pressed.value ?? pressed.id : null;
}

class AppDialogs {
  static get log() { return this._log || (this._log = new (globalThis.window?.Logger || class { warn() {} })("AppDialogs")); }

  static t(key, vars = null) {
    const client = globalThis.window?.appClient;
    const text = typeof client?.t === "function" ? client.t(key, vars) : String(key ?? "");
    return vars ? String(text).replace(/\{\{?(\w+)\}?\}/g, (m, k) => (k in vars ? String(vars[k]) : m)) : text;
  }

  static async show(type, message, options = {}) {
    const dialog = globalThis.window?.AppMageDialog;
    const { vars = null, ...rest } = options;
    if (!dialog?.request) {
      // Only outside the OS shell (a plain browser, a test page): there is no OS dialog to show,
      // and WebKit's own is never the fallback. Nothing is confirmed.
      this.log.warn(`No AppMageOS dialog service for a ${type} dialog; treated as cancelled.`);
      return null;
    }
    const labels = rest.labels ? Object.fromEntries(Object.entries(rest.labels).map(([k, v]) => [k, this.t(v)])) : undefined;
    const answer = await dialog.request({
      type,
      ...rest,
      title: this.t(rest.title || "AppMageOS", vars),
      message: this.t(message, vars),
      ...(labels ? { labels } : {}),
    });
    return choiceAnswer(answer, rest.actions);
  }

  static alert(message, options = {}) { return this.show("alert", message, options); }
  static async confirm(message, options = {}) { return Boolean(await this.show("confirm", message, options)); }
  /** The typed text, or null when cancelled. */
  static prompt(message, options = {}) { return this.show("prompt", message, options); }
  /** A confirmation in the destructive style (red primary, focus on Cancel). */
  static async destructive(message, options = {}) { return Boolean(await this.show("destructive", message, { isDestructive: true, ...options })); }
}

export const appDialogs = AppDialogs;
