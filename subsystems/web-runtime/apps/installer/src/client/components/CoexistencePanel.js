import { escapeHtml } from "@appmage/app-sdk";
import { gb } from "./format.js";
import { t } from "./i18n.js";
import { BITLOCKER_NOTICE } from "./ManualPartitionsPanel.js";

// Mirrors the daemon's minimum (appmage-installerd.py): two
// SYSTEM_SLOT_BYTES root slots (10 GiB each), two SYSTEM_SLOT_VERITY_BYTES
// verity slots (128 MiB each), COEXIST_MIN_VAR_BYTES (15 GiB) and
// COEXIST_XBOOTLDR_BYTES (1 GiB) = 36.25 GiB
// (image-size-and-partition-layout.md §5). The daemon re-derives and
// enforces the real number at plan-creation time -- this is only a
// client-side default/slider bound, never the safety boundary itself. Kept
// a little above the real sum so it stays a true upper-bound default.
export const ROUGH_REQUIRED_BYTES = 37 * 1024 ** 3;
// Mirrors the daemon's SHRINK_MIN_REMAINING_BYTES exactly (see
// appmage-installerd.py) so the slider's own bound already reflects the
// real safety floor instead of surprising the user with a server-side
// rejection after they've picked a value.
export const SHRINK_MIN_REMAINING_BYTES = 20 * 1024 ** 3;
// Mirrors the daemon's COEXIST_FREE_SPACE_MARGIN_BYTES exactly (see
// appmage-installerd.py) -- the daemon always subtracts this from
// available space at plan-creation time (GPT/alignment headroom), so a
// shrink computed to land EXACTLY on the requested amount, with zero
// slack, would always be rejected server-side by exactly this much.
export const COEXIST_FREE_SPACE_MARGIN_BYTES = 64 * 1024 ** 2;
/** A Windows drive locked with BitLocker stays, but its start-up checks notice the new menu. */
export const hasBitLocker = disk => (disk?.children || []).some(child => String(child.fstype || "").toLowerCase() === "bitlocker");
const bitLockerNotice = disk => (hasBitLocker(disk) ? `<div class="installer-notice warning" role="note" data-testid="installer-bitlocker"><i class="bi bi-key" aria-hidden="true"></i><p>${escapeHtml(BITLOCKER_NOTICE())}</p></div>` : "");
/**
 * What the installer service offers for this drive: the sizes it has tried with the rule that the plan and the
 * installation place partitions by (appmage-installerd.py alongside_space()), each with the new size of the other
 * system's partition. The size page shows only these. Without it (the drive is still being checked, so nothing can be
 * chosen yet) the sums below only estimate the room.
 */
const offeredSpace = disk => disk?.alongside?.space || null;
const SHRINKABLE_FSTYPES = new Set(["ntfs", "ext4", "ext3", "ext2", "btrfs"]);

export function shrinkCandidates(disk) {
  const osPartitions = new Set((disk.detectedOperatingSystems || []).map(os => os.partition));
  const offered = offeredSpace(disk);
  return (disk.children || [])
    .filter(child => !offered || child.path === offered.partition)
    .filter(child => child.type === "part" && osPartitions.has(child.path) && SHRINKABLE_FSTYPES.has(String(child.fstype || "").toLowerCase()))
    .map(child => ({
      partition: child.path,
      label: child.label || child.path,
      fstype: child.fstype,
      sizeBytes: child.size,
      maxShrinkToBytes: child.size - SHRINK_MIN_REMAINING_BYTES
    }))
    .filter(candidate => candidate.maxShrinkToBytes > 0)
    .sort((a, b) => b.sizeBytes - a.sizeBytes || a.partition.localeCompare(b.partition));
}

export function clampBytes(value, min, max) {
  const n = Number(value) || 0;
  return Math.min(Math.max(n, min), Math.max(min, max));
}

