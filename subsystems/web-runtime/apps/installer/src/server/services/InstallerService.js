import { BaseService, machineBootAllowed, MACHINE_POLICY_PATH, depositRecoveryKey, available, serverText, freeSpaceAt, systemDrive, childInput } from "@appmage/app-sdk/server";
import { execFile } from "child_process";
import { lstat, mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { installerErrorMessage, installerErrorSentence, portableErrorMessage, OTHER_SYSTEM_CODES } from "../../client/components/installerErrors.js";
import { translatedBy } from "../../client/components/i18n.js";
import { setSystemDrive } from "../../client/components/driveText.js";

// The daemon guard below mirrors appmage-installerd's own refusal on this marker, which changes
// mid-boot when a USB drive is made persistent; whether installing is offered is isOffered().
// availability-single-source: the installer daemon's own guard, not an availability decision
const INSTALLED_MARKER = "/var/lib/appmage/provisioning/installed.json";
const TRY_OR_INSTALL_MARKER = ".local/state/appmage/try-or-install-shown";
const BOOT_ID_PATH = "/proc/sys/kernel/random/boot_id";
const INSTALLER_CODE = /^[A-Z][A-Z0-9_]{2,63}$/;
// The installer window closed while an install runs. The install goes on.
export const CLOSED_WHILE_INSTALLING = "The install keeps going in the background. Open the Installer again to see its progress.";
// Installer step "What comes with you": the folders of the live home taken into the new
// home, and the limit (appmage-installerd CARRY_FOLDERS / CARRY_FILES_MAX_BYTES; keep them the same).
export const CARRY_FOLDERS = Object.freeze(["Desktop", "Documents", "Downloads", "Pictures", "Music", "Videos"]);
export const CARRY_FILES_MAX_BYTES = 8 * 1024 ** 3;
const CARRY_WALK_DEADLINE_MS = 4000;
const CARRY_WALK_MAX_ENTRIES = 200_000;
// Space while trying is memory (a quarter of it, spec §5): warn when the live home is this full.
const LIVE_SPACE_LOW_SHARE = 0.15;

/** Bytes and files of the regular files under DIR (links not followed), within a deadline. */
export async function folderSize(dir, { deadline = Date.now() + CARRY_WALK_DEADLINE_MS, maxEntries = CARRY_WALK_MAX_ENTRIES } = {}) {
  let bytes = 0, files = 0, entries = 0, partial = false;
  const pending = [dir];
  while (pending.length) {
    if (Date.now() > deadline || entries > maxEntries) { partial = true; break; }
    const current = pending.pop();
    let names;
    try { names = await readdir(current, { withFileTypes: true }); } catch { continue; }
    for (const entry of names) {
      entries += 1;
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) pending.push(full);
      else if (entry.isFile()) {
        try { bytes += (await lstat(full)).size; files += 1; } catch {}
      }
    }
  }
  return { bytes, files, partial };
}

/** Saved Wi-Fi networks for "Comes with you": the count and the names, most recently used first. */
export function wifiSummary(known) {
  const list = Array.isArray(known) ? known : [];
  const names = [...list]
    .sort((a, b) => String(b?.lastConnectedTime || "").localeCompare(String(a?.lastConnectedTime || "")))
    .map(network => String(network?.ssid ?? "").slice(0, 64)).filter(Boolean);
  return { networks: list.length, names: [...new Set(names)].slice(0, 20) };
}

export default class InstallerService extends BaseService {
  // Explicit, immediate denial rather than letting an installed system's
  // absent appmage-installerd.service (it self-gates via ConditionPathExists)
  // fail every call with a generic D-Bus connection error instead. Checked
  // directly here rather than trusting the backend to be unreachable, since
  // an unreachable backend and a deliberately-refused request should not
  // look identical to a caller -- and a stray running backend (e.g. during
  // a bug, or a race right after install) must still be refused at this
  // layer too, not just rely on the unit being absent.
  async isInstalled() {
    try {
      return (await stat(INSTALLED_MARKER)).size > 0;
    } catch (error) {
      if (error.code === "ENOENT") return false;
      throw error;
    }
  }

