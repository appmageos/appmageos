import { gb, driveLabel } from "./format.js";
import { t } from "./i18n.js";
import { maxAvailableBytes } from "./CoexistencePanel.js";

// Minimum a coexist plan could ever need (root image + the daemon's own
// COEXIST_MIN_VAR_BYTES floor) -- used only to decide whether a disk is
// worth offering an "Install alongside" button for at all. The daemon
// re-derives and enforces the real number itself at plan-creation time;
// this is purely a UI-affordance threshold, never trusted for safety.
export const COEXIST_ROUGH_MIN_BYTES = 8 * 1024 ** 3;

const escapeHtml = value => String(value ?? "")
  .replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
  .replaceAll('"', "&quot;").replaceAll("'", "&#39;");

// A disk is coexist-eligible in the UI sense (separate from the daemon's
// own authoritative CreateCoexistPlan validation) when it already has an
// EFI System Partition and reports at least one recognized OS -- both
// signals that this is a real, already-set-up UEFI machine, not raw
// unpartitioned or legacy-BIOS media (which the daemon refuses outright).
export function isCoexistCandidate(disk) {
  const hasEsp = (disk.children || []).some(child => child.parttype?.toLowerCase() === "c12a7328-f81f-11d2-ba4b-00a0c93ec93b");
  return hasEsp && (disk.detectedOperatingSystems || []).length > 0;
}

// AppMageOS's own root/var/xbootldr already show up in
// detectedOperatingSystems the same generic way any other Linux distro
// does (detect_linux_os() reads /etc/os-release) -- matching on name
// here, rather than re-deriving partition labels client-side, keeps this
// in sync with whatever the daemon's own find_existing_appmageos_partitions()
// actually finds, which is the authoritative check at plan-creation time.
export function isReinstallCandidate(disk) {
  return (disk.detectedOperatingSystems || []).some(os => os.name === "AppMageOS");
}

/** One sentence per reason a drive can't be used (appmage-installerd inventory()). */
export function diskReasonText(reason) {
  switch (reason) {
    case "running-system-source": return t("AppMageOS is running from this drive, so it can't be used.");
    case "read-only": return t("This drive is read-only, so nothing can be written to it.");
    case "too-small": return t("This drive is too small. AppMageOS needs a drive of at least 40 GB.");
    case "contains-mounted-filesystem": return t("Something on this drive is open right now. Close it or remove the drive in the Files app, then select Refresh.");
    case "missing-stable-identity": return t("This drive doesn't report a serial number, so it can't be told apart safely from other drives.");
    default: return t("This drive can't be used for AppMageOS.");
  }
}

export function renderDiskList(disks, { busy = false } = {}) {
  if (!disks.length) return `<div class="installer-empty">${t("No drives were found. Connect a drive and select Refresh.")}</div>`;
  return `<div class="installer-disks">${disks.map(disk => renderDiskCard(disk, { busy })).join("")}</div>`;
}

function renderDiskCard(disk, { busy }) {
  const reinstallCandidate = isReinstallCandidate(disk);
  const coexistCandidate = !reinstallCandidate && isCoexistCandidate(disk) && maxAvailableBytes(disk) >= COEXIST_ROUGH_MIN_BYTES;
  const osNames = (disk.detectedOperatingSystems || []).map(os => os.name);
  const reasonText = (disk.ineligibleReasons || []).map(diskReasonText).join(" ");
  const name = driveLabel(disk);
  return `
    <article class="installer-disk ${disk.eligible ? "" : "disabled"}">
      <div class="installer-disk-icon"><i class="bi ${disk.removable ? "bi-usb-drive" : "bi-device-ssd"}"></i></div>
      <div class="installer-disk-main">
        <strong>${escapeHtml(name)}</strong>
        <span>${escapeHtml(osNames.length ? t("{size} · Has {systems}", { size: gb(disk.size), systems: osNames.join(", ") }) : gb(disk.size))}</span>
        ${(disk.ineligibleReasons || []).length ? `<small>${escapeHtml(reasonText)}</small>` : (osNames.length ? `<small class="installer-disk-free">${escapeHtml(t("{size} free", { size: gb(disk.estimatedFreeBytes) }))}</small>` : "")}
      </div>
      <div class="installer-disk-actions">
        ${reinstallCandidate ? `<button class="installer-button primary" data-plan-reinstall="${escapeHtml(disk.stableId)}" ${busy ? "disabled" : ""}>${t("Reinstall AppMageOS")}</button>` : ""}
        ${coexistCandidate ? `<button class="installer-button primary" data-plan-coexist="${escapeHtml(disk.stableId)}" ${busy ? "disabled" : ""}>${escapeHtml(t("Install alongside {name}", { name: osNames[0] }))}</button>` : ""}
        <button class="installer-button ${coexistCandidate || reinstallCandidate ? "" : "primary"}" data-plan-target="${escapeHtml(disk.stableId)}" ${disk.eligible && !busy ? "" : "disabled"}>${t("Erase &amp; install")}</button>
      </div>
    </article>`;
}

export function attachDiskListEvents(root, { onPlanErase, onPlanCoexist, onPlanReinstall }) {
  root.querySelectorAll("[data-plan-target]").forEach(button => {
    button.addEventListener("click", () => onPlanErase(button.dataset.planTarget));
  });
  root.querySelectorAll("[data-plan-coexist]").forEach(button => {
    button.addEventListener("click", () => onPlanCoexist(button.dataset.planCoexist));
  });
  root.querySelectorAll("[data-plan-reinstall]").forEach(button => {
    button.addEventListener("click", () => onPlanReinstall(button.dataset.planReinstall));
  });
}
