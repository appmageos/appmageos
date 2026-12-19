// Every first-party page (ApplicationClient installs this): window.alert/confirm/prompt never reach
// WebKitGTK's stock GTK dialog by way of our own code.
//
// - alert() needs no answer, so it is shown through the OS dialog (window.AppMageDialog.alert) and
//   returns at once. The page is no longer blocked while it shows.
// - confirm() and prompt() must return their answer synchronously, which no async dialog can do.
//   They still go to WebKit, and the shell answers WebKit's script-dialog with its own themed OS
//   dialog (bridge.rs route_script_dialogs). Each such call is logged with its caller, so it is
//   found and changed to this.confirmDialog()/appDialogs.confirm() (awaited); the static test
//   tests/no-script-dialogs-in-client.test.js fails the build on one in our source.

const INSTALLED = Symbol.for("appmage.scriptDialogGuard");

class ScriptDialogGuard {
  static get log() { return this._log || (this._log = new (globalThis.window?.Logger || class { warn() {} info() {} })("ScriptDialogGuard")); }

  static caller() {
    const stack = String(new Error().stack || "").split("\n").map((l) => l.trim()).filter(Boolean);
    return stack.find((l) => !l.includes("ScriptDialogGuard")) || "unknown";
  }

  static install(win = globalThis.window, { logger = null } = {}) {
    if (!win || win[INSTALLED]) return false;
    if (logger) this._log = logger;
    const native = { alert: win.alert, confirm: win.confirm, prompt: win.prompt };
    const guard = this;
    win.alert = function alertThroughOsDialog(message) {
      const dialog = win.AppMageDialog;
      guard.log.warn("window.alert() called; shown through the OS dialog. Use alertDialog()/appDialogs.alert() instead.", { caller: guard.caller() });
      if (dialog?.alert) {
        dialog.alert(String(message ?? ""), { title: "AppMageOS" }).catch((error) => guard.log.warn("OS dialog for alert() failed", { error: error?.message || String(error) }));
        return undefined;
      }
      return native.alert?.call(win, message);
    };
    win.confirm = function confirmNeedsAnAnswer(message) {
      guard.log.warn("window.confirm() called synchronously; the shell answers it with its OS dialog. Use await confirmDialog()/appDialogs.confirm() instead.", { caller: guard.caller() });
      return native.confirm ? native.confirm.call(win, message) : false;
    };
    win.prompt = function promptNeedsAnAnswer(message, defaultValue) {
      guard.log.warn("window.prompt() called synchronously; the shell answers it with its OS dialog. Use await promptDialog()/appDialogs.prompt() instead.", { caller: guard.caller() });
      return native.prompt ? native.prompt.call(win, message, defaultValue) : null;
    };
    win[INSTALLED] = native;
    return true;
  }
}

export const installScriptDialogGuard = (win, options) => ScriptDialogGuard.install(win, options);
