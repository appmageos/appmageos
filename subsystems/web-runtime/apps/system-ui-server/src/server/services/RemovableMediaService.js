// USB sticks, memory cards and external disks for the person at this computer (project/docs/architecture/specs/removable-media.md):
// opens one when it is plugged in, says what it is doing, and ejects it. Root1 does the privileged part and decides which disk may
// be touched; this service never says "you can remove it now" unless Root1 answered safeToRemove.
import { rootReason } from "../helpers/root-refusal.js";
import { spawn } from "node:child_process";
import path from "node:path";
import { BaseService, childEnvironment, readJsonSafe, writeJsonAtomic } from "../../../../user-session-server/src/runtime-kit/index.js";
import { SessionLock } from "../desktop/SessionLock.js";
import { askPerson } from "../desktop/PersonQuestion.js";
import { serverText } from "../desktop/serverText.js";
import { mediaName, mediaReason } from "../../client/core/RemovableMediaText.js";
import { currentActor } from "../helpers/agent-actor.js";
import { available } from "../helpers/availability.js";
import { isLoginScreenAccount } from "../helpers/login-screen.js";
import { flushFileSystem, readRemovableDisks } from "../helpers/removable-disks.js";

const SETTLE_MS = 400; // one plug-in is a burst of events
const ANSWER_MS = 20_000; // a caller waits this long for an eject; the notification tells the rest
const MONITOR_RETRY_MS = 5000;
const ROOT_TIMEOUT_MS = 31 * 60_000;
// Only these open by themselves. Every other format runs far more of the kernel on whatever the disk contains, so a person has
// to ask for it with a click.
const OPENS_BY_ITSELF = new Set(["vfat", "exfat"]);
const ENCRYPTED = new Set(["crypto_LUKS", "BitLocker"]);
const MAX_VOLUMES = 16; // opened of one disk
const MAX_OPENINGS = 10; // by themselves, in OPENINGS_MS: a loose plug or a hostile device must not keep the computer busy
const OPENINGS_MS = 60_000;
const SETTLE_MAX_MS = 2000; // events that never stop do not put off the look forever
// Root1 asks logind, which hears of an unlock up to a quarter of a minute after this session does.
const LOCK_RETRY_MS = [300, 700, 2000, 5000, 10_000];
const LAST_DATA_MS = 4000; // before signing out, restarting or shutting down; after that the person is asked
const WRITE_ERROR_MS = 60_000; // how long the question about ending the session names a disk that lost data
const noticeId = disk => `removable-media-${disk.id}`;

export default class RemovableMediaService extends BaseService {
  constructor(appServer, config = {}) {
    super(appServer, config);
    this.uid = config.uid ?? process.getuid?.() ?? 0;
    this.read = config.read || (() => readRemovableDisks(this.uid));
    this.flush = config.flush || flushFileSystem;
    this.spawnMonitor = config.spawnMonitor || (() => spawn("udevadm", ["monitor", "--udev", "--subsystem-match=block"], { stdio: ["ignore", "pipe", "ignore"], env: childEnvironment() }));
    this.answerMs = config.answerMs ?? ANSWER_MS;
    this.lockRetryMs = config.lockRetryMs ?? LOCK_RETRY_MS;
    this.ask = config.ask || (text => askPerson(this.appServer, text));
    this.lockTries = 0; // looks since the last time Root1 took the screen for locked
    this.runtimeFile = config.runtimeFile ?? (process.env.XDG_RUNTIME_DIR ? path.join(process.env.XDG_RUNTIME_DIR, "appmage/ejected-disks.json") : null);
    this.installed = config.installed || (async () => (await available("media:kept")).available);
    this.createLock = config.createLock || (options => new SessionLock(options));
    this.disks = [];
    this.work = new Map(); // disk id -> "opening" | "writing"
    this.ejected = new Set(); // disk ids; a disk that is plugged in again has a new one
    this.tried = new Set(); // volumes that were opened (or refused) once, so one closed on purpose stays closed
    this.problems = new Map(); // volume id -> the refusal
    this.repair = new Set(); // volume ids opened for reading because the disk has errors
    this.openings = []; // when a disk was opened by itself
    this.writing = new Map(); // disk id -> writeOut that still goes on
    this.queue = Promise.resolve();
  }

