import { BaseService } from "../../../../user-session-server/src/runtime-kit/index.js";
import { serverText } from "../desktop/serverText.js";
import { normalizeAction } from "../desktop/SessionEnd.js";
import { sessionLocked } from "../desktop/SessionLock.js";
import { LOCKED_EXIT_SENTENCE, lockedExitQuestions, lockedExitRefusal } from "../desktop/LockedExit.js";
import { systemInterface } from "../helpers/system-bus.js";
import { machineHasPassword, NO_PASSWORD_WORDS } from "../helpers/machine-policy.js";

// While AppMageOS is being installed, nothing may restart, power off, suspend
// or log out the computer. The installer daemon also holds a logind block inhibitor for the run.
export const INSTALL_RUNNING_SENTENCE = "AppMageOS is being installed. Restart once it finishes.";
const INSTALL_GUARDED_ACTIONS = new Set(["logout", "reboot", "poweroff", "shutdown", "suspend", "hibernate"]);

export default class DesktopSessionService extends BaseService {
  async initialize() {
    this.identity = await this.appServer.getService("OSIdentityService");
    this.processService = await this.appServer.getService("OSProcessService");
    this.privilegedActions = await this.appServer.getService("OSPrivilegedActionService");
  }

  async getSessionState() {
    const user = this.contextManager.get("osUser");
    const capabilities = await this.privilegedActions.capabilities().catch(() => ({
      canPowerOff: false,
      canReboot: false,
      canSuspend: false
    }));
    let uid = null;
    try {
      const current = this.identity.getCurrentUser({ allowFallback: false });
      const numeric = Number(current?.uid);
      if (Number.isInteger(numeric) && numeric >= 0) uid = numeric;
    } catch {
      const numeric = Number(user?.uid);
      if (Number.isInteger(numeric) && numeric >= 0) uid = numeric;
    }
    return {
      user: user?.username || "public",
      uid,
      mode: "local",
      ...capabilities,
      // The one answer every Suspend button uses (Quick Settings, login screen, Assistant).
      canSuspend: (await this.suspendAvailability(capabilities)).canSuspend,
      // Whether the lock screen offers to sign out, restart and shut down (Settings > Login Screen).
      lockScreenActions: await this.lockScreenActions().catch(() => false)
    };
  }

  /** The administrator's switch, on unless it was switched off. An error when it can't be read. */
  async lockScreenActions() {
    const config = await this.appServer.getService("OSConfigurationService");
    return (await config.loginScreen.readSettings()).lockScreenActions !== false;
  }

  /**
   * Ending the session while the screen is locked (session-end.md, "On a locked screen"): only when nothing can be
   * lost, whoever asks. Every refusal reads the same; the reason is in the journal.
   */
  async endLockedSession(action) {
    let refusal;
    try {
      const service = async (name) => (await this.appServer.getService(name)) || Promise.reject(new Error(`${name} is not there`));
      const login = () => systemInterface("org.freedesktop.login1", "/org/freedesktop/login1", "org.freedesktop.login1.Manager");
      const sessionClass = async (path) => {
        const value = await (await systemInterface("org.freedesktop.login1", path, "org.freedesktop.DBus.Properties")).Get("org.freedesktop.login1.Session", "Class");
        return String(value?.value ?? value ?? "");
      };
      refusal = await this.lockScreenActions() ? await lockedExitRefusal(lockedExitQuestions(action, { service, login, sessionClass })) : "switched off";
    } catch { refusal = "no answer"; }
    if (!refusal) return this.performAction(action);
    this.log.info("DesktopSessionService: refused on a locked screen", { action, refusal });
    return { accepted: false, action, code: "LOCKED_WITH_WORK", error: (await serverText(this.appServer))(LOCKED_EXIT_SENTENCE) };
  }

  /**
   * Whether Suspend can be offered and done here, the single source for every surface:
   * logind supports it for this caller (os.power.suspend role) and Settings > Power allows it.
   * reason: "unsupported" (logind or the caller's role) | "not-allowed" (Allow suspend off, or the
 * machine default before login) | "remote-session" / "inhibited" (login screen only) | null.
   */
  async suspendAvailability(capabilities = null) {
    const logind = capabilities || await this.privilegedActions.capabilities().catch(() => ({ canSuspend: false }));
    if (!logind.canSuspend) return { canSuspend: false, reason: "unsupported" };
    if (!(await this.suspendAllowed())) return { canSuspend: false, reason: "not-allowed" };
    const power = await Promise.resolve().then(() => this.appServer.getService("PowerService")).catch(() => null);
    const hold = await power?.loginScreenHold?.().catch(() => null);
    if (hold) return { canSuspend: false, reason: hold };
    return { canSuspend: true, reason: null };
  }

  /** Whether Suspend is allowed here (PowerService); allowed when it cannot be asked. */
  async suspendAllowed() {
    const power = await Promise.resolve().then(() => this.appServer.getService("PowerService")).catch(() => null);
    if (!power?.suspendPolicy) return true;
    return (await power.suspendPolicy().catch(() => ({ allowed: true }))).allowed;
  }

