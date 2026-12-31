import { BaseRpc, rpcMethod, z } from "@appmage/app-sdk/server";

// Installer step "What comes with you": take the files saved while trying and the portable
// settings into the new home (InstallerService.withCarry; the daemon checks both).
const carry = z.object({ files: z.boolean(), settings: z.boolean() }).strict().optional();
// "Choose partitions yourself": one choice per row of checkPartitionChoices; a row not named is kept.
const partitionChoices = z.record(z.string().regex(/^(p|free-)\d{1,20}$/u), z.enum(["keep", "use", "format-ext4", "format-exfat"]));

export default class InstallerRpc extends BaseRpc {
  static ownerApps = ["org.appmage.Installer"];
  constructor(req, appServer) {
    super(req, appServer);
    this.appId = "org.appmage.Installer";
  }

  @rpcMethod({ risk: "read", permission: "system-only", description: "Return installer availability and payload readiness.", schema: z.object({}).optional() })
  async getStatus() {
    return (await this.appServer.getService("InstallerService")).status();
  }

  @rpcMethod({ risk: "read", permission: "system-only", description: "The drives AppMageOS can be installed on. A drive with another system on it has alongside: { checking: true }: InstallerRpc.checkAlongside says whether AppMageOS can go next to that system now.", schema: z.object({}).optional() })
  async listDisks() {
    return (await this.appServer.getService("InstallerService")).listDisks();
  }

  @rpcMethod({ risk: "read", permission: "system-only", description: "Whether AppMageOS can be installed next to the other system on a drive now: refused is null or a code, reason the sentence that the Installer window shows. Only reads; up to two minutes on a slow drive.", schema: z.object({ stableId: z.string().min(1).max(256) }) })
  async checkAlongside({ stableId }) {
    return (await this.appServer.getService("InstallerService")).checkAlongside(stableId);
  }

  @rpcMethod({ permission: "system-only", risk: "read", description: "What the live session can take into the installed system: files saved while trying (folders, sizes, the limit and whether they fit), how many portable settings groups, the saved Wi-Fi network names (no passphrases), apps installed while trying (reinstall them from App Center), and how full the in-memory live home is.", schema: z.object({}).optional() })
  async getCarryOver() {
    return (await this.appServer.getService("InstallerService")).carryOverSummary();
  }