  async initialize() {
    if (this.config.loginScreen ?? isLoginScreenAccount()) return; // it opens nothing; the live session's account does, whatever its number
    if (this.runtimeFile) for (const id of [].concat(await readJsonSafe(this.runtimeFile, []) || [])) this.ejected.add(String(id));
    this.lock = this.createLock({ log: this.log, onChange: locked => { this.lockTries = 0; if (!locked) void this.refresh(); } });
    this.watch();
    void this.refresh();
    // A lock state that was not known yet counts as locked: look again once it is.
    void this.lock.start?.()?.then(() => this.refresh());
  }

  /** udev says when a disk came, went or was formatted. Nothing is polled. */
  watch() {
    if (this.stopped) return;
    let child;
    const again = () => { if (!this.stopped && this.monitor === child) { this.monitor = null; this.retry = setTimeout(() => { this.watch(); void this.refresh(); }, MONITOR_RETRY_MS); this.retry.unref?.(); } };
    child = this.monitor = this.spawnMonitor();
    child.stdout?.on("data", () => {
      clearTimeout(this.settle);
      this.since ??= Date.now();
      this.settle = setTimeout(() => { this.since = null; void this.refresh(); }, Math.min(SETTLE_MS, Math.max(0, this.since + SETTLE_MAX_MS - Date.now())));
      this.settle.unref?.();
    });
    child.on?.("error", error => { this.log.warn("Plugged-in disks are not noticed: udevadm did not start", { code: error?.code }); again(); });
    child.on?.("exit", again);
    child.unref?.();
  }

  async destroy() {
    this.stopped = true;
    clearTimeout(this.settle); clearTimeout(this.retry); clearTimeout(this.lockRetry);
    this.lock?.stop();
    this.monitor?.kill?.();
  }

  /** One pass at a time: read, let go of what was pulled out, open what is new. */
  refresh() {
    this.queue = this.queue.then(() => this._refresh()).catch(error => this.log.warn("Plugged-in disks could not be read", { code: error?.code, error: error?.message }));
    return this.queue;
  }

  async _refresh() {
    const before = this.disks;
    this.disks = await this.read();
    const here = new Set(this.disks.map(disk => disk.id));
    for (const disk of before.filter(item => !here.has(item.id))) await this._gone(disk);
    const remembered = this.ejected.size;
    for (const id of [...this.ejected]) if (!here.has(id)) this.ejected.delete(id);
    if (this.ejected.size !== remembered) await this._remember();
    this._changed();
    if (await this._mayOpen()) for (const disk of this.disks) await this._openNew(disk);
  }

  async _mayOpen() {
    if (!this.disks.length || !(await this.lock?.isUnlocked())) return false;
    // While AppMageOS is tried from its install drive a disk opens on a click only: the installer refuses a disk that is open.
    if (!(await this.installed())) return false;
    // The installer writes to a disk that may well be a USB one.
    const session = await Promise.resolve().then(() => this.appServer.getService("DesktopSessionService")).catch(() => null);
    return !(await session?.installRunning?.().catch(() => true));
  }

  async _openNew(disk) {
    if (this.ejected.has(disk.id) || this.work.has(disk.id)) return;
    const key = volume => `${volume.id}/${volume.uuid || ""}/${volume.fileSystem || ""}`;
    const seen = disk.volumes.slice(0, MAX_VOLUMES).filter(volume => !volume.path && !this.tried.has(key(volume)));
    if (!seen.length) return;
    const now = Date.now();
    this.openings = this.openings.filter(time => now - time < OPENINGS_MS);
    if (this.openings.length >= MAX_OPENINGS) return; // it is in Files, and a click opens it
    this.openings.push(now);
    const fresh = seen.filter(volume => !volume.fileSystem || ENCRYPTED.has(volume.fileSystem) || OPENS_BY_ITSELF.has(volume.fileSystem));
    if (!fresh.length) {
      for (const volume of seen) this.tried.add(key(volume));
      const t = await serverText(this.appServer);
      await this._notify(disk, mediaName(t, disk), t("Click it in Files to open it."));
      return;
    }
    const answers = [];
    for (const volume of fresh) {
      this.tried.add(key(volume));
      const answer = await this._open(disk, volume);
      if (["NOT_HERE", "LOCKED"].includes(answer.code)) this.tried.delete(key(volume)); // tried again at the next unlock or plug-in
      answers.push(answer);
    }
    if (answers.some(answer => answer.code === "LOCKED")) { this.openings.pop(); this._lookAgain(); } else this.lockTries = 0;
    if (answers.some(answer => ["NOT_HERE", "LOCKED", "OTHER_ACCOUNT", "GONE", "NOT_REMOVABLE", "IN_USE_BY_SYSTEM"].includes(answer.code))) return;
    const t = await serverText(this.appServer);
    const opened = answers.find(answer => answer.ok);
    const text = !opened ? mediaReason(t, answers[0]) : answers.some(answer => answer.needsRepair) ? t("You can read it but not change it: it was not ejected safely or has errors. Check it on the computer it was last used with.")
      : opened.readOnly ? t("You can read it, but it cannot be changed.") : t("It is ready to use in Files.");
    await this._notify(disk, mediaName(t, disk), text);
  }