// The single source of truth this whole panel now drives off: how much
// space AppMageOS gets. Everything else -- whether a shrink happens at
// all, and by how much -- is DERIVED from this one number, never stored
// or adjusted independently. Regression, confirmed live 2026-08-20: two
// separately-adjustable sliders ("AppMageOS gets" and "Shrink X to")
// could silently desync (one showing 24.0 GiB while the usage bar, driven
// by the other, showed 20.5 GiB) -- the plan actually submitted didn't
// match what was displayed, and the daemon correctly rejected it as too
// small. A single control makes that class of bug structurally
// impossible: there's only one number to be wrong.
export function computeShrink(disk, useFreeSpaceBytes) {
  const candidates = shrinkCandidates(disk);
  const freeBytes = Math.max(Number(disk.estimatedFreeBytes || 0), 0);
  if (!candidates.length || useFreeSpaceBytes <= freeBytes - COEXIST_FREE_SPACE_MARGIN_BYTES) return null;
  const candidate = candidates[0];
  // + the daemon's own margin: it always subtracts COEXIST_FREE_SPACE_MARGIN_BYTES
  // from available space at plan-creation time, so shrinking to land
  // EXACTLY on useFreeSpaceBytes with zero slack would always be
  // rejected as "exceeds what's actually available" by exactly that
  // amount. Confirmed live 2026-08-21: selecting the full proposed
  // amount and continuing failed with "target too small" every time,
  // for exactly this reason.
  const neededFromShrink = useFreeSpaceBytes - freeBytes + COEXIST_FREE_SPACE_MARGIN_BYTES;
  const toBytes = clampBytes(Math.floor(candidate.sizeBytes - neededFromShrink), SHRINK_MIN_REMAINING_BYTES, candidate.sizeBytes - 1);
  return { partition: candidate.partition, fromBytesApprox: candidate.sizeBytes, toBytes };
}

// The most AppMageOS could ever get on this disk: existing free space,
// plus whatever the single largest shrink candidate could free up.
//
// Regression, confirmed live 2026-08-21: this used to compute
// `c.sizeBytes - c.maxShrinkToBytes`, which algebraically simplifies to
// exactly SHRINK_MIN_REMAINING_BYTES every time (maxShrinkToBytes is
// itself `c.sizeBytes - SHRINK_MIN_REMAINING_BYTES`, so subtracting it
// back out just cancels sizeBytes) -- a flat 20GiB "available from
// shrink" no matter how big the actual candidate partition was. A real
// 45GiB Ubuntu partition can free up to 25GiB (down to the 20GiB
// floor), not a flat 20GiB -- this under-reported real availability on
// every disk, visibly matching a live screenshot showing "24.5 GiB
// available" when the real number was several GiB higher.
export function maxAvailableBytes(disk) {
  const offered = offeredSpace(disk);
  if (offered) return offered.choices.at(-1)?.bytes ?? offered.roomBytes;
  const candidates = shrinkCandidates(disk);
  const maxFreedByShrink = candidates.reduce((max, c) => Math.max(max, c.sizeBytes - SHRINK_MIN_REMAINING_BYTES), 0);
  return Math.max(Number(disk.estimatedFreeBytes || 0), 0) + maxFreedByShrink;
}

/** The smallest and largest size the slider goes to, and its step. */
function sliderRange(disk) {
  const offered = offeredSpace(disk);
  const max = roomForAppMageOS(disk);
  if (offered?.choices.length) return { min: offered.choices[0].bytes, max, step: offered.stepBytes };
  return { min: ROUGH_REQUIRED_BYTES, max: Math.max(max, ROUGH_REQUIRED_BYTES), step: 1024 ** 3 };
}

/** The most AppMageOS can get next to the other system. */
export function roomForAppMageOS(disk) {
  if (offeredSpace(disk)) return maxAvailableBytes(disk);
  return Math.max(Math.floor(maxAvailableBytes(disk)) - COEXIST_FREE_SPACE_MARGIN_BYTES, 0);
}

/** The offered size nearest to BYTES, with the shrink it needs. */
function strategyFor(disk, bytes) {
  const offered = offeredSpace(disk);
  if (!offered?.choices.length) return { useFreeSpaceBytes: bytes, shrink: computeShrink(disk, bytes) };
  const choice = offered.choices.reduce((best, one) => (Math.abs(one.bytes - bytes) < Math.abs(best.bytes - bytes) ? one : best));
  const partition = (disk.children || []).find(child => child.path === offered.partition);
  return {
    useFreeSpaceBytes: choice.bytes,
    shrink: choice.toBytes ? { partition: offered.partition, fromBytesApprox: Number(partition?.size || 0), toBytes: choice.toBytes } : null
  };
}

