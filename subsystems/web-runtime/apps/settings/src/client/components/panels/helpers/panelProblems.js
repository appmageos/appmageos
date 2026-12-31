// One way to say that a Settings page could not be read, and that a button's action failed.
//
// A page's main read is not caught in the page: the shell shows SettingsReadGuard's page with Try again. An empty list or an
// invented value in its place ("No cloud drives", "Linux 6.x") tells the person something untrue.
import { escapeHtml } from "@appmage/app-sdk";

/** The block for one card of a page that could not be read. MESSAGE and RETRY are translated already. */
export function cardProblemHtml(message, retry) {
  return `<div class="settings-group glass" role="alert"><div class="settings-row"><span>${escapeHtml(message)}</span><button type="button" class="settings-btn" data-action="retry-card">${escapeHtml(retry)}</button></div></div>`;
}

/**
 * Run an action the person pressed. A failure (an error, or an answer with success or ok false) opens a dialog with
 * FAILURE, a translated sentence (or a function that gives it for the error). True when it worked.
 */
export async function attempt(shell, failure, operation, { button = null, title = "" } = {}) {
  if (button) button.disabled = true;
  try {
    const result = await operation();
    if (result === false || result?.success === false || result?.ok === false) throw Object.assign(new Error(result?.error || "Refused"), { code: result?.code });
    return true;
  } catch (error) {
    if (typeof failure === "function") failure = failure(error);
    shell.log?.warn?.("A Settings action failed", { failure, code: error?.code, error: error?.message });
    if (shell.alertDialog) await shell.alertDialog(failure, { title: title || shell.t("That didn't work"), severity: "error", icon: "error", labels: { primary: shell.t("Close") } });
    else shell.showStatus?.(failure, "error");
    return false;
  } finally {
    if (button) button.disabled = false;
  }
}
