// "Choose partitions yourself" (installer-manual-partitioning.md): the drive's partitions with one
// choice each, and Review's lists of what is erased, kept and made. The installer service answers after
// every change (InstallerRpc.checkPartitionChoices) and its lists are shown as they come: this page
// decides nothing about the drive.
import { escapeHtml } from "@appmage/app-sdk";
import { gb } from "./format.js";
import { t } from "./i18n.js";
import { installerErrorSentence } from "./installerErrors.js";

const FILE_SYSTEMS = { ntfs: "NTFS", ext4: "ext4", ext3: "ext3", ext2: "ext2", btrfs: "Btrfs", xfs: "XFS", vfat: "FAT", exfat: "exFAT", f2fs: "F2FS", erofs: "EROFS" };

/** What is in a partition, in words. Content nobody could read is unknown, never "empty". */
export function contentText(row) {
  if (row.kind === "free") return t("Free space");
  const type = String(row.fstype || "").toLowerCase();
  if (row.system) return row.system;
  if (row.fixed === "efi") return t("Start-up files (EFI partition)");
  if (type === "bitlocker") return t("Encrypted with BitLocker");
  if (type === "crypto_luks") return t("Encrypted");
  if (type === "lvm2_member") return t("Part of an LVM volume group");
  if (type === "swap") return t("Swap space");
  if (type) return FILE_SYSTEMS[type] || row.fstype;
  return t("Unknown content");
}

/** The name a person knows the partition by. */
export function rowName(row) {
  if (row.kind === "free") return t("Free space");
  return row.label || row.name || t("Partition {n}", { n: row.number });
}

const rowDetail = row => [row.kind === "free" ? "" : t("Partition {n}", { n: row.number }), gb(row.sizeBytes),
  row.kind === "free" ? "" : contentText(row), Number.isFinite(row.usedBytes) ? t("{size} used", { size: gb(row.usedBytes) }) : ""].filter(Boolean).join(" · ");

function choiceText(choice, row) {
  switch (choice) {
    case "use": return t("Use for AppMageOS");
    case "format-ext4": return t("Format as ext4 (for Linux)");
    case "format-exfat": return t("Format as exFAT (to share with Windows)");
    default: return row.kind === "free" ? t("Leave free") : t("Keep");
  }
}

/** What stops the plan, one sentence each. */
export function problemText(problem) {
  if (problem.code === "SPACE_TOO_SMALL") return t("AppMageOS needs {size} more. Choose Use for AppMageOS for more partitions or free space.", { size: gb(problem.missingBytes) });
  return installerErrorSentence(problem.code);
}

export const BITLOCKER_NOTICE = () => t("Windows may ask for its BitLocker recovery key the next time it starts, because the start-up menu changes. Have that key ready before you install.");

/** What a person must know about a choice that is allowed. */
export function noticeText(notice, rows = []) {
  const row = rows.find(r => r.id === notice.row) || {};
  switch (notice.code) {
    case "BITLOCKER_KEPT": return BITLOCKER_NOTICE();
    case "LVM_GROUP_LOST": return t("{name} is part of an LVM volume group. Erasing it loses the whole group, also what is on other partitions.", { name: rowName(row) });
    case "SYSTEM_WILL_NOT_START": return t("{system} will no longer start.", { system: notice.system });
    default: return "";
  }
}

/** The same sentence is said once, however many partitions it is about. */
const noticeTexts = answer => [...new Set((answer.notices || []).map(n => noticeText(n, [...(answer.rows || []), ...(answer.kept || []), ...(answer.erased || [])])).filter(Boolean))];

const warning = text => `<div class="installer-notice warning" role="note"><i class="bi bi-exclamation-triangle" aria-hidden="true"></i><p>${escapeHtml(text)}</p></div>`;

/** Kept, used and formatted space, from the choices on the page. */
export function manualSegments(rows, choices) {
  const total = Math.max(rows.reduce((sum, row) => sum + row.sizeBytes, 0), 1);
  return rows.map(row => {
    const choice = choices[row.id] || "keep";
    const kind = choice === "use" ? "appmage" : choice === "keep" ? (row.kind === "free" ? "free" : "used") : "format";
    return { id: row.id, kind, pct: (row.sizeBytes / total) * 100, title: `${rowName(row)}: ${choiceText(choice, row)}` };
  });
}