  /**
   * A shell session action. Logout, restart and shutdown first go through SessionEndService
   *: with work still busy, the person is asked on screen and nothing happens until
   * they answer (Cancel / Do it anyway / When these finish).
   */
  async requestAction(action, context = {}) {
    // The lock screen says that it asks: right after a restart of this server the lock may not be known yet.
    const ending = normalizeAction(action);
    if (ending && (context?.atLockScreen === true || await sessionLocked(this.appServer) !== false)) return this.endLockedSession(ending);
    if (INSTALL_GUARDED_ACTIONS.has(action) && await this.installRunning()) {
      const t = await serverText(this.appServer);
      const error = t(INSTALL_RUNNING_SENTENCE);
      this.log.info("DesktopSessionService: refused while installing", { action });
      const notifications = await Promise.resolve().then(() => this.appServer.getService("OSNotificationService")).catch(() => null);
      await notifications?.addNotification?.({ title: t("Installing AppMageOS"), text: error, appName: t("Installer"), icon: "device-ssd", category: "system", urgency: "normal" })
        ?.catch?.(notifyError => this.log.warn("DesktopSessionService: install notice failed", { error: notifyError?.message }));
      return { accepted: false, action, code: "INSTALL_RUNNING", error };
    }
    if (["logout", "reboot", "poweroff", "shutdown"].includes(action)) {
      // A plugged-in disk that still needs time for its last data is one of the things the person is asked about.
      await Promise.resolve().then(() => this.appServer.getService("RemovableMediaService")).then((media) => media?.writeOut?.())
        .catch((error) => this.log.warn("DesktopSessionService: plugged-in disks were not written out", { error: error?.message }));
      const sessionEnd = await this.appServer.getService("SessionEndService").catch(() => null);
      const gate = sessionEnd ? await sessionEnd.begin(action, { origin: context?.origin || "desktop" }) : { proceed: true };
      if (!gate.proceed) return { accepted: false, action, ...gate };
    }
    // Suspend is refused where it is not allowed, and warns first while a remote session
    // is connected (the person answers on screen; nothing happens until then).
    // At the lock screen nobody would see that warning, and a suspended computer loses nothing.
    if (action === "suspend") {
      const power = await Promise.resolve().then(() => this.appServer.getService("PowerService")).catch(() => null);
      const gate = power?.suspendGate ? await power.suspendGate({ origin: context?.origin || "desktop", confirmed: context?.atLockScreen === true && await sessionLocked(this.appServer) === true }) : { proceed: true };
      if (!gate.proceed) return { accepted: false, action, ...gate };
    }
    return this.performAction(action);
  }

  /** Whether an installation runs now, from the installer's own progress (InstallerService). */
  async installRunning() {
    const installer = await Promise.resolve().then(() => this.appServer.getService("InstallerService")).catch(() => null);
    if (!installer?.getExecutionProgress) return false;
    if (await installer.isInstalled?.().catch(() => false)) return false;
    const progress = await installer.getExecutionProgress().catch(() => null);
    return Boolean(progress?.running && !progress.complete);
  }

  /** Performs it with no busy check: only for SessionEndService, after the person's answer. */
  async performAction(action) {
    this.log.info(`DesktopSessionService: Executing action "${action}"`);
    let command = null;
    if (normalizeAction(action)) {
      await Promise.resolve().then(() => this.appServer.getService("SessionEndService")).then((ending) => ending?.lastChanges?.())
        .catch((error) => this.log.warn("DesktopSessionService: the windows were not told", { error: error?.message }));
    }

    if (action === "reboot") {
      return this.privilegedActions.requestAction("os.power.reboot");
    } else if (action === "poweroff" || action === "shutdown") {
      return this.privilegedActions.requestAction("os.power.poweroff");
    } else if (action === "suspend") {
      if (!(await this.suspendAllowed())) return { accepted: false, action, code: "SUSPEND_NOT_ALLOWED", error: "Suspend is not allowed on this computer (Settings > Power > Allow suspend)." };
      return this.privilegedActions.requestAction("os.power.suspend");
    } else if (action === "logout") {
      // The sign-out sound (feedback sounds; off by default) plays before the session ends.
      const audio = await Promise.resolve().then(() => this.appServer.getService("AudioEngineService")).catch(() => null);
      await audio?.playEvent?.("desktop-logout", { waitForEnd: true, maxWaitMs: 1500 })?.catch?.(() => null);
      command = ["/usr/lib/appmage/appmage-log-out"];
    } else if (action === "lock") {
      // Wallet's show/copy grace ends with the session lock.
      await Promise.resolve().then(() => this.appServer.getService("KeyringService")).then((keyring) => keyring?.endRevealGrants?.("session-lock")).catch(() => {});
      if (!(await machineHasPassword(this.machinePolicyPath))) {
        const t = await serverText(this.appServer), error = t(NO_PASSWORD_WORDS.lock);
        const notifications = await Promise.resolve().then(() => this.appServer.getService("OSNotificationService")).catch(() => null);
        await notifications?.addNotification?.({ title: t("Lock Screen"), text: error, appName: t("System"), icon: "lock", category: "system", urgency: "normal" })
          ?.catch?.((failed) => this.log.warn("DesktopSessionService: the notice about the lock was not shown", { error: failed?.message }));
        return { accepted: false, action, code: "NO_PASSWORD", error };
      }
      command = ["systemctl", "--user", "start", "os-shell-lock.service"];
    }

    if (command) {
      try {
        const result = await this.processService.runUserCommand(command);
        if (!result.success) {
          this.log.error(`Failed to execute ${action} command:`, result.error);
          return { accepted: false, action, reason: result.error || "Command failed." };
        }
      } catch (err) {
        this.log.error(`Failed to execute session action ${action}:`, err);
        return { accepted: false, action, reason: err.message };
      }
      return { accepted: true, action };
    }

    return {
      accepted: false,
      action,
      reason: `Action "${action}" is not supported.`
    };
  }
}
