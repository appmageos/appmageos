// os-cfg's local administration groups: login policy, user accounts, subsystems, shell reloads and
// memory. Each command runs on this machine as its caller (most as root), not through the session,
// so every one is cli-only; os-cfg supplies the actions (CLI_ACTIONS in os-cfg.js). The Assistant
// reaches the same areas through the session where a person may let it: SubsystemRpc for
// subsystems, Settings for users and login.
import { defineCliGroup } from "./CliGroup.js";

const ROOT_LOGIN = "Root-only login policy; the Assistant never changes how this machine signs anyone in.";
const ROOT_USERS = "Root-only user administration, with the password on standard input; a person manages accounts in Settings, behind polkit.";
const ROOT_KEPT = "Asks Root1 directly as root, without a session; the Assistant reads the same list with DiskRpc.listKeptAccounts.";
const ROOT_ERASE = "Erasing a person's data for good is a person's own decision (Settings, Storage, behind polkit); the Assistant never does it.";
const ROOT_SUBSYSTEM = "Runs the root subsystem tool directly, without a session; the Assistant uses SubsystemRpc (list, setEnabled), which asks through polkit.";
const LOCAL_MEMORY = "Reads every process's /proc memory as the caller, in a terminal; a developer's diagnostic with no session RPC.";
const DEV_RELOAD = "A developer's reload of the shell's web surfaces; it would also reload the Assistant's own panel mid-turn.";

const cliOnly = (reason, spec) => ({ surface: "cli-only", reason, noJson: true, ...spec });

export const AUTOLOGIN_CLI = defineCliGroup({
  namespace: "autologin",
  description: "Manage system automatic login settings",
  commands: {
    status: cliOnly(ROOT_LOGIN, { description: "Show current autologin status", risk: "read" }),
    enable: cliOnly(ROOT_LOGIN, { description: "Enable automatic login for a specific user", risk: "local-write", args: ["username"] }),
    disable: cliOnly(ROOT_LOGIN, { description: "Disable automatic login", risk: "local-write" }),
  },
});

export const USER_CLI = defineCliGroup({
  namespace: "user",
  description: "Manage system user accounts (Requires sudo)",
  commands: {
    list: cliOnly(ROOT_USERS, { description: "List all regular system users", risk: "read" }),
    create: cliOnly(ROOT_USERS, { description: "Create a new system user account (its home folder shares the drive; on an encrypted computer it is encrypted with it).", risk: "local-write", args: ["username"],
      options: [{ flag: "--password-stdin", description: "Read the new password from standard input", required: true },
        { flag: "--admin", description: "Grant administrator (wheel group) privileges" }] }),
    delete: cliOnly(ROOT_USERS, { description: "Delete a system user account. Its files, Boxes and app data are kept, root only, unless --erase is given", risk: "destructive", args: ["username"],
      options: [{ flag: "--erase", description: "Also erase the person's files, Boxes and app data. This can't be undone" }] }),
    kept: cliOnly(ROOT_KEPT, { description: "List the data kept from deleted accounts: name, date, size and the id to erase it by", risk: "read", noJson: false }),
    "erase-kept": cliOnly(ROOT_ERASE, { description: "Erase the data kept from one deleted account (an id from `user kept`). This can't be undone", risk: "destructive", args: ["id"] }),
    privilege: cliOnly(ROOT_USERS, { description: "Update user administrator privileges", risk: "privileged", args: ["username"],
      options: [{ flag: "--admin", description: "Grant admin privileges" }, { flag: "--no-admin", description: "Revoke admin privileges" }] }),
    "migrate-to-homed": cliOnly(ROOT_USERS, { description: "Migrate a logged-out classic user to systemd-homed directory storage", risk: "local-write", args: ["username"],
      options: [{ flag: "--password-stdin", description: "Read the current password from standard input", required: true }] }),
  },
});

export const SUBSYSTEM_CLI = defineCliGroup({
  namespace: "subsystem",
  description: "Manage optional immutable OS subsystems",
  commands: {
    list: cliOnly(ROOT_SUBSYSTEM, { description: "List optional OS subsystems and their state", risk: "read", noJson: false }),
    status: cliOnly(ROOT_SUBSYSTEM, { description: "One subsystem's state", risk: "read", noJson: false, args: ["id"] }),
    enable: cliOnly(ROOT_SUBSYSTEM, { description: "enable an installed subsystem", risk: "local-write", noJson: false, args: ["id"] }),
    disable: cliOnly(ROOT_SUBSYSTEM, { description: "disable an installed subsystem", risk: "local-write", noJson: false, args: ["id"] }),
  },
});

export const RELOAD_CLI = defineCliGroup({
  namespace: "reload",
  description: "Reload a specific web shell target (desktop, login, lock, or all)",
  commands: {
    "": cliOnly(DEV_RELOAD, { description: "Reload a specific web shell target (desktop, login, lock, or all)", risk: "local-write", args: ["target"] }),
  },
});

export const MEM_CLI = defineCliGroup({
  namespace: "mem",
  description: "Inspect AppMageOS runtime memory usage (PSS-based, grouped by component)",
  commands: {
    snapshot: cliOnly(LOCAL_MEMORY, { description: "Print a one-shot memory breakdown of all AppMageOS components", risk: "read", noJson: false }),
    watch: cliOnly(LOCAL_MEMORY, { description: "Continuously refresh the memory breakdown (like htop, Ctrl+C to stop)", risk: "read",
      options: [{ flag: "--interval <ms>", description: "Refresh interval in milliseconds", default: "2000" }] }),
    diff: cliOnly(LOCAL_MEMORY, { description: "Compare current memory usage against a saved snapshot (from --json output)", risk: "read",
      args: [{ name: "baseline", path: "read" }] }),
  },
});
