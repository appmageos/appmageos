// Step 1 "How to install" (install flow, 2026-12-16): one card per way to install on this computer,
// the recommended one preselected; drives that can't be used are listed with their reason
//. The daemon re-checks everything at plan time; this only decides what to offer.
import { escapeHtml } from "@appmage/app-sdk";
import { driveName, gb } from "./format.js";
import { t } from "./i18n.js";
import { installerErrorSentence } from "./installerErrors.js";
import { isCoexistCandidate, isReinstallCandidate, diskReasonText } from "./DiskTargetSelector.js";

export { diskReasonText };
import { roomForAppMageOS, ROUGH_REQUIRED_BYTES } from "./CoexistencePanel.js";


/** The drive's name as a person sees it. */
// The one drive name ("QEMU HARDDISK · 34.4 GB"), shared with the picker and the confirmation.
export { driveName };

/** What erasing a LUKS or LVM drive also deletes. */
export function eraseWarningText(warning) {
  if (warning === "luks") return t("This drive is encrypted. Erasing it deletes everything in it, including what you can't see without its password.");
  if (warning === "lvm") return t("This drive holds LVM volumes. Erasing it deletes all of them.");
  return "";
}

function osNames(disk) {
  return (disk.detectedOperatingSystems || []).map(os => os.name).filter(name => name !== "AppMageOS").join(", ");
}

/** Its card waits for the installer service's look at the other system (OsInstallerApp.checkAlongside). */
export const awaitsCheck = disk => Boolean(disk.alongside?.checking) && roomForAppMageOS(disk) >= ROUGH_REQUIRED_BYTES;

/** Erasing this drive loses another system, or content that couldn't be looked into. */
const holdsMore = disk => Boolean((disk.detectedOperatingSystems || []).length || (disk.eraseWarnings || []).length);

/**
 * The ways to install here: { options: [{ id, kind, stableId?, disk?, recommended, available, note? }],
 * unavailable: [{ disk, reasons }] }. kinds: reinstall-keep, reinstall-reset, coexist, erase, portable, manual.
 */
export function installOptions(disks = [], status = {}) {
  const options = [];
  const unavailable = [];
  for (const disk of disks) {
    const reasons = disk.ineligibleReasons || [];
    if (reasons.includes("running-system-source")) { unavailable.push({ disk, reasons }); continue; }
    const before = options.length;
    if (isReinstallCandidate(disk)) {
      options.push({ id: `reinstall-keep:${disk.stableId}`, kind: "reinstall-keep", stableId: disk.stableId, disk });
      options.push({ id: `reinstall-reset:${disk.stableId}`, kind: "reinstall-reset", stableId: disk.stableId, disk });
    } else if (isCoexistCandidate(disk) && !(disk.eraseWarnings || []).length) {
      // Too little room, or the installer service would refuse (disk.alongside): the card stays and says why, but can't be chosen.
      options.push({ id: `coexist:${disk.stableId}`, kind: "coexist", stableId: disk.stableId, disk, available: !disk.alongside?.refused && !disk.alongside?.checking && roomForAppMageOS(disk) >= ROUGH_REQUIRED_BYTES });
    }
    if (disk.eligible) options.push({ id: `erase:${disk.stableId}`, kind: "erase", stableId: disk.stableId, disk });
    if (options.length === before && reasons.length) unavailable.push({ disk, reasons });
  }
  options.push({ id: "portable", kind: "portable", available: Boolean(status?.portableSetupAvailable) });
  // The last cards, never the recommended ones: a drive that has partitions to choose from.
  for (const disk of disks) {
    if (disk.eligible && (disk.children || []).some(child => child.type === "part")) options.push({ id: `manual:${disk.stableId}`, kind: "manual", stableId: disk.stableId, disk });
  }
  for (const option of options) if (option.available === undefined) option.available = true;
  // Erasing another system is offered, never recommended: then the person has to choose it.
  const fits = (o, kinds) => o.available && kinds.includes(o.kind) && !(o.kind === "erase" && holdsMore(o.disk));
  const pick = kinds => options.find(o => fits(o, kinds) && !o.disk?.removable) || options.find(o => fits(o, kinds));
  // While a drive that may become the recommended one is still being checked, nothing is: the answer must not change a choice.
  const waiting = options.some(o => o.kind === "coexist" && awaitsCheck(o.disk));
  const recommended = pick(["reinstall-keep"]) || (waiting ? null : pick(["coexist"]) || pick(["erase"]) || pick(["portable"]));
  if (recommended) recommended.recommended = true;
  return { options, unavailable };
}

const unusableStick = () => t("This USB drive can't keep your files and settings. Write the AppMageOS image to it again to use this option.");
const PORTABLE_REASONS = {
  "boot-media-read-only": () => t("This USB drive is read-only, so nothing can be saved on it."),
  // appmage-installerd portable_media_status(): the stick can't hold the update slots and var.
  "drive-too-small": () => t("This USB drive is too small to install on. Use one of at least 64 GB."),
  "data-partition-not-mounted": unusableStick,
  "data-partition-invalid": unusableStick,
  "data-partition-not-on-boot-media": unusableStick,
  "already-configured": () => t("This USB drive is already configured. Restart to sign in.")
};
const portableReason = reason => (Object.hasOwn(PORTABLE_REASONS, String(reason)) ? PORTABLE_REASONS[reason]() : t("This option works only when AppMageOS runs from a USB drive."));

