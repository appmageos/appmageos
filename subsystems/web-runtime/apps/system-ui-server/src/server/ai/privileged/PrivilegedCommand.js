import { createHash } from "node:crypto";
import { namedOsCfg, osCfgCommand } from "../commands/cli/osCfgCommand.js";

// run_privileged: what the Assistant may ask to run as root. It
// runs as a job in the Assistant's own terminal (interactive, backgroundable, Ctrl-C).
//
// The enforcement point is Root1 (appmage_dbus_server/agent_commands.py): it re-validates
// the argv, applies these same hard exclusions and checks polkit. This mirror lets the
// tool loop refuse an excluded command before anyone is asked for a password, and
// tests/agent-privileged.test.js checks it against the Python list case by case.
//
// An argv (a JSON array of strings, never a shell string) or a whole bash script, pinned by
// its SHA-256: the person approving sees exactly what will run.

export const PRIVILEGED_LIMITS = Object.freeze({ maxArgs: 64, maxArgBytes: 4096, maxTimeoutSec: 6 * 3600, defaultTimeoutSec: 1800, maxScriptBytes: 32768 });
export const AGENT_PRIVILEGED_SCOPE = "agent.run-privileged";
export const AGENT_APP_ID = "org.appmage.Agent";

const REFUSED_PROGRAMS = new Set([
  "sh", "bash", "dash", "zsh", "fish", "ksh", "mksh", "csh", "tcsh", "busybox", "toybox",
  "su", "sudo", "doas", "pkexec", "run0", "runuser", "setpriv", "capsh",
  "env", "nohup", "setsid", "chroot", "nsenter", "unshare", "systemd-run", "machinectl",
  "script", "xargs", "nice", "ionice", "timeout", "stdbuf", "flock", "watch", "time",
  "bootctl", "kernel-install", "efibootmgr", "mkinitcpio", "dracut", "grub-install",
  "grub-mkconfig", "sbctl", "ukify", "systemd-sysext", "systemd-confext",
]);
const INLINE_CODE_FLAGS = {
  python: ["-c"], python3: ["-c"], perl: ["-e", "-E"], ruby: ["-e"],
  node: ["-e", "--eval", "-p", "--print"], bun: ["-e", "--eval", "-p", "--print"],
  lua: ["-e"], php: ["-r"],
};
const REFUSED_FRAGMENTS = [
  ["polkit", "polkit (the system's authorization service)"],
  ["/etc/sudoers", "sudoers"], ["sudoers.d", "sudoers"], ["/etc/pam.d", "PAM configuration"],
  ["appmage-dbus-server", "AppMage's privileged service"], ["appmage_dbus_server", "AppMage's privileged service"],
  ["org.appmage.root1", "AppMage's privileged service"], ["appmage-session-agent", "AppMage's session privilege agent"],
  ["appmage-pam-auth", "AppMage's password check"], ["dbus-1/system.d", "system bus policy"],
];
const REFUSED_PATH_PREFIXES = [
  ["/boot", "the boot partition"], ["/efi", "the boot partition"],
  ["/dev/sd", "a raw disk"], ["/dev/nvme", "a raw disk"], ["/dev/mmcblk", "a raw disk"], ["/dev/vd", "a raw disk"],
  ["/dev/hd", "a raw disk"], ["/dev/xvd", "a raw disk"], ["/dev/dm-", "a raw disk"], ["/dev/mapper/", "a raw disk"],
  ["/dev/disk/", "a raw disk"], ["/dev/loop", "a raw disk"], ["/dev/md", "a raw disk"],
  ["/dev/mem", "kernel memory"], ["/dev/kmem", "kernel memory"], ["/dev/port", "kernel memory"],
  ["/proc/sysrq-trigger", "the kernel's emergency controls"],
];