export function defaultStrategy(disk) {
  const offered = offeredSpace(disk);
  if (offered) {
    // The most that leaves the other system as it is; else three times the minimum, like below.
    const unchanged = offered.choices.filter(choice => !choice.toBytes).at(-1);
    return strategyFor(disk, unchanged?.bytes ?? (offered.choices.length ? ROUGH_REQUIRED_BYTES * 3 : offered.roomBytes));
  }
  // Never exceeds what's actually achievable (free space + best possible
  // shrink) -- proposing more would silently mislead the user, even
  // though the daemon would ultimately reject it too. Floors at the
  // required minimum only when that's actually achievable; when it
  // isn't, this correctly proposes less than the minimum, which
  // canConfirmStrategy() then correctly refuses to let the user proceed
  // with, surfacing the real "not enough space" constraint instead of
  // hiding it behind an inflated default.
  const available = Math.max(Math.floor(maxAvailableBytes(disk)) - COEXIST_FREE_SPACE_MARGIN_BYTES, 0);
  const lowerBound = Math.min(ROUGH_REQUIRED_BYTES, available);
  // Existing free space that covers the minimum is sufficient. A larger
  // suggested size must not silently opt the user into shrinking another OS.
  const free = Math.max(Math.floor(Number(disk.estimatedFreeBytes || 0)) - COEXIST_FREE_SPACE_MARGIN_BYTES, 0);
  const desired = Math.min(available, free >= ROUGH_REQUIRED_BYTES ? free : ROUGH_REQUIRED_BYTES * 3);
  const useFreeSpaceBytes = Math.max(desired, lowerBound);
  return { useFreeSpaceBytes, shrink: computeShrink(disk, useFreeSpaceBytes) };
}

// Whether this split can go ahead. The person confirms it in Install now's dialog (no Review
// acknowledgement box since 2026-12-16).
export function canConfirmStrategy({ strategy }) {
  if (!strategy || !Number.isFinite(strategy.useFreeSpaceBytes) || strategy.useFreeSpaceBytes < ROUGH_REQUIRED_BYTES) return false;
  if (strategy.shrink && !(strategy.shrink.toBytes < strategy.shrink.fromBytesApprox)) return false;
  return true;
}


// The existing OS's own partition size, right now (post-shrink if a
// shrink is selected) -- sourced the same way the shrink note computes
// its own number, specifically so the two can never disagree. Falls
// back to summing every partition detectedOperatingSystems points at
// (covers a disk with no shrinkable candidate at all, e.g. a
// filesystem type this UI doesn't know how to shrink) rather than
// guessing from a residual disk-size subtraction.
function otherOsBytes(disk, strategy) {
  if (strategy.shrink) return strategy.shrink.toBytes;
  const candidates = shrinkCandidates(disk);
  if (candidates.length) return candidates[0].sizeBytes;
  const osPartitions = new Set((disk.detectedOperatingSystems || []).map(os => os.partition));
  const total = (disk.children || [])
    .filter(child => osPartitions.has(child.path))
    .reduce((sum, child) => sum + Number(child.size || 0), 0);
  return total;
}