export function renderManualPanel({ answer, choices = {}, error = null, checking = false } = {}) {
  const head = `<div><p class="installer-eyebrow">${t("PARTITIONS")}</p><h2>${t("Choose what happens to each partition")}</h2>
    <p>${t("AppMageOS makes its own partitions in the space you mark for it. Everything you keep stays as it is.")}</p></div>`;
  const wrap = body => `<section class="installer-section installer-flow installer-manual" data-human-only data-testid="installer-manual" aria-busy="${checking ? "true" : "false"}">${head}${body}</section>`;
  if (error) return wrap(`<div class="installer-notice warning" role="alert"><i class="bi bi-exclamation-triangle" aria-hidden="true"></i><p>${escapeHtml(installerErrorSentence(error))}</p></div>`);
  if (!answer) return wrap(`<div class="installer-loading" role="status"><span class="spinner-border"></span> ${t("Looking at the partitions…")}</div>`);
  const rows = answer.rows.map(row => {
    const id = `installer-partition-${row.id}`;
    const chosen = choices[row.id] || "keep";
    return `<li class="installer-partition" data-choice="${escapeHtml(chosen)}">
      <label for="${escapeHtml(id)}"><strong>${escapeHtml(rowName(row))}</strong><small>${escapeHtml(rowDetail(row))}</small></label>
      ${row.choices.length > 1
        ? `<select id="${escapeHtml(id)}" data-partition-choice="${escapeHtml(row.id)}">${row.choices.map(choice => `<option value="${escapeHtml(choice)}" ${choice === chosen ? "selected" : ""}>${escapeHtml(choiceText(choice, row))}</option>`).join("")}</select>`
        : `<span class="installer-partition-fixed" id="${escapeHtml(id)}">${t("Always kept")}</span>`}
    </li>`;
  }).join("");
  const problems = (answer.problems || []).map(problemText);
  const segments = manualSegments(answer.rows, choices);
  const legend = [["used", t("Kept")], ["appmage", t("AppMageOS")], ["format", t("Formatted")], ["free", t("Free space")]].filter(([kind]) => segments.some(s => s.kind === kind));
  return wrap(`<div class="installer-disk-usage">
      <div class="installer-disk-usage-bar" role="img" aria-label="${t("Disk space allocation")}">${segments.map(s => `<div class="segment ${escapeHtml(s.kind)}" style="inline-size:${s.pct.toFixed(3)}%" title="${escapeHtml(s.title)}"></div>`).join("")}</div>
      <div class="installer-disk-usage-legend">${legend.map(([kind, text]) => `<span><i class="installer-usage-dot ${kind}"></i>${text}</span>`).join("")}</div>
    </div>
    <ul class="installer-partitions">${rows}</ul>
    <div role="status" class="installer-manual-status">${problems.length
      ? [...new Set(problems)].map(warning).join("")
      : `<div class="installer-notice"><i class="bi bi-check2-circle" aria-hidden="true"></i><p>${escapeHtml(t("AppMageOS gets {size}.", { size: gb(answer.space.markedBytes) }))}</p></div>`}
    ${noticeTexts(answer).map(warning).join("")}</div>`);
}

export function attachManualEvents(root, onChoose) {
  root.querySelectorAll("[data-partition-choice]").forEach(select => {
    select.addEventListener("change", () => onChoose(select.dataset.partitionChoice, select.value));
  });
}

export const canConfirmManual = manual => Boolean(manual?.answer && !manual.checking && !manual.error && !(manual.answer.problems || []).length);

// ── Review ──

const PURPOSES = {
  root: () => t("AppMageOS system"), "root-b": () => t("Second system copy, for updates"),
  "root-verity": () => t("Check data for the system"), "root-b-verity": () => t("Check data for the second system copy"),
  xbootldr: () => t("AppMageOS start-up files"), esp: () => t("Start-up files (EFI partition)"), var: () => t("Your files and apps"),
};
const madeText = part => (part.role === "format" ? t("New empty {type} drive: {size}", { type: FILE_SYSTEMS[part.format] || part.format, size: gb(part.sizeBytes) })
  : t("{name}: {size}", { name: PURPOSES[part.role]?.() || part.role, size: gb(part.sizeBytes) }));
const rowText = row => `${rowName(row)} (${rowDetail(row)})`;

/** The lists of the plan that will run, for Review and the confirmation. */
export function manualLists(plan) {
  return { erased: (plan.erased || []).map(rowText), kept: (plan.kept || []).map(rowText), made: (plan.made || []).map(madeText), notices: noticeTexts(plan) };
}

export function eraseButtonText(plan) {
  const n = (plan.erased || []).length;
  return n === 0 ? t("Install") : n === 1 ? t("Erase 1 partition and install") : t("Erase {n} partitions and install", { n });
}

export function renderManualReview(plan) {
  const { erased, kept, made, notices } = manualLists(plan);
  const list = (testid, icon, title, items, none) => `<div data-testid="${testid}"><h3>${title}</h3>${items.length
    ? `<ul class="installer-review-list">${items.map(item => `<li><i class="bi ${icon}" aria-hidden="true"></i><span>${escapeHtml(item)}</span></li>`).join("")}</ul>` : `<p>${none}</p>`}</div>`;
  return `<section class="installer-section installer-plan installer-manual-review">
    <h2>${t("Review and confirm")}</h2>
    ${list("installer-will-erase", "bi-trash3", t("Will be erased"), erased, t("Nothing is erased."))}
    ${list("installer-will-keep", "bi-shield-check", t("Stays as it is"), kept, t("No other partition is on this drive."))}
    ${list("installer-will-make", "bi-plus-lg", t("Will be made"), made, "")}
    ${notices.map(warning).join("")}
  </section>`;
}