  // The Assistant may explain, open the installer, read disks and progress
  // and guide the person, but a plan carries the new account's password (never through the
  // Assistant) and executing one erases or writes a disk: both stay the person's own clicks.
  // So every create*Plan/execute*Plan method is agent: false.
  @rpcMethod({ permission: "system-only", agent: false, risk: "local-write", description: "Create a non-mutating erase-install plan.", schema: z.object({
    stableId: z.string().min(1),
    // password is required here even though the account itself isn't
    // created until firstboot provisioning runs against a fresh var
    // partition -- the daemon stores it alongside the plan up front
    // (CreateErasePlan's own validated_profile(..., require_password=True))
    // for exactly that later step. Regression: this schema never
    // declared it at all, so Zod silently stripped the field before the
    // handler ever saw it -- every erase-install plan failed with
    // "Enter a password." regardless of what the client sent, and no
    // client-side fix alone could have solved it.
    profile: z.object({
      fullName: z.string().min(1).max(100),
      username: z.string().regex(/^[a-z_][a-z0-9_-]{0,30}$/),
      computerName: z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/),
      language: z.string().min(1).max(40),
      keyboard: z.string().min(1).max(40),
      // The layout's XKB variant ("" for the layout's own); the daemon checks it like the layout.
      keyboardVariant: z.string().regex(/^[A-Za-z0-9_-]{0,40}$/u).optional(),
      timezone: z.string().min(1).max(100),
      // Regional formats: LC_TIME, LC_NUMERIC, LC_MONETARY, LC_MEASUREMENT, LC_PAPER.
      formats: z.string().regex(/^[a-z]{2,3}_[A-Z]{2}\.UTF-8$/u).optional(),
      password: z.string().min(10).max(1024),
      // "Encrypt this computer"; true asks for it (off by default since 2026-12-19). The daemon ignores
      // it without a working TPM2 (disk-encryption-and-home-storage.md §5.1).
      encrypt: z.boolean().optional(),
      // Carry the live session's AppMage Account sign-in into the installed system.
      keepSignedIn: z.boolean().optional(),
      // The plan this one replaces (its id only): the daemon keeps its recovery key for the same target
      // and user.
      previousPlan: z.string().max(64).optional(),
      carry
    })
  }) })
  async createErasePlan({ stableId, profile }) {
    return (await this.appServer.getService("InstallerService")).createErasePlan(stableId, profile);
  }

  @rpcMethod({ permission: "system-only", agent: false, description: "Create a non-destructive persistent USB plan.", schema: z.object({
    profile: z.object({
      fullName: z.string().min(1).max(100),
      username: z.string().regex(/^[a-z_][a-z0-9_-]{0,30}$/),
      computerName: z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/),
      language: z.string().min(1).max(40),
      keyboard: z.string().min(1).max(40),
      // The layout's XKB variant ("" for the layout's own); the daemon checks it like the layout.
      keyboardVariant: z.string().regex(/^[A-Za-z0-9_-]{0,40}$/u).optional(),
      timezone: z.string().min(1).max(100),
      // Regional formats: LC_TIME, LC_NUMERIC, LC_MONETARY, LC_MEASUREMENT, LC_PAPER.
      formats: z.string().regex(/^[a-z]{2,3}_[A-Z]{2}\.UTF-8$/u).optional(),
      password: z.string().min(10).max(1024),
      // "Keep me signed in" on every install path, the USB drive too.
      keepSignedIn: z.boolean().optional(),
      // The plan this one replaces (its id only): the daemon keeps its recovery key for the same target
      // and user.
      previousPlan: z.string().max(64).optional(),
    })
  }) })
  async createPortablePlan({ profile }) {
    return (await this.appServer.getService("InstallerService")).createPortablePlan(profile);
  }

  @rpcMethod({ permission: "system-only", agent: false, description: "Create a non-mutating coexist-install plan (new partitions inside an existing GPT, alongside another OS; optionally shrinking one existing partition first).", schema: z.object({
    stableId: z.string().min(1),
    strategy: z.object({
      useFreeSpaceBytes: z.number().int().positive(),
      shrink: z.object({
        partition: z.string().min(1),
        toBytes: z.number().int().positive()
      }).nullable()
    }),
    profile: z.object({
      fullName: z.string().min(1).max(100),
      username: z.string().regex(/^[a-z_][a-z0-9_-]{0,30}$/),
      computerName: z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/),
      language: z.string().min(1).max(40),
      keyboard: z.string().min(1).max(40),
      // The layout's XKB variant ("" for the layout's own); the daemon checks it like the layout.
      keyboardVariant: z.string().regex(/^[A-Za-z0-9_-]{0,40}$/u).optional(),
      timezone: z.string().min(1).max(100),
      // Regional formats: LC_TIME, LC_NUMERIC, LC_MONETARY, LC_MEASUREMENT, LC_PAPER.
      formats: z.string().regex(/^[a-z]{2,3}_[A-Z]{2}\.UTF-8$/u).optional(),
      password: z.string().min(10).max(1024),
      encrypt: z.boolean().optional(),
      keepSignedIn: z.boolean().optional(),
      // The plan this one replaces (its id only): the daemon keeps its recovery key for the same target
      // and user.
      previousPlan: z.string().max(64).optional(),
      // The person's tick that an encrypted system on the drive was shut down completely.
      otherSystemShutDown: z.boolean().optional(),
      // The person's tick that the hibernated system the firmware's note names is gone or not connected.
      hibernatedSystemGone: z.boolean().optional(),
      carry
    })
  }) })
  async createCoexistPlan({ stableId, strategy, profile }) {
    return (await this.appServer.getService("InstallerService")).createCoexistPlan(stableId, strategy, profile);
  }

  @rpcMethod({ permission: "system-only", risk: "read", description: "The partitions of a drive and what the person's choices (row id to keep, use, format-ext4 or format-exfat) would erase, keep and make, with what is missing. Writes nothing.", schema: z.object({
    stableId: z.string().min(1), choices: partitionChoices
  }) })
  async checkPartitionChoices({ stableId, choices }) {
    return (await this.appServer.getService("InstallerService")).checkPartitionChoices(stableId, choices);
  }

  // Not for agents: which partitions are erased is chosen and confirmed by the person in the installer.
  @rpcMethod({ permission: "system-only", agent: false, description: "Create a non-mutating plan to install into the partitions the person chose.", schema: z.object({
    stableId: z.string().min(1),
    choices: partitionChoices,
    profile: z.object({
      fullName: z.string().min(1).max(100),
      username: z.string().regex(/^[a-z_][a-z0-9_-]{0,30}$/),
      computerName: z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/),
      language: z.string().min(1).max(40),
      keyboard: z.string().min(1).max(40),
      // The layout's XKB variant ("" for the layout's own); the daemon checks it like the layout.
      keyboardVariant: z.string().regex(/^[A-Za-z0-9_-]{0,40}$/u).optional(),
      timezone: z.string().min(1).max(100),
      // Regional formats: LC_TIME, LC_NUMERIC, LC_MONETARY, LC_MEASUREMENT, LC_PAPER.
      formats: z.string().regex(/^[a-z]{2,3}_[A-Z]{2}\.UTF-8$/u).optional(),
      password: z.string().min(10).max(1024),
      encrypt: z.boolean().optional(),
      keepSignedIn: z.boolean().optional(),
      // The plan this one replaces (its id only): the daemon keeps its recovery key for the same target
      // and user.
      previousPlan: z.string().max(64).optional(),
      // The person's tick that an encrypted system on the drive was shut down completely.
      otherSystemShutDown: z.boolean().optional(),
      // The person's tick that the hibernated system the firmware's note names is gone or not connected.
      hibernatedSystemGone: z.boolean().optional(),
      carry
    })
  }) })
  async createManualPlan({ stableId, choices, profile }) {
    return (await this.appServer.getService("InstallerService")).createManualPlan(stableId, choices, profile);
  }

  @rpcMethod({ permission: "system-only", agent: false, description: "Create a plan to overwrite an AppMageOS install this same installer already put on this disk. mode='reset' also wipes the existing var partition (all its data); mode='retain' reuses it untouched.", schema: z.object({
    stableId: z.string().min(1),
    mode: z.enum(["reset", "retain"]),
    profile: z.object({
      fullName: z.string().min(1).max(100),
      username: z.string().regex(/^[a-z_][a-z0-9_-]{0,30}$/),
      computerName: z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/),
      language: z.string().min(1).max(40),
      keyboard: z.string().min(1).max(40),
      // The layout's XKB variant ("" for the layout's own); the daemon checks it like the layout.
      keyboardVariant: z.string().regex(/^[A-Za-z0-9_-]{0,40}$/u).optional(),
      timezone: z.string().min(1).max(100),
      // Regional formats: LC_TIME, LC_NUMERIC, LC_MONETARY, LC_MEASUREMENT, LC_PAPER.
      formats: z.string().regex(/^[a-z]{2,3}_[A-Z]{2}\.UTF-8$/u).optional(),
      // Keeping data may only verify an existing partly set-up account's password; the daemon
      // applies the 10-character minimum when it creates a new account.
      password: z.string().min(1).max(1024).optional(),
      // Design question Q4: keeping the files of an encrypted drive asks for this computer's
      // recovery key alone, instead of the account password. On stdin with the profile, never argv.
      recoveryKey: z.string().min(1).max(200).optional(),
      encrypt: z.boolean().optional(),
      keepSignedIn: z.boolean().optional(),
      // The plan this one replaces (its id only): the daemon keeps its recovery key for the same target
      // and user.
      previousPlan: z.string().max(64).optional(),
      // The person's tick that the hibernated system the firmware's note names is gone or not connected.
      hibernatedSystemGone: z.boolean().optional(),
      carry
    }).refine(profile => Boolean(profile.password || profile.recoveryKey), { message: "Enter the password, or the recovery key of an encrypted drive.", path: ["password"] })
  }) })
  async createReinstallPlan({ stableId, mode, profile }) {
    return (await this.appServer.getService("InstallerService")).createReinstallPlan(stableId, mode, profile);
  }

  // The recovery key saved to a USB drive. The person's own choice on the key screen
  // (agent: false); the key stays in the installer daemon, only the drive and the file's
  // translated lines are passed.
  @rpcMethod({ permission: "system-only", agent: false, risk: "read", description: "List the USB drives an installation plan's recovery key can be saved to (never the USB stick AppMageOS runs from or the drive being installed).", schema: z.object({ planId: z.string().uuid() }) })
  async listRecoveryKeyDrives({ planId }) {
    return (await this.appServer.getService("InstallerService")).listRecoveryKeyDrives(planId);
  }

  @rpcMethod({ permission: "system-only", agent: false, risk: "local-write", description: "Save an installation plan's recovery key as a new text file on a listed USB drive, check it by reading it back, and say which drive and file it went to.", schema: z.object({
    planId: z.string().uuid(),
    device: z.string().regex(/^\/dev\/[A-Za-z0-9._\/-]{1,64}$/),
    lines: z.object({ before: z.array(z.string().max(300)).max(24), after: z.array(z.string().max(300)).max(24) }).strict()
  }) })
  async saveRecoveryKey({ planId, device, lines }) {
    return (await this.appServer.getService("InstallerService")).saveRecoveryKey(planId, device, lines);
  }

  @rpcMethod({ permission: "system-only", agent: false, risk: "destructive", description: "Execute a portable-media plan from the live installer (writes the target disk).", schema: z.object({ planId: z.string().uuid() }) })
  async executePortablePlan({ planId }) {
    const installer = await this.appServer.getService("InstallerService");
    const status = await installer.status();
    if ((status.mode !== "live" && status.mode !== "development") || !status.portableSetupAvailable) {
      throw Object.assign(new Error("Portable setup is unavailable on this boot medium."), { code: "PORTABLE_UNAVAILABLE" });
    }
    return installer.executePlan(planId);
  }

  @rpcMethod({ permission: "system-only", agent: false, risk: "destructive", description: "Execute a previously generated installation plan (writes the target disk).", schema: z.object({ planId: z.string().uuid() }) })
  async executePlan({ planId }, context) {
    // No app-level admin-password elevation, on any mode: the account
    // running the installer -- live "appmage" (no password) or a
    // development test account -- must be able to complete a real
    // install entirely on its own, exactly like every other OS
    // installer's live/setup session runs with implicit privilege and
    // never prompts for a password. Real authorization for destructive
    // disk operations happens at the D-Bus/PolicyKit layer inside
    // appmage-installerd.py itself (self.authorize(sender) against
    // org.appmage.installer.execute -- see
    // 49-appmage-live-installer.rules, unscoped by account since the
    // service is already unreachable once the system is installed),
    // exactly mirroring how executePortablePlan above already works.
    return (await this.appServer.getService("InstallerService")).executePlan(planId);
  }

  @rpcMethod({ permission: "system-only", agent: false, risk: "local-write", description: "The installer window was closed. While an installation runs, show a notification that it goes on in the background; otherwise nothing.", schema: z.object({}).optional() })
  async windowClosed() {
    return (await this.appServer.getService("InstallerService")).windowClosed();
  }

  @rpcMethod({ risk: "read", permission: "system-only", description: "Poll the progress of a currently-executing installation plan.", schema: z.object({}).optional() })
  async getExecutionProgress() {
    return (await this.appServer.getService("InstallerService")).getExecutionProgress();
  }
}