  /** Root1 took the screen for locked, and it was unlocked a moment ago: look again soon. Behind a real lock the unlock does it. */
  _lookAgain() {
    const wait = this.lockRetryMs[this.lockTries];
    if (wait === undefined || this.stopped) return;
    this.lockTries += 1;
    clearTimeout(this.lockRetry);
    this.lockRetry = setTimeout(() => void this.refresh(), wait);
    this.lockRetry.unref?.();
  }

  async _open(disk, volume) {
    this.work.set(disk.id, "opening");
    this._changed();
    const answer = !volume.fileSystem ? { ok: false, code: "NO_FILE_SYSTEM" } : ENCRYPTED.has(volume.fileSystem) ? { ok: false, code: "ENCRYPTED" }
      : await this._root("mount", volume.id);
    this.work.delete(disk.id);
    if (answer.ok) {
      Object.assign(volume, { path: answer.path, readOnly: Boolean(answer.readOnly) });
      this.problems.delete(volume.id);
      this.repair[answer.needsRepair ? "add" : "delete"](volume.id);
      this.ejected.delete(disk.id);
      await this._remember();
      // An earlier copy that was cut off when this disk was pulled out left an unfinished file here.
      void Promise.resolve().then(() => this.appServer.getService("TaskRunnerService")).then(tasks => tasks?.cleanInterruptedTransfers?.()).catch(() => {});
    } else this.problems.set(volume.id, answer);
    this._changed();
    return answer;
  }

  async _gone(disk) {
    for (const volume of disk.volumes) { this.problems.delete(volume.id); this.repair.delete(volume.id); }
    for (const key of [...this.tried]) if (disk.volumes.some(volume => key.startsWith(`${volume.id}/`))) this.tried.delete(key);
    const open = disk.volumes.filter(volume => volume.path);
    const notifications = await this._notifications();
    try { notifications?.dismissNotification?.(noticeId(disk)); } catch { /* it was not shown */ }
    // While it is being ejected its end belongs to the eject: a hard disk that switches off is gone too, and safely.
    if (!open.length || this.ejected.has(disk.id) || this.work.get(disk.id) === "writing") return;
    await this._pulledOut(disk, open);
  }

  async _pulledOut(disk, open) {
    await this._root("tidy", "-");
    if (open.every(volume => volume.readOnly)) return;
    const t = await serverText(this.appServer);
    await this._notify(disk, t("{name} was removed before it was ejected", { name: mediaName(t, disk) }), t("Files that were still being written to it may be incomplete. Check them when you plug it in again."), "critical");
  }

  // --- what the person and the Assistant ask for ---

  /** Every plugged-in disk with its state: open, closed, opening, writing or ejected. */
  list() {
    return this.disks.map(({ volumes, ...disk }) => ({
      ...disk,
      state: this.work.get(disk.id) || (volumes.some(volume => volume.path) ? "open" : this.ejected.has(disk.id) ? "ejected" : "closed"),
      volumes: volumes.map(({ uuid, ...volume }) => ({ ...volume, needsRepair: this.repair.has(volume.id), problem: volume.path ? null : this.problems.get(volume.id) || null }))
    }));
  }

  /** A disk by its id, a volume's id, a folder on it, or its name when only one has it. */
  find(ref) {
    const wanted = String(ref || "");
    const exact = this.disks.find(disk => disk.id === wanted || disk.volumes.some(volume => volume.id === wanted || (volume.path && (wanted === volume.path || wanted.startsWith(`${volume.path}/`)))));
    if (exact) return exact;
    const named = this.disks.filter(disk => [disk.name, ...disk.volumes.map(volume => volume.name)].some(name => name && name.toLowerCase() === wanted.toLowerCase()));
    return named.length === 1 ? named[0] : null;
  }