  /**
   * Whether installing is offered here: only while running from the install drive (environment
   * media "live"), and not when the machine's profile turned the generic `installer` boot switch
   * off (cloud-try-compute-pool.md §14.4). The desktop auto-launch and the launcher ask this, so a
   * switched-off machine shows no installer. The availability resolver answers it; an
   * unknown environment never offers it (fails closed).
   */
  async isOffered() {
    return (await available("feature:installer", { policyPath: this.policyPath || MACHINE_POLICY_PATH, ...(this.availabilityContext || {}) })).available;
  }

  /**
   * The installer opens by itself on its Try or Install first screen once per live boot
   * (OSDesktopInitService). isOffered() is the one live-vs-installed answer (the availability
   * resolver's feature:installer). The marker is in the live home (in memory) and names this boot,
   * so signing out and in again in the same boot does not open it twice.
   */
  async claimTryOrInstall({ home = os.userInfo().homedir, bootIdPath = BOOT_ID_PATH } = {}) {
    if (!home || home === "/" || !(await this.isOffered())) return { show: false };
    const bootId = (await readFile(bootIdPath, "utf8").catch(() => "")).trim() || "unknown-boot";
    const marker = path.join(home, TRY_OR_INSTALL_MARKER);
    if ((await readFile(marker, "utf8").catch(() => "")).trim() === bootId) return { show: false };
    await mkdir(path.dirname(marker), { recursive: true, mode: 0o700 });
    await writeFile(marker, `${bootId}\n`, { mode: 0o600 });
    return { show: true };
  }

  /**
   * Review's "Comes with you" row (install flow, 2026-12-16): what the live session can take into the
   * installed system. Files saved while trying (with their size and the limit), the portable
   * settings, saved Wi-Fi networks by name (most recent first; no passphrases ever leave iwd), and
   * the apps installed while trying (not carried:
   * "Reinstall from App Center"). The live home's free space is the RAM warning (spec §5).
   * Nothing here is a secret; the account is the page's own AppMageAccountRpc.status.
   */
  async carryOverSummary({ home = os.homedir() } = {}) {
    const folders = [];
    for (const name of CARRY_FOLDERS) {
      const dir = path.join(home, name);
      const info = await lstat(dir).catch(() => null);
      if (!info?.isDirectory()) continue;
      const size = await folderSize(dir);
      if (size.files || size.partial) folders.push({ name, ...size });
    }
    const totalBytes = folders.reduce((sum, folder) => sum + folder.bytes, 0);
    const partial = folders.some(folder => folder.partial);
    const service = async name => { try { return await this.appServer.getService(name); } catch { return null; } };
    const [sync, network, appCenter] = await Promise.all([service("AccountSyncService"), service("NetworkService"), service("AppCenterService")]);
    const settings = await sync?.portableSettingsSnapshot?.().catch(() => null) || {};
    const wifi = await network?.getKnownNetworks?.().catch(() => []) || [];
    const installed = await appCenter?.listInstalled?.("all").catch(() => []) || [];
    const apps = installed.filter(app => app?.installed && !app.builtIn && app.installScope === "user" && (app.contentType || "app") === "app")
      .map(app => String(app.name || app.id || "").slice(0, 80)).filter(Boolean).slice(0, 50);
    const space = await freeSpaceAt(home).then(s => ({ freeBytes: s.availableBytes, totalBytes: s.totalBytes })).catch(() => null);
    return {
      files: { folders, totalBytes, partial, limitBytes: CARRY_FILES_MAX_BYTES, fits: !partial && totalBytes <= CARRY_FILES_MAX_BYTES },
      settings: { groups: Object.keys(settings).length },
      wifi: wifiSummary(wifi),
      apps,
      liveSpace: space ? { ...space, low: space.totalBytes > 0 && space.freeBytes / space.totalBytes < LIVE_SPACE_LOW_SHARE } : null,
    };
  }

  /**
   * The page's choice { files, settings } for the plan: the folder names and the settings
   * snapshot (appmage-installerd checks both and reads the files from this user's live home
   * itself, never from a path given here). Removed from what the daemon gets otherwise.
   */
  async withCarry(profile, { carry = true } = {}) {
    const { carry: choice, ...rest } = profile || {};
    if (!carry || !choice) return rest;
    const out = { ...rest };
    if (choice.files === true) out.carryFiles = { folders: [...CARRY_FOLDERS] };
    if (choice.settings === true) {
      try {
        const settings = await (await this.appServer.getService("AccountSyncService")).portableSettingsSnapshot();
        if (settings && Object.keys(settings).length) out.portableSettings = settings;
      } catch (error) {
        this.log.warn("installer.carry.settings", { code: error?.code || "SETTINGS_SNAPSHOT_FAILED" });
      }
    }
    return out;
  }