// Erasing a person's data is a person's own decision: a quick, clear answer here (same rule as
// agent_commands.py). The protection is Root1 recognising the job (appmage_dbus_server/agent_jobs.py).
const ERASE_FRAGMENTS = ["erase-kept", "removed-account-erase", "removedaccounterase", "lib/appmage/removed-accounts"];
// Flags in between (`user -- delete`) still run it.
const ACCOUNT_REMOVAL = /\buser(?:[\s'",]+-[^\s'",]*)*[\s'",]+delete\b|\bappmage-userctl\b|\busermanage\b/u;
// The system's own tools destroy the home with the account; ours set it aside.
const DESTROYS_HOME = /\bhomectl\b[^\n;|&]*\bremove\b|\buserdel\b[^\n;|&]*\s['"]?(?:-[a-z]*r|--remove\b)|\bdeluser\b[^\n;|&]*--remove/u;
export const ERASE_PERSON_ONLY = "Only a person can erase an account's data: in Settings, Users when deleting the account, or in Settings, Storage for data that was kept.";

/** Text as the shell reads it: joined lines, no quotes or backslashes. */
const shellWords = (text) => String(text ?? "").replace(/\\\n/gu, "").replace(/["'\\]/gu, "");

function erasesAccount(text) {
  const lowered = shellWords(text).toLowerCase();
  return ERASE_FRAGMENTS.some((part) => lowered.includes(part)) || DESTROYS_HOME.test(lowered) || (lowered.includes("erase") && ACCOUNT_REMOVAL.test(lowered));
}

// Removing an account inside a script or wrapper, or with the system's own tools, as far as the
// text shows it. Our own command run directly is recognised by osCfgCommand.
const REMOVES_ACCOUNT = /\buser(?:[\s'",]+-[^\s'",]*)*[\s'",]+delete\b|\bsystemrpc\.deleteuser\b|\busermanage\b[^\n;|&]*\bremove\b|\bappmage-userctl['"]?\s+['"]?remove\b|\bhomectl\b[^\n;|&]*\bremove\b|\b(?:userdel|deluser)\b/iu;

/** Whether this tool call removes a user account: the person is asked every time, whatever the rules. */
export function removesAccount(toolName, args = {}) {
  if (toolName === "os_rpc_call") return args?.method === "SystemRpc.deleteUser";
  if (toolName === "run_shell_command") return REMOVES_ACCOUNT.test(shellWords(args?.command));
  if (toolName !== "run_privileged") return false;
  if (args?.script) return REMOVES_ACCOUNT.test(shellWords(args.script));
  const argv = (Array.isArray(args?.argv) ? args.argv : []).map(String);
  if (namedOsCfg(argv[0]) && osCfgCommand(argv)?.path.join(" ") === "user delete") return true;
  return REMOVES_ACCOUNT.test(shellWords(argv.join(" ")));
}

const MAX_ROOT_TEXT = 600;
/** What a root call tells the person (its `reason`): what changes on the computer and whether it can be undone. */
export const rootText = (args) => String(args?.reason ?? "").replace(/\s+/gu, " ").trim();

/** Why a root call cannot go ahead as described, or null. The text is shown whole, so it has to be short. */
export function rootTextProblem(toolName, args) {
  if (toolName !== "run_privileged") return null;
  const text = rootText(args);
  const ask = "Say in `reason`, in plain words and in the person's language, what this changes on the computer and whether it can be undone. No commands or paths they would not know.";
  if (!text) return ask;
  return text.length > MAX_ROOT_TEXT ? `${ask} At most ${MAX_ROOT_TEXT} characters: if it does not fit, do less in one call.` : null;
}

/** Validates a run_privileged request; returns { argv, cwd, timeout } or { script, sha256, cwd,
 * timeout }, or throws. A script is bash text the user approves in full;
 * Root1 runs exactly that text, pinned by its SHA-256. */
export function normalizePrivilegedRequest({ argv, script, cwd = "/", timeoutSeconds = PRIVILEGED_LIMITS.defaultTimeoutSec } = {}) {
  if (script !== undefined && script !== null) {
    if (typeof script !== "string") throw new Error("script must be text.");
    if (argv !== undefined && argv !== null) throw new Error("Give either script or argv, not both (leave the other one out).");
    const text = normalizeScript(script);
    const { cwd: dir, timeout } = normalizePlace(cwd, timeoutSeconds);
    return { script: text, sha256: createHash("sha256").update(text, "utf8").digest("hex"), cwd: dir, timeout };
  }
  if (!Array.isArray(argv) || !argv.length || argv.length > PRIVILEGED_LIMITS.maxArgs) {
    throw new Error(`argv must be a list of 1-${PRIVILEGED_LIMITS.maxArgs} strings (the program, then each argument) -- not a shell command line.`);
  }
  const list = argv.map((a) => String(a));
  if (list.some((a) => !a || Buffer.byteLength(a) > PRIVILEGED_LIMITS.maxArgBytes || a.includes("\0"))) throw new Error("Each argv entry must be non-empty text of at most 4096 bytes.");
  const program = list[0];
  if (!/^[A-Za-z0-9._+\-/]+$/u.test(program) || (program.includes("/") && !program.startsWith("/")) || program.split("/").includes("..")) {
    throw new Error("argv[0] must be a program name (pacman) or an absolute path (/usr/bin/pacman).");
  }
  const { cwd: dir, timeout } = normalizePlace(cwd, timeoutSeconds);
  return { argv: list, cwd: dir, timeout };
}

/** What an approval of one root job names: the SHA-256 of the script, or of the exact argv
 * (agent_commands.py job_digest makes the same, and Root1 compares). */
export function rootJobDigest(args) {
  const { argv, sha256 } = normalizePrivilegedRequest(args);
  return sha256 || createHash("sha256").update(["argv", ...argv].join("\0"), "utf8").digest("hex");
}

function normalizePlace(cwd, timeoutSeconds) {
  const dir = String(cwd || "/");
  if (!dir.startsWith("/") || dir.split("/").includes("..") || /[\x00-\x1f\x7f]/u.test(dir) || dir.length > 1024) throw new Error("cwd must be an absolute path.");
  const timeout = Math.round(Number(timeoutSeconds) || PRIVILEGED_LIMITS.defaultTimeoutSec);
  if (timeout < 1 || timeout > PRIVILEGED_LIMITS.maxTimeoutSec) throw new Error(`timeoutSeconds must be 1-${PRIVILEGED_LIMITS.maxTimeoutSec}.`);
  return { cwd: dir, timeout };
}

/** Script text as Root1 will store it: LF line ends, one trailing newline, no NUL. */
export function normalizeScript(script) {
  const text = `${String(script).replace(/\r\n?/gu, "\n").replace(/\s+$/u, "")}\n`;
  if (!text.trim()) throw new Error("script is empty.");
  if (text.includes("\0")) throw new Error("script must not contain NUL bytes.");
  if (Buffer.byteLength(text) > PRIVILEGED_LIMITS.maxScriptBytes) throw new Error(`script must be at most ${PRIVILEGED_LIMITS.maxScriptBytes} bytes.`);
  return text;
}

// In a root script, these programs would escalate or hide work from the person approving it,
// or change the boot chain. Matched as whole words anywhere in the text (same list as Root1).
const SCRIPT_REFUSED_PROGRAMS = [
  "su", "sudo", "doas", "pkexec", "run0", "runuser", "setpriv", "capsh", "nsenter", "chroot", "machinectl",
  "systemd-run", "bootctl", "kernel-install", "efibootmgr", "mkinitcpio", "dracut", "grub-install",
  "grub-mkconfig", "sbctl", "ukify", "systemd-sysext", "systemd-confext",
];

/** The hard exclusion a root script hits ({ excluded, reason }); same rules as Root1.
 * Defence in depth against a misled agent, not a sandbox: the person reads and approves the
 * whole script with their password. */
export function checkPrivilegedScript(script) {
  const text = String(script || "");
  if (erasesAccount(text)) return { excluded: true, reason: ERASE_PERSON_ONLY };
  const lowered = text.toLowerCase();
  for (const [fragment, what] of REFUSED_FRAGMENTS) {
    if (lowered.includes(fragment)) return { excluded: true, reason: `scripts touching ${what} are never run for the Assistant` };
  }
  for (const program of SCRIPT_REFUSED_PROGRAMS) {
    const word = new RegExp(`(^|[\\s;&|(\`'"/])${program}($|[\\s;&|)\`'"])`, "mu");
    if (word.test(lowered)) return { excluded: true, reason: `${program} is never run in an Assistant root script` };
  }
  for (const token of lowered.split(/[\s;&|()<>`'"=]+/u)) {
    for (const [prefix, what] of REFUSED_PATH_PREFIXES) {
      const directory = prefix === "/boot" || prefix === "/efi";
      if (token === prefix || token.startsWith(directory ? `${prefix}/` : prefix)) {
        return { excluded: true, reason: `scripts naming ${what} (${token}) are never run for the Assistant; use the Disks app` };
      }
    }
  }
  return { excluded: false };
}

/** What a request is matched and remembered by: the argv line, or the whole script. */
export function privilegedText(args = {}) {
  if (args.script) {
    try { return normalizeScript(args.script).replace(/\n$/u, ""); } catch { return String(args.script); }
  }
  return privilegedLine(args.argv);
}

/** The hard exclusion this argv hits ({ excluded, reason }); same rules as Root1. */
export function checkPrivilegedArgv(argv) {
  const list = (Array.isArray(argv) ? argv : []).map((a) => String(a));
  if (!list.length) return { excluded: false };
  if (erasesAccount(list.join(" "))) return { excluded: true, reason: ERASE_PERSON_ONLY };
  const name = list[0].split("/").pop().toLowerCase();
  if (REFUSED_PROGRAMS.has(name)) return { excluded: true, reason: `${name} is never run for the Assistant: it would hide or change what runs as root` };
  const base = name.replace(/[0-9.]+$/u, "");
  const flags = INLINE_CODE_FLAGS[name] || INLINE_CODE_FLAGS[base];
  if (flags && list.slice(1).some((a) => flags.includes(a))) return { excluded: true, reason: `inline ${name} code is never run as root for the Assistant; save it as a script file first` };
  for (const arg of list) {
    const lowered = arg.toLowerCase();
    for (const [fragment, what] of REFUSED_FRAGMENTS) {
      if (lowered.includes(fragment)) return { excluded: true, reason: `commands touching ${what} are never run for the Assistant` };
    }
    for (const candidate of [lowered, ...lowered.split("=").slice(1)]) {
      for (const [prefix, what] of REFUSED_PATH_PREFIXES) {
        const directory = prefix === "/boot" || prefix === "/efi";
        if (candidate === prefix || candidate.startsWith(directory ? `${prefix}/` : prefix)) {
          return { excluded: true, reason: `commands naming ${what} (${arg}) are never run for the Assistant; use the Disks app` };
        }
      }
    }
  }
  return { excluded: false };
}

/** The argv as one line for rule matching and display: pacman -S 'two words'. */
export function privilegedLine(argv) {
  return (Array.isArray(argv) ? argv : []).map((a) => {
    const s = String(a);
    return /^[A-Za-z0-9._+\-/=:@,%]+$/u.test(s) ? s : `'${s.replace(/'/gu, "'\\''")}'`;
  }).join(" ");
}