export function diskUsageSegments(disk, strategy) {
  const totalSize = Math.max(Number(disk.size || 0), 1);
  const shrinkFreed = strategy.shrink ? (strategy.shrink.fromBytesApprox - strategy.shrink.toBytes) : 0;
  const totalAvailable = Number(disk.estimatedFreeBytes || 0) + shrinkFreed;
  // Regression, confirmed live 2026-08-20: this used to be a residual
  // (totalSize - free - shrinkFreed), which silently folds the ESP and
  // any other non-OS overhead into "Ubuntu's" own size -- e.g. showing
  // "Ubuntu 22.04 LTS · 26.0 GiB" in the legend right next to a shrink
  // note that (correctly) said "shrink ubuntu-root down to 25.5 GiB"
  // for the exact same state. Same single-source-of-truth problem the
  // two-slider fix was supposed to eliminate, just relocated to two
  // differently-rounded/differently-scoped numbers instead of two
  // separately-adjustable controls. usedByOther is still the residual
  // (correct for the BAR'S visual width -- ESP genuinely isn't free or
  // AppMageOS's), but the TEXT LABEL now shows the OS's own partition
  // size specifically, matching the shrink note exactly.
  const usedByOther = Math.max(totalSize - Number(disk.estimatedFreeBytes || 0) - shrinkFreed, 0);
  const appmageBytes = Math.min(strategy.useFreeSpaceBytes, totalAvailable);
  const remainingFree = Math.max(totalAvailable - appmageBytes, 0);
  const pct = bytes => Math.max((bytes / totalSize) * 100, 0);
  return {
    usedByOther, otherOsBytes: otherOsBytes(disk, strategy), appmageBytes, remainingFree,
    usedPct: pct(usedByOther), appmagePct: pct(appmageBytes), freePct: pct(remainingFree)
  };
}

function renderDiskUsageBar(disk, strategy) {
  const seg = diskUsageSegments(disk, strategy);
  const osLabel = escapeHtml((disk.detectedOperatingSystems || []).map(os => os.name).join(", ") || t("Existing system"));
  return `<div class="installer-disk-usage">
    <div class="installer-disk-usage-bar" role="img" aria-label="${t("Disk space allocation")}">
      <div class="segment used" data-usage-used style="inline-size:${seg.usedPct.toFixed(3)}%" title="${osLabel}"></div>
      <div class="segment appmage" data-usage-appmage style="inline-size:${seg.appmagePct.toFixed(3)}%" title="${t("AppMageOS")}"></div>
      <div class="segment free" data-usage-free style="inline-size:${seg.freePct.toFixed(3)}%" title="${t("Free space")}"></div>
    </div>
    <div class="installer-disk-usage-legend">
      <span><i class="installer-usage-dot used"></i>${osLabel} &middot; <span data-usage-used-label>${escapeHtml(gb(seg.otherOsBytes))}</span></span>
      <span><i class="installer-usage-dot appmage"></i>${t("AppMageOS")} &middot; <span data-usage-appmage-label>${escapeHtml(gb(seg.appmageBytes))}</span></span>
      <span><i class="installer-usage-dot free"></i>${t("Free space")} &middot; <span data-usage-free-label>${escapeHtml(gb(seg.remainingFree))}</span></span>
    </div>
  </div>`;
}

const shrinkNoteText = (candidate, strategy) => (strategy.shrink
  ? t("To make room, {partition} is made smaller, to {size}. Everything on it is kept.", { partition: candidate.label, size: gb(strategy.shrink.toBytes) })
  : t("There is enough free space already, so {partition} is not changed. Moving the slider further right makes it smaller to give AppMageOS more room.", { partition: candidate.label }));

// "Not touched" only while no partition of the other system is made smaller.
const untouchedTitle = (system, strategy) => (strategy.shrink ? t("{system} will not be erased", { system }) : t("Your existing system is not touched"));
const systemLabel = disk => (disk.detectedOperatingSystems || []).map(os => os.name).join(", ") || t("Your existing system");

