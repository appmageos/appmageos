// Review's "Comes with you" row (it replaced the step "What comes with you"):
// one line with what the live session takes into the installed system, and a Change that opens
// the real choices in place, never a page of its own:
//   - files saved while trying: only when there are some; on when they fit, off with the reason;
//   - your settings: on by default;
//   - the AppMage Account: "Keep me signed in on the installed system" when signed in, on every
//     install path through this one control; a path that can't take it says why;
//   - saved Wi-Fi networks: their names, read-only;
//   - language, keyboard, time zone and formats: read-only, with Change (the region page).
// Keeping the files on an earlier AppMageOS keeps the account on the drive as it is: no files,
// settings or sign-in go into it, and the row says so. The summary comes from
// InstallerRpc.getCarryOver; appmage-installerd checks the files' size again.
import { escapeHtml } from "@appmage/app-sdk";
import { gb } from "./format.js";
import { t } from "./i18n.js";


const FOLDER_NAMES = {
  Desktop: () => t("Desktop"), Documents: () => t("Documents"), Downloads: () => t("Downloads"),
  Pictures: () => t("Pictures"), Music: () => t("Music"), Videos: () => t("Videos")
};
export const folderLabel = name => (Object.hasOwn(FOLDER_NAMES, name) ? FOLDER_NAMES[name]() : name);

/** Whether there are files saved while trying at all (some folder with something in it). */
export const hasSavedFiles = summary => Boolean(summary?.files?.folders?.length && (summary.files.totalBytes > 0 || summary.files.partial));

/** Whether the files can be taken: there are some, they were all counted, and they are under the limit. */
export const filesCarryable = summary => Boolean(hasSavedFiles(summary) && summary.files.fits);

/** The plain line for the files choice (folders and size, or why they can't come). */
export function filesLine(summary) {
  const files = summary?.files;
  if (!files?.folders?.length) return t("You haven't saved any files while trying AppMageOS.");
  const names = files.folders.map(folder => folderLabel(folder.name)).join(", ");
  if (files.partial) return t("{folders}: too many files to count. Copy them to a USB drive instead.", { folders: names });
  if (!files.fits) return t("{folders}: {size}, more than the {limit} that can be taken along. Copy them to a USB drive instead.", { folders: names, size: gb(files.totalBytes), limit: gb(files.limitBytes) });
  return t("{folders}: {size}", { folders: names, size: gb(files.totalBytes) });
}

/** The saved Wi-Fi network names (read-only), or [] for none. */
export const wifiNames = summary => (Array.isArray(summary?.wifi?.names) ? summary.wifi.names.map(name => String(name || "")).filter(Boolean) : []);

/**
 * Why this install path can't take the live session's sign-in, as a translation key, or null
 * when it can. The one rule for every path: only a kept account (its home stays closed) can't.
 */
export function signInCarryReason({ keep = false } = {}) {
  return keep ? t("Your account on the drive is kept as it is, so this session's sign-in isn't added. Sign in again after restarting if you need it.") : null;
}

/**
 * The row's one line: what comes along, with real values.
 * @param {{ summary, choice: {files, settings}, keep, portable, account, keepSignedIn, joinsAccount, region: {language, keyboard, timezone} }} input
 */
export function comesWithYouLine({ summary, choice = {}, keep = false, portable = false, account = "", keepSignedIn = false, joinsAccount = false, region = {} }) {
  const parts = [];
  if (keep) parts.push(t("Your account on the drive, as it is"));
  else if (portable) parts.push(t("A new account on this USB drive"));
  else if (!portable) {
    if (choice.files !== false && filesCarryable(summary)) parts.push(t("Your files ({size})", { size: gb(summary.files.totalBytes) }));
    if (choice.settings !== false) parts.push(t("Your settings"));
  }
  const names = wifiNames(summary);
  if (names.length) parts.push(t("Wi-Fi ({names})", { names: names.join(", ") }));
  parts.push([region.language, region.keyboard, region.timezone].filter(Boolean).join(" · "));
  if (account && !signInCarryReason({ keep })) {
    // joinsAccount: the sign-in allowed "join the computer you install", so the
    // installed system joins the account at its first start (mesh and remote access with it).
    parts.push(!keepSignedIn ? t("sign back in as {account}", { account })
      : joinsAccount ? t("signed in as {account}, and this computer joins your account", { account }) : t("signed in as {account}", { account }));
  }
  return parts.filter(Boolean).join(", ");
}

/**
 * The row: a <div> of Review's summary list, its line, Change, and (open) the choices.
 * regionRows: the summary rows for language, time zone and formats, each with its own Change.
 */
