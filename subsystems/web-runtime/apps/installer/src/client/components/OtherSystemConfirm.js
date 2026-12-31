// An encrypted system can't be looked into, so nobody but the person can say that it was shut down
// completely (installer-other-systems.md). The box starts empty every time, is never remembered, and
// answers only for this: a system that is known to be hibernated is refused by the installer service.
import { escapeHtml } from "@appmage/app-sdk";
import { t } from "./i18n.js";

const typeOf = part => String(part?.fstype || "").toLowerCase();

/** "windows", "linux" or null: the encrypted system among the partitions that stay. */
export function encryptedSystem(parts = []) {
  if (parts.some(part => typeOf(part) === "bitlocker")) return "windows";
  return parts.some(part => typeOf(part) === "crypto_luks") ? "linux" : null;
}

export function renderShutDownConfirm(kind, checked = false) {
  if (!kind) return "";
  const text = kind === "windows"
    ? t("Windows on this drive is encrypted, so the installer can't check whether it was shut down completely. If it is hibernated or was closed with Fast Startup, installing can damage its files. In Windows, hold Shift while you choose Shut down.")
    : t("A system on this drive is encrypted, so the installer can't check whether it was shut down completely. If it is hibernated, installing can damage its files. Start it and choose Shut down.");
  const label = kind === "windows" ? t("I held Shift and shut Windows down completely") : t("I shut the other system down completely");
  return `<div class="installer-notice warning" data-human-only data-testid="installer-shut-down-confirm"><i class="bi bi-shield-exclamation" aria-hidden="true"></i>
    <div><p id="installer-shut-down-text">${escapeHtml(text)}</p>
    <label class="installer-shut-down-label"><input type="checkbox" id="installer-shut-down" aria-describedby="installer-shut-down-text" ${checked === true ? "checked" : ""}> <span>${escapeHtml(label)}</span></label></div></div>`;
}

export function attachShutDownConfirm(root, onChange) {
  const box = root?.querySelector?.("#installer-shut-down");
  box?.addEventListener?.("change", () => onChange(box.checked === true));
}

/** The firmware's note of a hibernated system whose memory is on no connected drive (status.hibernationNote). */
export function renderGoneConfirm(note, checked = false) {
  if (note?.state !== "gone") return "";
  const text = t("This computer holds a note that {system} is hibernated, but none of the connected drives has its saved memory. If that system still exists, installing can damage its files. Connect its drive, start it and choose Shut down.", { system: note.system || t("another system") });
  return `<div class="installer-notice warning" data-human-only data-testid="installer-system-gone-confirm"><i class="bi bi-moon-stars" aria-hidden="true"></i>
    <div><p id="installer-system-gone-text">${escapeHtml(text)}</p>
    <label class="installer-shut-down-label"><input type="checkbox" id="installer-system-gone" aria-describedby="installer-system-gone-text" ${checked === true ? "checked" : ""}> <span>${escapeHtml(t("That system is gone, or its drive isn't connected"))}</span></label></div></div>`;
}

export function attachGoneConfirm(root, onChange) {
  const box = root?.querySelector?.("#installer-system-gone");
  box?.addEventListener?.("change", () => onChange(box.checked === true));
}

/** Review's sentence for an EFI partition that carries an earlier power cut's mark and nothing else. */
export function renderEfiMarkNote(plan) {
  return plan?.efiPartitionMarked === true ? `<p class="installer-muted" data-testid="installer-efi-mark">${escapeHtml(t("The EFI partition still carries the mark of an earlier power cut; a check found nothing else wrong with it."))}</p>` : "";
}