export function renderStrategyForm(disk, strategy) {
  const candidates = shrinkCandidates(disk);
  const osLabel = systemLabel(disk);
  const totalAvailable = roomForAppMageOS(disk);
  const { min, max, step } = sliderRange(disk);
  return `<section class="installer-section installer-flow installer-coexist-strategy" data-human-only>
    <div><p class="installer-eyebrow">${t("DISK SPACE")}</p><h2>${t("How much space should AppMageOS use?")}</h2>
    <p>${escapeHtml(t("{system} will not be erased. AppMageOS uses only the space you choose below.", { system: osLabel }))}</p></div>
    ${renderDiskUsageBar(disk, strategy)}
    <div class="installer-coexist-slider">
      <label for="coexist-space-range"><span>${t("AppMageOS gets")}</span><strong data-coexist-space-value>${escapeHtml(gb(strategy.useFreeSpaceBytes))}</strong></label>
      <input id="coexist-space-range" type="range" min="${escapeHtml(min)}" max="${escapeHtml(max)}" step="${escapeHtml(step)}" value="${escapeHtml(strategy.useFreeSpaceBytes)}">
      <div class="installer-coexist-slider-labels"><span>${escapeHtml(t("{size} minimum", { size: gb(min) }))}</span><span>${escapeHtml(candidates.length ? t("{size} available after resizing", { size: gb(totalAvailable) }) : t("{size} available", { size: gb(totalAvailable) }))}</span></div>
    </div>
    ${candidates.length ? `<p class="installer-coexist-shrink-note" data-shrink-note>${escapeHtml(shrinkNoteText(candidates[0], strategy))}</p>` : ""}
    <div class="installer-notice"><i class="bi bi-shield-check"></i><div><strong data-untouched-title>${escapeHtml(untouchedTitle(osLabel, strategy))}</strong><p>${candidates.length ? t("Only the space you choose above is used. If a partition is made smaller, everything on it is kept. Everything else on this drive stays as it is.") : t("Only the space you choose above is used. Everything else on this drive stays as it is.")}</p></div></div>
    ${bitLockerNotice(disk)}
  </section>`;
}

function refreshUsageBar(root, disk, strategy) {
  const seg = diskUsageSegments(disk, strategy);
  const usedSegment = root.querySelector("[data-usage-used]");
  const appmageSegment = root.querySelector("[data-usage-appmage]");
  const freeSegment = root.querySelector("[data-usage-free]");
  if (usedSegment) usedSegment.style.inlineSize = `${seg.usedPct.toFixed(3)}%`;
  if (appmageSegment) appmageSegment.style.inlineSize = `${seg.appmagePct.toFixed(3)}%`;
  if (freeSegment) freeSegment.style.inlineSize = `${seg.freePct.toFixed(3)}%`;
  const usedLabel = root.querySelector("[data-usage-used-label]");
  const appmageLabel = root.querySelector("[data-usage-appmage-label]");
  const freeLabel = root.querySelector("[data-usage-free-label]");
  if (usedLabel) usedLabel.textContent = gb(seg.otherOsBytes);
  if (appmageLabel) appmageLabel.textContent = gb(seg.appmageBytes);
  if (freeLabel) freeLabel.textContent = gb(seg.remainingFree);
}

export function attachStrategyEvents(root, disk, strategy, onChange) {
  const range = root.querySelector("#coexist-space-range");
  range?.addEventListener("input", () => {
    Object.assign(strategy, strategyFor(disk, clampBytes(range.value, sliderRange(disk).min, Number(range.max))));
    root.querySelector("[data-coexist-space-value]").textContent = gb(strategy.useFreeSpaceBytes);
    refreshUsageBar(root, disk, strategy);
    // Only the words change while the slider moves: drawing the page again would replace the
    // slider under the pointer, and the drag would end at its first step.
    const note = root.querySelector("[data-shrink-note]");
    if (note) note.textContent = shrinkNoteText(shrinkCandidates(disk)[0], strategy);
    const title = root.querySelector("[data-untouched-title]");
    if (title) title.textContent = untouchedTitle(systemLabel(disk), strategy);
  });
  range?.addEventListener("change", () => onChange());
}

