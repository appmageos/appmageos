import { escapeHtml } from "@appmage/app-sdk";

/** What could not be loaded, in plain words, with Try again. `t` is the app's translator. */
export function loadProblemHtml(text, t) {
  return `<i class="bi bi-exclamation-triangle" aria-hidden="true"></i><span>${escapeHtml(t(text))}</span><button type="button">${escapeHtml(t("Try again"))}</button>`;
}
