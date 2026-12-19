// "Encrypt this computer" on Review (no "(recommended)" while it is off by default) (disk-encryption-and-home-storage.md
// D1, §5.1, §7 Installer, §8 wording). The daemon decides what this machine can do (a working TPM2,
// checked once at plan time) and says so in the plan's `encryption`:
//   { available, enabled, reason: null | "no-tpm" | "tpm-not-working" | "portable" | "declined" | "kept" }
// The page never probes hardware itself. With a TPM2 the choice is a switch, on by default; without
// one nothing is asked and the page says so plainly; a USB drive and a kept drive show their state.
// None of these words mention LUKS, TPM, PCR or slots (First-Run §4).
import { t } from "./i18n.js";

const escapeHtml = value => String(value ?? "")
  .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");

/** The plan's encryption state, or null for a plan made before encryption was offered (no row then). */
export function planEncryption(plan) {
  const value = plan?.encryption;
  return value && typeof value === "object" ? value : null;
}

/** Review's summary value for the drive's encryption. */
export function encryptionSummaryText(plan) {
  const enc = planEncryption(plan);
  if (!enc) return "";
  if (enc.reason === "portable") return t("Not encrypted (USB drive)");
  if (enc.enabled) return t("Encrypted (unlocks automatically)");
  if (enc.reason === "no-tpm") return t("Not encrypted (this computer has no security chip)");
  if (enc.reason === "tpm-not-working") return t("Not encrypted (this computer's security chip isn't working)");
  return t("Not encrypted");
}

/**
 * The notice under Review's summary: the switch when the machine can encrypt, else the plain
 * reason (no question asked). A kept drive shows only the summary row.
 */
export function renderEncryptionChoice(plan, { busy = false } = {}) {
  const enc = planEncryption(plan);
  if (!enc || enc.reason === "kept") return "";
  if (enc.available) {
    const on = Boolean(enc.enabled);
    const help = on
      ? t("Everything you keep on this computer is locked to its security chip. It opens by itself when the computer starts. If the chip ever can't open it, you'll need the recovery key.")
      : t("Your files won't be encrypted, so anyone who takes the drive out of this computer can read them. Turn this on to lock them to this computer; you'll then need to keep a recovery key safe.");
    return `<div class="installer-notice${on ? "" : " warning"}" data-testid="installer-encryption-row"><i class="bi ${on ? "bi-shield-lock-fill" : "bi-shield-exclamation"}" aria-hidden="true"></i>
      <div><label class="installer-encryption-switch" for="installer-encrypt"><strong>${escapeHtml(t("Encrypt this computer"))}</strong></label><p id="installer-encrypt-help">${escapeHtml(help)}</p></div>
      <input type="checkbox" role="switch" class="installer-carry-toggle" id="installer-encrypt" data-testid="installer-encrypt-switch" aria-describedby="installer-encrypt-help" ${on ? "checked" : ""} ${busy ? "disabled" : ""}></div>`;
  }
  const text = enc.reason === "portable"
    ? t("A USB drive is not encrypted. Anyone who has the drive can read the files on it.")
    : enc.reason === "tpm-not-working"
      ? t("This computer's security chip isn't working, so AppMageOS won't encrypt its drive.")
      : t("This computer has no security chip, so AppMageOS won't encrypt its drive. Your files are protected by your password while AppMageOS is running.");
  return `<div class="installer-notice" role="note" data-testid="installer-encryption-row"><i class="bi bi-shield" aria-hidden="true"></i><p>${escapeHtml(text)}</p></div>`;
}

/** The switch's change: ON is the new choice; the caller makes a new plan with it. */
export function attachEncryptionEvents(root, onChange) {
  const input = root?.querySelector?.("#installer-encrypt");
  input?.addEventListener?.("change", () => onChange(Boolean(input.checked)));
}