// Review's details for installing alongside. No acknowledgement checkbox: the
// one confirmation is the dialog Install now opens.
export function renderReview(disk, plan) {
  const rootChange = plan.changes.find(change => change.type === "root");
  const varChange = plan.changes.find(change => change.type === "var");
  const shrinkChange = plan.changes.find(change => change.action === "shrink");
  return `<section class="installer-section installer-plan installer-coexist-review">
    <h2>${t("Review and confirm")}</h2>
    <div class="installer-notice"><i class="bi bi-check2-circle"></i><div><strong>${escapeHtml(t("{system} will not be erased", { system: (disk.detectedOperatingSystems || []).map(os => os.name).join(", ") }))}</strong><p>${t("AppMageOS is installed alongside it, in its own new partitions.")}</p></div></div>
    ${shrinkChange ? `<div class="installer-notice warning"><i class="bi bi-arrows-angle-contract"></i><div><strong>${escapeHtml(t("{partition} will be made smaller", { partition: shrinkChange.partition }))}</strong><p>${escapeHtml(t("From about {from} to {to}. This can't be undone, so back up anything important first.", { from: gb(shrinkChange.fromBytesApprox), to: gb(shrinkChange.toBytes) }))}</p></div></div>` : ""}
    <div class="installer-review-list">
      <div><i class="bi bi-check2"></i><span>${escapeHtml(t("Make a {size} space for the AppMageOS system", { size: gb(rootChange.sizeBytes) }))}</span></div>
      <div><i class="bi bi-check2"></i><span>${escapeHtml(t("Make a {size} space for your files and apps", { size: gb(varChange.sizeBytes) }))}</span></div>
      <div><i class="bi bi-check2"></i><span>${escapeHtml(t("Add AppMageOS to the start-up menu. {system} stays there too.", { system: (disk.detectedOperatingSystems || []).map(os => os.name).join(", ") }))}</span></div>
    </div>
    ${bitLockerNotice(disk)}
  </section>`;
}

// mode radio choice for CreateReinstallPlan -- separate from the coexist
// strategy step above since there is nothing to size/shrink here, only a
// binary choice on whether the existing var partition (the previous
// install's /home, app state, etc.) gets wiped or reused as-is.
export function renderReinstallModeChoice(disk, mode) {
  const osName = escapeHtml((disk.detectedOperatingSystems || []).find(os => os.name === "AppMageOS")?.name || "AppMageOS");
  return `<section class="installer-section installer-reinstall-mode" data-human-only>
    <h2>${t("Reinstall")} <span data-i18n-skip>${osName}</span></h2>
    <p>${t("An existing AppMageOS install was found on this drive. Choose what happens to its data.")}</p>
    <label class="installer-reinstall-option">
      <input type="radio" name="reinstall-mode" value="retain" ${mode === "retain" ? "checked" : ""}>
      <div><strong>${t("Keep existing data")}</strong><p>${t("Your files, settings, and installed apps are kept. Only the system itself is replaced.")}</p></div>
    </label>
    <label class="installer-reinstall-option">
      <input type="radio" name="reinstall-mode" value="reset" ${mode === "reset" ? "checked" : ""}>
      <div><strong>${t("Reset everything")}</strong><p>${t("All files, settings, and installed apps on this AppMageOS install are permanently erased.")}</p></div>
    </label>
  </section>`;
}

export function attachReinstallModeEvents(root, onChange) {
  root.querySelectorAll('input[name="reinstall-mode"]').forEach(input => {
    input.addEventListener("change", () => onChange(input.value));
  });
}

export function renderReinstallReview(disk, plan) {
  const reset = plan.reinstallMode === "reset";
  return `<section class="installer-section installer-plan installer-reinstall-review">
    <h2>${t("Review and confirm")}</h2>
    <div class="installer-notice${reset ? " warning" : ""}"><i class="bi ${reset ? "bi-exclamation-triangle" : "bi-check2-circle"}"></i><div><strong>${reset ? t("This will erase the existing AppMageOS install's data") : t("Your existing files and app data will be kept")}</strong><p>${reset ? t("All files, settings and installed apps of the previous installation will be permanently erased.") : t("Only the AppMageOS system is replaced. Your files, settings and installed apps are kept.")}</p></div></div>
    <div class="installer-review-list">
      <div><i class="bi bi-check2"></i><span>${t("Replace the AppMageOS system partition with a fresh copy")}</span></div>
      ${reset ? `<div><i class="bi bi-check2"></i><span>${t("Create a fresh, empty partition for files and apps")}</span></div>` : `<div><i class="bi bi-check2"></i><span>${t("Reuse the existing files/apps partition, unchanged")}</span></div>`}
      ${!reset && plan.keepsAccount ? `<div data-testid="installer-keeps-account"><i class="bi bi-check2"></i><span>${t("Keep your account and its password")}</span></div>` : ""}
      <div><i class="bi bi-check2"></i><span>${t("Reconfigure the boot menu entry for AppMageOS")}</span></div>
    </div>
  </section>`;
}