  async requireNotInstalled() {
    if (await this.isInstalled()) {
      throw Object.assign(new Error(await this.sentence("INSTALLED_SYSTEM")), { code: "INSTALLED_SYSTEM" });
    }
    if (!await machineBootAllowed("installer", this.policyPath || MACHINE_POLICY_PATH)) {
      throw Object.assign(new Error(await this.sentence("MACHINE_POLICY")), { code: "MACHINE_POLICY", feature: "installer" });
    }
  }

  async run(args, timeout = 30_000, input = "") {
    // Reading progress stays allowed once the system counts as installed: a portable install marks
    // the running stick installed in its last step, and the window must still read "complete" then
    // (a manual USB test, 2026-12-17: "Lost contact" after a successful install).
    if (args[0] !== "get-progress") await this.requireNotInstalled();
    let stdout;
    try {
      ({ stdout } = await this.execInstallerctl(args, { timeout, input }));
    } catch (error) {
      throw await this.installerFailure(args[0], error, args[1]);
    }
    try {
      return JSON.parse(stdout.trim());
    } catch {
      throw await this.installerFailure(args[0], { stderr: JSON.stringify({ code: "INSTALLER_BAD_REPLY", detail: "installerctl printed no JSON" }) });
    }
  }

  /**
   * first-run spec §4: the window gets a stable code and maps it to a translated
   * sentence with the next step. installerctl's stderr is one JSON line {code, detail}; the
   * detail (paths, command output) goes to this log only, never into the error the page sees.
   * The error's message is that same sentence, for os-cfg and the Assistant.
   */
  async installerFailure(command, error, stableId) {
    let reported = null;
    const lines = String(error?.stderr || "").trim().split("\n");
    try { reported = JSON.parse(lines[lines.length - 1]); } catch {}
    let code = INSTALLER_CODE.test(String(reported?.code || "")) ? reported.code
      : error?.killed ? "INSTALLER_TIMEOUT" : "INSTALLER_FAILED";
    // Nothing was written yet: the drive's checks took too long, which says more than "restart".
    if (code === "INSTALLER_TIMEOUT" && /^(plan-|check-)/.test(String(command))) code = "DRIVE_CHECK_TOO_SLOW";
    this.log.warn("installer.daemon.failed", { command, code, detail: String(reported?.detail ?? error?.stderr ?? "").slice(0, 2000) });
    return Object.assign(new Error(await this.sentence(code, /^(plan-|check-)/.test(String(command)) ? await this.aboutDrive(code, stableId) : {})), { code });
  }

  /** The drive as last listed and the firmware's note, where the sentence for CODE names the other system on it. */
  async aboutDrive(code, stableId) {
    if (!stableId || !OTHER_SYSTEM_CODES.includes(code) || code === "DRIVE_CHECK_TOO_SLOW") return {};
    const status = code === "OTHER_SYSTEM_HIBERNATED" ? await this.run(["status"]).catch(() => null) : null;
    return { disk: (this.lastDisks || []).find(disk => disk.stableId === stableId), note: status?.hibernationNote };
  }

  /** What the window says for CODE, in the person's language. DISK and NOTE name the other system. */
  async sentence(code, about = {}) {
    return this.inTheirLanguage(() => installerErrorSentence(code, about));
  }

  async inTheirLanguage(make) {
    const [say, drive] = await Promise.all([serverText(this.appServer), systemDrive().catch(() => null)]);
    setSystemDrive(drive);
    return translatedBy(say, make);
  }

  /** installerctl with INPUT on its stdin (closed right after, empty when there is none). */
  execInstallerctl(args, { timeout, input }) {
    return new Promise((resolve, reject) => {
      const child = execFile("/usr/lib/appmage/appmage-installerctl", args, { timeout }, (error, stdout, stderr) => {
        if (error) { error.stderr = stderr; reject(error); } else resolve({ stdout, stderr });
      });
      childInput(child).end(input);
    });
  }

