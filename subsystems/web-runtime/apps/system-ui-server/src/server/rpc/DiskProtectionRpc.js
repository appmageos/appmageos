// This computer's drive encryption (disk-encryption-and-home-storage.md §5.8, §7): its status for
// Settings, os-cfg and the Assistant (`os-cfg disk status` = `os disk status`,
// ai/commands/cli/disk.js), and the administrator's human-only actions in Settings › Security.
//
// The recovery key is a machine secret (D3): showing it and making a new one are agent: false,
// human-only, and need a fresh administrator approval for the "disk.recovery-key" scope, used once:
// that approval never opens the administrator window; the session agent and Root1 each spend it on
// this one action (OSElevationService.armOneTimeGrant spends the token).
// Root1 returns the key to this server only (session agent → Root1, polkit auth_admin); it goes
// into the recovery-key vault and the page gets a revealId for OsRecoveryKeyReveal. The key is
// never logged, never in argv and never in a result an agent can see.
import * as ask from "../helpers/settings-questions.js";
import { BaseRpc, rpcMethod, z } from "../../../../user-session-server/src/runtime-kit/index.js";
import * as vault from "../helpers/recovery-key-vault.js";
import { rootReason } from "../helpers/root-refusal.js";
import { noteElevationNeed } from "../helpers/elevation-needs.js";
import { actorFrom, humanOnlyError, refuseAgentWithoutYes } from "../helpers/agent-actor.js";

const SETTINGS_APP = "org.appmage.Settings";
export const RECOVERY_KEY_SCOPE = "disk.recovery-key";

/** Root1 error names (the session agent passes them on) → what Settings says; never Root1's text. */
// The page says them in the person's language by the code (SecurityPanel.diskFailure).
export const ERRORS = [
  ["NotEncrypted", "This computer isn't encrypted, so it has no recovery key."],
  ["RecoveryKeyMissing", "This computer's recovery key isn't stored on it, so it can't be shown or replaced here."],
  ["RateLimited", "Too many attempts. Wait a few minutes, then try again."],
  ["Busy", "The drive is busy with another change. Try again in a moment."],
  ["NotAuthorized", "Only an administrator can do this."],
  ["RecoveryKeyMayHaveChanged", "The recovery key may have changed. Choose Show recovery key and write it down."],
  ["SecurityChipSilent", "This computer's security chip didn't answer. Nothing was changed: the drive unlocks automatically again as soon as the chip answers. Restarting the computer may help."],
  ["ResealFailed", "Automatic unlock could not be set up again; the recovery key will be needed at the next startup."],
];

/** Root1 gives these before it changes the key. After any other failure of a new key, or no answer, the new key may
 * already be the one that works (rotate_key stores it before it removes the old one). */
const BEFORE_NEW_KEY = new Set(["NotEncrypted", "RecoveryKeyMissing", "RateLimited", "Busy", "NotAuthorized"]);
const newKeyError = (error) => diskProtectionError(BEFORE_NEW_KEY.has(rootReason(error)) ? error : { type: "RecoveryKeyMayHaveChanged" });

export function diskProtectionError(error) {
  const reason = rootReason(error);
  const match = ERRORS.find(([name]) => name === reason);
  const failure = new Error(match ? match[1] : "This change to the drive's protection didn't work.");
  failure.code = match ? match[0] : "OperationFailed";
  return failure;
}

export default class DiskProtectionRpc extends BaseRpc {
  static ownerApps = ["org.appmage.Settings"];

  @rpcMethod({ permission: "system-only", risk: "read",
    description: "Whether this computer's drive, and so every home folder and file on it, is encrypted and unlocks by itself at startup: encrypted, reason when it isn't (no security chip, turned off at install, live session), tpmBound (automatic unlock on), keyStored (an administrator can see the recovery key in Settings › Security), lost (reported lost: automatic unlock off), lastRecoveryBootAt, resealNotice, and homeLimitsMode (off, squota, qgroup, or unknown when it can't be read). Never the key.",
    intents: ["is my drive encrypted"],
    schema: z.object({}).optional() })
  async getStatus() {
    const homed = await this.appServer.getService("HomedUserService");
    try {
      return await homed.diskProtection();
    } catch (error) {
      this.log?.warn?.("disk-protection.status-unavailable", { errorClass: error?.name || "Error" });
      return { encrypted: false, unavailable: true };
    }
  }