export function renderComesWithYou({ summary, choice = {}, keep = false, portable = false, account = "", keepSignedIn = false, joinsAccount = false, region = {}, regionRows = "", open = false, busy = false }) {
  const line = comesWithYouLine({ summary, choice, keep, portable, account, keepSignedIn, joinsAccount, region });
  // Each switch makes a new plan at once, which is the person's; the Assistant has installer.carry.set.
  const toggle = (name, label, checked, disabled = false) => `<input type="checkbox" data-human-only class="installer-carry-toggle" data-carry="${name}" ${checked ? "checked" : ""} ${disabled || busy ? "disabled" : ""} aria-label="${escapeHtml(label)}">`;
  const item = (icon, title, text, extra = "") => `<li class="installer-carry-row"><i class="bi ${icon}" aria-hidden="true"></i><span><strong>${escapeHtml(title)}</strong>${text ? `<small>${escapeHtml(text)}</small>` : ""}</span>${extra}</li>`;
  const rows = [];
  // Keeping the account on the drive: files saved while trying are lost at the restart, so this is
  // said on the row itself, not only behind Change.
  // The USB drive gets a new account and the trial account is turned off (apply_portable_profile):
  // what was saved while trying stays behind there, so that is said too.
  const leftText = keep
    ? t("They are not copied into your account on the drive and are gone after the restart. Copy them to a USB drive first if you need them.")
    : t("They stay in the trial account, which is turned off on this USB drive. Copy them to another drive first if you need them.");
  const keepWarning = (keep || portable) && hasSavedFiles(summary)
    ? `<p class="installer-carry-warning" role="note" data-testid="installer-keep-files-left"><i class="bi bi-folder2-open" aria-hidden="true"></i><span><strong>${t("Files you saved while trying are not taken along")}</strong> ${leftText}</span></p>`
    : "";
  if (!keep && !portable) {
    if (hasSavedFiles(summary)) {
      const carryable = filesCarryable(summary);
      rows.push(item("bi-folder2-open", t("Files you saved while trying"), filesLine(summary), toggle("files", t("Take my files along"), carryable && choice.files !== false, !carryable)));
    }
    rows.push(item("bi-sliders", t("Your settings"), summary?.settings?.groups ? t("Appearance, language, keyboard shortcuts and other settings you changed.") : t("The settings you changed while trying, if any."), toggle("settings", t("Take my settings along"), choice.settings !== false)));
  }
  if (account) {
    const reason = signInCarryReason({ keep });
    rows.push(reason
      ? item("bi-person-circle", t("AppMage Account"), reason)
      : `<li class="installer-carry-row"><i class="bi bi-person-circle" aria-hidden="true"></i><label class="installer-carry-label" for="installer-keep-signed-in"><strong>${t("Keep me signed in on the installed system")}</strong><small>${escapeHtml(account)}</small></label><input type="checkbox" data-human-only class="installer-carry-toggle" id="installer-keep-signed-in" data-carry="keepSignedIn" ${keepSignedIn ? "checked" : ""} ${busy ? "disabled" : ""}></li>`);
  }
  const names = wifiNames(summary);
  if (names.length) rows.push(item("bi-wifi", t("Wi-Fi networks"), names.join(", ")));
  const apps = summary?.apps || [];
  const panel = open ? `<div class="installer-carry-panel" id="installer-carry-panel" data-testid="installer-carry-panel">
      <ul class="installer-carry-list">${rows.join("")}</ul>
      ${/* html-ok: markup by contract, checked where it is built */ regionRows ? `<dl class="installer-carry-region">${regionRows}</dl>` : ""}
      ${summary?.liveSpace?.low ? `<p class="installer-muted installer-carry-apps" data-testid="installer-live-space-low">${t("While you try AppMageOS, files are kept in this computer's memory. Large downloads can fail until you install.")}</p>` : ""}
      ${apps.length && !keep ? `<p class="installer-muted installer-carry-apps" data-testid="installer-carry-apps">${escapeHtml(t("Apps you installed while trying are not copied: {apps}. Install them again from App Center after you restart.", { apps: apps.join(", ") }))}</p>` : ""}
    </div>` : "";
  // Open, the panel says it all: the line is hidden (kept for assistive technology) so Review fits.
  return `<div class="installer-summary-carry${open ? " is-open" : ""}" data-testid="installer-comes-with-you"><dt id="installer-review-carry">${t("Comes with you")}</dt><dd><span data-testid="installer-carry-line">${escapeHtml(line)}</span><button type="button" class="installer-link-button installer-summary-change" id="installer-carry-change" aria-expanded="${open ? "true" : "false"}" aria-controls="installer-carry-panel" aria-describedby="installer-review-carry" ${busy ? "disabled" : ""}>${t(open ? "Done" : "Change")}</button></dd>${keepWarning}${panel}</div>`;
}

/** The choices' switches: onChange(name, checked) with name files, settings or keepSignedIn. */
export function attachComesWithYouEvents(root, { onToggle, onChange }) {
  root.querySelector("#installer-carry-change")?.addEventListener("click", () => onToggle());
  root.querySelectorAll("[data-carry]").forEach(input => {
    input.addEventListener("change", () => onChange(input.dataset.carry, input.checked));
  });
}