  async status() {
    if (await this.isInstalled()) return { available: false, mode: "installed", portableSetupAvailable: false, reason: "installed-system" };
    if (!await machineBootAllowed("installer", this.policyPath || MACHINE_POLICY_PATH)) return { available: false, mode: "turned-off", portableSetupAvailable: false, reason: "machine-policy" };
    // Which kind of drive AppMageOS runs from, for the words ("this USB drive" or "this drive").
    const [status, drive] = await Promise.all([this.run(["status"]), systemDrive()]);
    return { ...status, systemDrive: drive };
  }
  /**
   * The drives, at once. Whether AppMageOS can go next to another system on a drive takes a look at that system, which a
   * slow drive takes long for: alongside: { checking: true } until checkAlongside() is asked for that drive.
   */
  async listDisks() {
    const disks = await this.run(["disks"]);
    if (!Array.isArray(disks)) return disks;
    for (const disk of disks) {
      const systems = disk.detectedOperatingSystems || [];
      if (systems.length && !systems.some(system => system.name === "AppMageOS") && !(disk.ineligibleReasons || []).includes("running-system-source")) disk.alongside = { checking: true };
    }
    this.lastDisks = disks;
    return disks;
  }

  /** { refused: null, space: the sizes to offer } or { refused: code, reason: sentence } for one drive, from the checks that the plan makes itself. */
  async checkAlongside(stableId) {
    let refused, space;
    // What could not be asked is refused too.
    try {
      const answer = await this.run(["check-alongside", stableId], 125_000);
      refused = answer?.refused ?? null;
      space = answer?.space;
    }
    catch (error) {
      if (["INSTALL_RUNNING", "INSTALLED_SYSTEM", "MACHINE_POLICY"].includes(error.code)) throw error;
      refused = error.code;
    }
    return refused ? { refused, reason: await this.sentence(refused, await this.aboutDrive(refused, stableId)) } : { refused: null, ...(space ? { space } : {}) };
  }
  // The profile carries the first person's password: it goes to installerctl on stdin, never in
  // argv (any local user can read another process's argv through /proc).
  async createErasePlan(stableId, profile) { return this.planWithRecoveryKey(["plan-erase", stableId], await this.withAccount(await this.withCarry(profile))); }
  // The portable USB keeps the live session's files where they are, so no files or settings are
  // copied; the AppMage Account goes with the plan exactly as on a disk ("Keep me signed in" on
  // every install path): the new person's home gets it while homed creates it.
  async createPortablePlan(profile) {
    const plan = await this.planWithRecoveryKey(["plan-portable"], await this.withAccount(await this.withCarry(profile, { carry: false })));
    this.portablePlanId = plan?.planId;
    return plan;
  }
  async createCoexistPlan(stableId, strategy, profile) {
    return this.planWithRecoveryKey(["plan-coexist", stableId, JSON.stringify(strategy)], await this.withAccount(await this.withCarry(profile)));
  }
  checkPartitionChoices(stableId, choices) { return this.run(["check-partitions", stableId, JSON.stringify(choices)], 125_000); }
  async createManualPlan(stableId, choices, profile) {
    return this.planWithRecoveryKey(["plan-manual", stableId, JSON.stringify(choices)], await this.withAccount(await this.withCarry(profile)));
  }
  async createReinstallPlan(stableId, mode, profile) {
    return this.planWithRecoveryKey(["plan-reinstall", stableId, mode], await this.withAccount(await this.withCarry(profile)));
  }

  /**
   * 0.3 slice: the live session's AppMage Account goes with the plan, on
   * installerctl's stdin with the password (then a D-Bus argument to appmage-installerd), never in
   * argv, env, logs or the page. keepSignedIn (the profile step's "Keep me signed in on the
   * installed system"): the refresh token itself, read here from this session's own keyring, so
   * only the signed-in live account can hand it over and the page never sees it. Otherwise only
   * the account's name and email, so the installed system offers "Sign back in as ...".
   */
  async withAccount(profile, { carry = true } = {}) {
    await this.requireNotInstalled(); // never touches an installed system's sign-in
    const { keepSignedIn, ...rest } = profile || {};
    let accounts = null;
    try {
      accounts = await this.appServer.getService("AppMageAccountService");
      if (!accounts) throw new Error("no account service");
    } catch (error) {
      // Never silent: a missing service once dropped every carried sign-in unnoticed (2026-12-17).
      this.log.warn("installer.account.unavailable", { code: error?.code || "ACCOUNT_SERVICE_UNAVAILABLE" });
      return rest;
    }
    if (carry && keepSignedIn === true) {
      const carried = await accounts.handOverForInstall();
      if (carried) return { ...rest, appmageAccount: carried };
    }
    await accounts.finishHandOver?.({ installed: false }).catch(() => {});
    const hint = carry ? await accounts.signedInAccount?.().catch(() => null) : null;
    return hint ? { ...rest, appmageAccount: hint } : rest;
  }