/** The card's icon, title and line for an option. */
export function optionText(option, status = {}) {
  const disk = option.disk;
  switch (option.kind) {
    case "reinstall-keep": return { icon: "bi-arrow-repeat", title: t("Reinstall AppMageOS and keep your files"), line: t("On {drive}. Your files, apps and settings stay; only the system is replaced.", { drive: driveName(disk) }) };
    case "reinstall-reset": return { icon: "bi-arrow-counterclockwise", title: t("Reinstall AppMageOS and erase everything"), line: t("On {drive}. All files, apps and settings of the earlier installation are deleted.", { drive: driveName(disk) }) };
    case "coexist": return { icon: "bi-layout-split", title: t("Install alongside {system}", { system: osNames(disk) || t("the other system") }), line: disk.alongside?.refused
      ? installerErrorSentence(disk.alongside.refused, { disk, note: status?.hibernationNote })
      : awaitsCheck(disk) ? t("Checking…")
      : !option.available
      ? t("AppMageOS needs {needed}, and only {size} can be made free next to {system}. Choose another option or drive.", { needed: gb(ROUGH_REQUIRED_BYTES), size: gb(roomForAppMageOS(disk)), system: osNames(disk) || t("the other system") })
      : t("On {drive}. {system} stays; you choose how much space AppMageOS gets.", { drive: driveName(disk), system: osNames(disk) || t("the other system") }) };
    case "erase": return { icon: "bi-device-ssd", title: t("Erase {drive} and install", { drive: driveName(disk) }), line: (disk.detectedOperatingSystems || []).length
      ? t("Everything on this drive is deleted, including {system}.", { system: (disk.detectedOperatingSystems || []).map(os => os.name).join(", ") })
      : t("Everything on this drive is deleted.") };
    case "portable": return { icon: status?.systemDrive === "virtual" ? "bi-device-ssd-fill" : "bi-usb-drive-fill", title: t("Keep using this USB drive"), line: option.available
      ? t("Save your files, apps and settings on this drive and take AppMageOS with you.")
      : portableReason(status?.portableSetupReason) };
    case "manual": return { icon: "bi-sliders", title: t("Choose partitions yourself"), line: t("On {drive}. You decide which partitions are kept, used or formatted.", { drive: driveName(disk) }) };
    default: return { icon: "bi-question-circle", title: "", line: "" };
  }
}

export function renderInstallOptions({ options, unavailable }, selectedId, status = {}, { busy = false, unread = false } = {}) {
  const cards = options.map(option => {
    const text = optionText(option, status);
    const selected = option.id === selectedId;
    const warnings = option.kind === "erase" ? (option.disk.eraseWarnings || []).map(eraseWarningText).filter(Boolean) : [];
    return `<label class="installer-option ${selected ? "selected" : ""} ${option.available ? "" : "disabled"}" data-option-card="${escapeHtml(option.id)}">
      <input type="radio" name="install-option" value="${escapeHtml(option.id)}" ${selected ? "checked" : ""} ${option.available && !busy ? "" : "disabled"}>
      <i class="bi ${escapeHtml(text.icon)}" aria-hidden="true"></i>
      <span class="installer-option-text"><strong>${/* label-ok: our own names of the choices */ escapeHtml(text.title)}${option.recommended ? ` <span class="installer-recommended">${t("Recommended")}</span>` : ""}</strong>
        <small>${escapeHtml(text.line)}</small>
        ${option.kind === "coexist" && option.disk.alongside?.refused ? `<button type="button" class="installer-link-button" data-check-alongside ${busy ? "disabled" : ""}>${t("Check again")}</button>` : ""}
        ${warnings.map(warning => `<small class="installer-option-warning"><i class="bi bi-exclamation-triangle-fill"></i> ${escapeHtml(warning)}</small>`).join("")}</span>
    </label>`;
  }).join("");
  const unusable = unavailable.length ? `<details class="installer-unavailable" ${options.filter(o => o.available && o.kind !== "portable").length ? "" : "open"}>
      <summary>${escapeHtml(t("Drives that can't be used ({n})", { n: unavailable.length }))}</summary>
      <ul>${unavailable.map(({ disk, reasons }) => `<li><strong>${escapeHtml(driveName(disk))}</strong><span>${reasons.map(r => escapeHtml(diskReasonText(r))).join(" ")}</span></li>`).join("")}</ul>
    </details>` : "";
  const none = options.some(o => o.available && o.kind !== "portable") ? ""
    : unread ? `<div class="installer-notice warning" role="alert"><i class="bi bi-exclamation-triangle-fill" aria-hidden="true"></i><span>${t("The drives of this computer could not be read. Select Refresh to try again.")}</span></div>`
    : `<div class="installer-empty">${t("No drive on this computer can be used. Connect a drive and select Refresh.")}</div>`;
  return `<div class="installer-options" data-human-only role="radiogroup" aria-label="${t("How to install")}">${cards}</div>${none}${unusable}`;
}

export function attachInstallOptionEvents(root, onSelect, onCheckAgain) {
  root.querySelectorAll("[data-check-alongside]").forEach(button => button.addEventListener("click", event => { event.preventDefault(); onCheckAgain?.(); }));
  root.querySelectorAll('input[name="install-option"]').forEach(input => {
    input.addEventListener("change", () => { if (input.checked) onSelect(input.value); });
  });
}