  /** Of a FAT or exFAT disk there is little to fear. For the Assistant to open any other, the person says so. Null: go on. */
  async _notAllowed(disk, volumes) {
    const unusual = volumes.some(volume => !volume.path && volume.fileSystem && !ENCRYPTED.has(volume.fileSystem) && !OPENS_BY_ITSELF.has(volume.fileSystem));
    if (!unusual) return null;
    try {
      const said = await this.ask(t => ({ title: t("Open {name}?", { name: mediaName(t, disk) }),
        message: t("The Assistant wants to open this disk. Allow it only if you know where the disk comes from: a disk made to do harm could damage this computer when it is opened.") }));
      return said === "allow" ? null : { ok: false, code: "NOT_ALLOWED" };
    } catch (error) {
      if (error?.code !== "QUESTION_NOT_SHOWN") throw error;
      return { ok: false, code: "NOT_ASKED" };
    }
  }

  /** `actor` is who asks when it is not a person: "assistant" or "automation". */
  async open(ref, { actor = currentActor() } = {}) {
    await this.refresh();
    const disk = this.find(ref);
    if (!disk) return { ok: false, code: "GONE" };
    if (this.work.has(disk.id)) return { ok: false, code: "WORKING" };
    if (!(await this.lock?.isUnlocked())) return { ok: false, code: "LOCKED" };
    const volumes = disk.volumes.some(volume => volume.id === ref) ? disk.volumes.filter(volume => volume.id === ref) : disk.volumes.slice(0, MAX_VOLUMES);
    const refused = actor ? await this._notAllowed(disk, volumes) : null;
    if (refused) return refused;
    let first = null;
    for (const volume of volumes) {
      const answer = volume.path ? { ok: true, path: volume.path, readOnly: volume.readOnly } : await this._openNow(disk, volume);
      if (!first || (answer.ok && !first.ok)) first = answer;
    }
    return first;
  }

  /** A click right after the unlock waits until Root1 knows of it too. */
  async _openNow(disk, volume) {
    for (const wait of [...this.lockRetryMs, null]) {
      const answer = await this._open(disk, volume);
      if (answer.code !== "LOCKED" || wait === null || !(await this.lock?.isUnlocked())) return answer;
      await new Promise(resolve => { setTimeout(resolve, wait); });
    }
  }

  /**
   * Writes out what is left, closes the disk and says whether it can be pulled out. A slow stick can need many minutes: after
   * waitMs the answer is { ok: true, state: "writing", safeToRemove: false } and a notification brings the result.
   */
  async eject(ref, { waitMs = this.answerMs } = {}) {
    await this.refresh();
    const disk = this.find(ref);
    if (!disk) return { ok: false, code: "GONE" };
    if (this.work.has(disk.id)) return { ok: false, code: "WORKING" };
    if (await this._copying(disk)) return { ok: false, code: "COPYING" };
    let late = false;
    const done = this._close(disk, "eject").then(async answer => {
      const t = await serverText(this.appServer);
      if (answer.ok) await this._notify(disk, t("You can remove {name} now", { name: mediaName(t, disk) }), t("Everything was written to it."));
      else if (late) await this._notify(disk, t("Do not remove {name} yet", { name: mediaName(t, disk) }), mediaReason(t, answer), "critical");
      return answer;
    });
    let timer;
    const wait = new Promise(resolve => { timer = setTimeout(() => { late = true; resolve({ ok: true, state: "writing", safeToRemove: false }); }, waitMs); });
    return Promise.race([done, wait]).finally(() => clearTimeout(timer));
  }

  /** Before a plugged-in disk is formatted in Settings: writes out and closes what is open on it. Nothing else changes. */
  async release(kernelName) {
    await this.refresh();
    const disk = this.disks.find(item => [item, ...item.volumes].some(part => part.id.split(":")[0] === kernelName));
    if (!disk || !disk.volumes.some(volume => volume.path)) return { ok: true, closed: 0 };
    if (this.work.has(disk.id)) return { ok: false, code: "WORKING" };
    if (await this._copying(disk)) return { ok: false, code: "COPYING" };
    return this._close(disk, "unmount");
  }

  async _copying(disk) {
    const paths = disk.volumes.map(volume => volume.path).filter(Boolean);
    const tasks = await Promise.resolve().then(() => this.appServer.getService("TaskRunnerService")).catch(() => null);
    const inUse = [...(tasks?.transferFolders?.values?.() || [])].flat();
    return paths.some(place => inUse.some(used => used === place || used.startsWith(`${place}/`)));
  }