  /** The install ended: a handed-over sign-in now lives on the installed system, or comes back here. */
  async settleAccountHandOver(installed) {
    try { await (await this.appServer.getService("AppMageAccountService")).finishHandOver({ installed }); } catch (error) {
      this.log.warn("installer.account.handover", { code: error?.code || "ACCOUNT_HANDOVER_FAILED" });
    }
  }

  /**
   * Installerd makes this computer's recovery key (the drive's, spec
   * disk-encryption-and-home-storage.md §5.2) with a plan that encrypts the drive. The key stays
   * in this process (the recovery-key vault); the page gets a revealId it trades once for the
   * key on the reveal screen, so the plan object, UI Controller state and traces never hold it.
   */
  async planWithRecoveryKey(args, profile) {
    // The checks of another system on the drive read its file systems, which a slow drive takes a while for.
    // Longer than installerctl's own 120 s, which then says what happened.
    const plan = await this.run(args, 125_000, JSON.stringify(profile));
    if (plan && typeof plan.recoveryKey === "string") {
      const revealId = depositRecoveryKey(plan.recoveryKey, { purpose: "installer", username: plan.profile?.username });
      plan.recoveryKey = { revealId, mustBeSaved: true };
    }
    return plan;
  }
  /** USB drives the plan's recovery key can be saved to (not the live stick, not the target). */
  listRecoveryKeyDrives(planId) { return this.run(["key-drives", planId]); }
  /**
   * Installerd writes the plan's recovery key (which it holds; it never passes through
   * here) between the window's translated lines into a new file on DEVICE, reads it back and
   * says where it went: { saved, drive, fileName, released }.
   */
  saveRecoveryKey(planId, device, lines) {
    return this.run(["save-key", planId, device], 120_000, JSON.stringify({ before: lines?.before || [], after: lines?.after || [] }));
  }
  async executePlan(planId) {
    await this.requireNotInstalled();
    // The plan's carried sign-in (if any) stays held in this session until the install ends.
    try { await (await this.appServer.getService("AppMageAccountService")).confirmHandOver?.(); } catch {}
    this.portableRun = Boolean(planId) && planId === this.portablePlanId; // which words a failure gets
    return this.run(["execute", planId], 30 * 60_000);
  }
  /** The installer window was closed: while an install runs, say it goes on (a notification). */
  async windowClosed() {
    const progress = await this.getExecutionProgress().catch(() => null);
    if (!progress?.running || progress.complete) return { running: false };
    const t = await serverText(this.appServer);
    const notifications = await Promise.resolve().then(() => this.appServer.getService("OSNotificationService")).catch(() => null);
    await notifications?.addNotification?.({ title: t("Installing AppMageOS"), text: t(CLOSED_WHILE_INSTALLING), appName: t("Installer"),
      appId: "org.appmage.Installer", icon: "device-ssd", category: "system", urgency: "normal" })
      ?.catch?.(error => this.log.warn("installer.window-closed.notice", { error: error?.message }));
    return { running: true };
  }
  async getExecutionProgress() {
    const progress = await this.run(["get-progress"]);
    // After a successful install the live session signs out of the carried account (never revoked:
    // that would end the installed system's copy); after a failure it keeps using it.
    if (progress?.complete) await this.settleAccountHandOver(progress.success === true);
    if (!progress?.complete || progress.success !== false) return progress;
    const code = INSTALLER_CODE.test(String(progress.error || "")) ? progress.error : "INSTALL_FAILED";
    return { ...progress, reason: await this.inTheirLanguage(() => (this.portableRun ? portableErrorMessage : installerErrorMessage)({ code })) };
  }
}