  @rpcMethod({ permission: "system-only", agent: false, closed: "secret", sensitive: true, risk: "privileged",
    description: "Show this computer's recovery key on the recovery screen (administrator, Settings › Security). Returns a revealId, never the key. Human-only.",
    schema: z.object({}).optional() })
  async showRecoveryKey(_params, context) {
    return this.reveal("disk-recovery-key-show", "show", context);
  }

  @rpcMethod({ permission: "system-only", agent: false, closed: "secret", sensitive: true, risk: "destructive",
    description: "Make a new recovery key for this computer; the old one stops working (administrator, Settings › Security). Returns a revealId for the new key, never the key. Human-only.",
    schema: z.object({}).optional() })
  async makeNewRecoveryKey(_params, context) {
    return this.reveal("disk-recovery-key-rotate", "new", context);
  }

  @rpcMethod({ permission: "system-only", asksPerson: { says: ask.unlockAtStartup }, sensitive: true, risk: "privileged", check: "DiskProtectionRpc.getStatus",
    description: "Turn automatic unlock back on after a lost report or a failed re-seal (administrator, Settings › Security).",
    schema: z.object({}).optional() })
  async turnAutomaticUnlockBackOn(_params, context) {
    await this.requireHumanAdmin("DiskProtectionRpc.turnAutomaticUnlockBackOn", context);
    try {
      return await this.root("disk-tpm-reseal");
    } catch (error) {
      throw diskProtectionError(error);
    }
  }

  async reveal(verb, kind, context) {
    await this.requireHumanAdmin(`DiskProtectionRpc.${kind === "new" ? "makeNewRecoveryKey" : "showRecoveryKey"}`, context);
    let result;
    try {
      result = await this.root(verb);
    } catch (error) {
      this.log?.warn?.("disk-protection.recovery-key-failed", { action: kind, reason: rootReason(error) || "none" });
      throw kind === "new" ? newKeyError(error) : diskProtectionError(error);
    }
    const key = vault.normalizeRecoveryKey(result?.recoveryKey);
    if (!key) throw kind === "new" ? newKeyError() : diskProtectionError({ type: "RecoveryKeyMissing" });
    this.log?.info?.("disk-protection.recovery-key", { action: kind });
    return { revealId: vault.deposit(key, { purpose: "machine", kind }), mustBeSaved: kind === "new" };
  }

  /** A person (never the Assistant or automation) with a fresh "disk.recovery-key" approval, spent
   * here on this one action (the next one asks again). */
  async requireHumanAdmin(id, context) {
    refuseAgentWithoutYes(id);
    if (actorFrom(context?.actor)) throw humanOnlyError(id);
    const elevation = await this.appServer.getService("OSElevationService");
    let armed = false;
    try {
      armed = await elevation.armOneTimeGrant(context?.elevationToken, { appId: SETTINGS_APP, scope: RECOVERY_KEY_SCOPE });
    } catch (error) {
      this.log?.warn?.("disk-protection.one-time-grant-failed", { errorClass: error?.name || "Error" });
      throw diskProtectionError(error);
    }
    if (!armed) {
      noteElevationNeed(SETTINGS_APP, [RECOVERY_KEY_SCOPE]); // for the Assistant, after the person's yes: their password comes next
      throw Object.assign(new Error("Administrator approval is needed for this computer's recovery key."), { code: "ELEVATION_REQUIRED" });
    }
  }

  async root(verb) {
    const root = await this.appServer.getService("Root1ClientService");
    return root.run([verb], { timeout: 120_000, domain: "Drive protection" });
  }
}