  async _close(disk, action) {
    this.work.set(disk.id, "writing");
    this._changed();
    const open = disk.volumes.filter(volume => volume.path).map(volume => ({ ...volume }));
    let answer;
    try {
      answer = await this._whileWriting(disk, async () => {
        for (const volume of open) await this.flush(volume.path);
        return this._root(action, disk.id);
      });
      if (action === "eject" && answer.ok && answer.safeToRemove !== true) answer = { ok: false, code: "FAILED" };
    } catch (error) {
      answer = { ok: false, code: error?.code === "WRITE_FAILED" ? "WRITE_FAILED" : "FAILED" };
    }
    this.work.delete(disk.id);
    if (answer.ok) {
      if (action === "eject") this.ejected.add(disk.id);
      for (const item of [disk, this.disks.find(other => other.id === disk.id)]) for (const volume of item?.volumes || []) volume.path = null;
      await this._remember();
    }
    this._changed();
    if (!answer.ok && open.length && !this.disks.some(item => item.id === disk.id)) await this._pulledOut(disk, open);
    void this.refresh();
    return answer.ok && action === "eject" ? { ...answer, state: "ejected" } : answer;
  }

  /**
   * Before the session ends: writes out the open disks. One that needs longer than waitMs is named in the question that the
   * person then gets (SessionEndService), and is no longer in the way when it has everything. Root1 closes them afterwards.
   */
  async writeOut({ waitMs = LAST_DATA_MS } = {}) {
    let timer;
    const late = new Promise(resolve => { timer = setTimeout(resolve, waitMs); });
    const disks = this.disks.filter(disk => !this.work.has(disk.id) && disk.volumes.some(volume => volume.path && !volume.readOnly));
    await Promise.race([Promise.all(disks.map(disk => this._writeOut(disk))), late]).finally(() => clearTimeout(timer));
  }

  _writeOut(disk) {
    const running = this.writing.get(disk.id);
    if (running) return running;
    const work = this._whileWriting(disk, async () => {
      for (const volume of disk.volumes) if (volume.path && !volume.readOnly) await this.flush(volume.path);
    }).catch(async error => {
      this.log.warn("A disk did not take the last data before the session ends", { code: error?.code });
      const t = await serverText(this.appServer);
      await this._sessionEnd("register", { ...this._activity(disk, t("The last data could not be written to {name}", { name: mediaName(t, disk) })), ttlMs: WRITE_ERROR_MS });
    }).finally(() => this.writing.delete(disk.id));
    this.writing.set(disk.id, work);
    return work;
  }

  /** Signing out, restarting and shutting down ask first while this runs. */
  async _whileWriting(disk, run) {
    const t = await serverText(this.appServer);
    const activity = this._activity(disk, t("Writing the last data to {name}", { name: mediaName(t, disk) }));
    await this._sessionEnd("register", activity);
    try { return await run(); } finally { await this._sessionEnd("release", activity.id); }
  }

  _activity(disk, label) { return { id: noticeId(disk), app: "org.appmage.Files", label, kind: "interrupts" }; }

  async _sessionEnd(method, value) {
    const service = await Promise.resolve().then(() => this.appServer.getService("SessionEndService")).catch(() => null);
    try { return service?.[method]?.(value); } catch (error) { this.log.warn("A disk that is written to is not named when the session ends", { code: error?.code }); }
  }

  // --- plumbing ---

  async _root(action, volume) {
    try {
      const root = await this.appServer.getService("Root1ClientService");
      return await root.run(["removable-media", action, volume], { timeout: ROOT_TIMEOUT_MS, domain: "Removable disk" });
    } catch (error) {
      const refused = rootReason(error) === "NotAuthorized";
      this.log[refused ? "info" : "warn"]("A removable-disk request was not answered", { action, error: error?.message });
      return { ok: false, code: refused ? "NOT_HERE" : "FAILED" };
    }
  }

  _changed() {
    const list = this.list();
    const said = JSON.stringify(list);
    if (said === this.said) return;
    this.said = said;
    this.appServer.io?.emit?.("removable-media-changed", list);
  }

  async _remember() {
    if (!this.runtimeFile) return;
    await writeJsonAtomic(this.runtimeFile, [...this.ejected], { mode: 0o600 }).catch(error => this.log.warn("Ejected disks could not be remembered", { code: error?.code }));
  }

  _notifications() { return Promise.resolve().then(() => this.appServer.getService("OSNotificationService")).catch(() => null); }

  async _notify(disk, title, text, urgency = "normal") {
    const t = await serverText(this.appServer);
    await Promise.resolve((await this._notifications())?.addNotification?.({ id: noticeId(disk), title, text, urgency, appName: t("Files"), appId: "org.appmage.Files", icon: "usb-drive", category: "system" }))
      .catch(error => this.log.warn("A removable-disk notice failed", { error: error?.message }));
  }
}
