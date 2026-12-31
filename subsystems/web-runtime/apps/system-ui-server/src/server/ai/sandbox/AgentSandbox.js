// AgentSandbox -- confines the Assistant's shell (design §14 and §16-17).
//
// Each terminal session the agent uses runs inside:
//   systemd-run --user           a transient service of the user's own manager: memory/task/CPU/
//                                runtime limits; stopping the unit kills the tree. A service, not
//                                a scope: the session server's own hardening (ProtectKernelLogs
//                                over-mounts /proc) makes the kernel refuse a fresh /proc in a
//                                user namespace started from it; the user manager has none.
//     bwrap                      user + pid + ipc + uts + cgroup + net namespaces, no capabilities,
//                                no_new_privs, nested user namespaces disabled, a constructed
//                                filesystem (below), a scrubbed environment
//       setpriv                  Landlock (writes only in the writable roots) + a seccomp deny list
//         bash                   the session the agent and the person both see
//
// The filesystem: /usr, /etc and /opt read-only; fresh /proc, a minimal /dev, private /tmp and
// /run; the home read-only; the thread's workspace and the profile's fileWrite-allow folders
// read-write (each glob reduced to its fixed directory prefix -- the mount is the outer limit,
// the glob stays the precise one for the file tools); rc files and git hooks/config inside a
// writable root stay read-only; the always-hidden set masked (credentials, browser profiles,
// the agent's own state). /var, the session's RPC sockets, the session bus and the system bus
// are never mounted.
//
// Network: its own namespace. "none" leaves only loopback; "allowlist" and "all" go through
// AgentNetworkProxy on a unix socket bound into the sandbox. os-cfg inside is a shim that
// asks AgentOsCfgBroker, which applies the conversation's permissions.
//
// It fails closed: if bwrap or the user scope cannot start, run_shell_command reports that and
// runs nothing. A profile change gives the thread new sessions; a sandbox is never widened in
// place.
import { lstat, realpath, mkdir, writeFile, readFile, rm, readlink, access, chmod, readdir } from "node:fs/promises";
import { constants } from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { BaseClass, childEnvironment } from "../../../../../user-session-server/src/runtime-kit/index.js";
import { expandHome, globRegExp } from "../permissions/PermissionProfiles.js";
import { ALWAYS_HIDDEN, INSTRUCTION_FILES, hiddenPlaces } from "../permissions/ProtectedPlaces.js";
import { buildSeccompFilter } from "./seccomp.js";
import { AgentNetworkProxy } from "./AgentNetworkProxy.js";
import { AgentOsCfgBroker } from "./AgentOsCfgBroker.js";

const execFileAsync = promisify(execFile);
const HERE = path.dirname(fileURLToPath(import.meta.url));
export const INSIDE_DIR = "/run/appmage-agent";
const PROXY_HTTP_PORT = 3128;
const PROXY_SOCKS_PORT = 1080;

/** Masked in every sandbox, whatever the profile says (relative to the home folder). */
export { ALWAYS_HIDDEN };

/** Stay read-only even inside a writable root: what runs later, outside the sandbox. */
export const PROTECTED_IN_HOME = INSTRUCTION_FILES;

/** Writable/readable roots outside the home folder are limited to these trees. */
export const OUTSIDE_HOME_ROOTS = Object.freeze(["/mnt", "/media", "/srv", "/run/media"]);

export const SCOPE_LIMITS = Object.freeze({ MemoryMax: "60%", TasksMax: "2048", CPUWeight: "40", IOWeight: "40", RuntimeMaxSec: "86400" });

const LANDLOCK_READ = "read-file,read-dir,execute";
const LANDLOCK_WRITE = "read-file,read-dir,execute,write-file,remove-dir,remove-file,make-dir,make-reg,make-sock,make-fifo,make-sym";

export function within(candidate, root) {
  const r = root.endsWith("/") && root !== "/" ? root.slice(0, -1) : root;
  return candidate === r || candidate.startsWith(r === "/" ? "/" : `${r}/`);
}

/** The fixed directory prefix of a path glob: "~/Projects/**\/*.md" -> "/home/u/Projects". */
export function fixedPrefix(pattern, homeDir) {
  const expanded = expandHome(String(pattern || ""), homeDir);
  if (!expanded.startsWith("/")) return null;
  const fixed = [];
  for (const part of expanded.split("/")) {
    if (/[*?[{]/u.test(part)) break;
    fixed.push(part);
  }
  return path.normalize(fixed.join("/") || "/");
}

export function shellQuote(value) {
  return `'${String(value).replace(/'/gu, "'\\''")}'`;
}

/** Git repositories in a writable root, a few levels down (bounded): their hooks and config
 * run later outside the sandbox, so they stay read-only. */
async function gitDirsUnder(root, { depth = 3, limit = 2000 } = {}) {
  const found = [];
  let visited = 0;
  const walk = async (dir, level) => {
    if (visited++ > limit) return;
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (entry.name === ".git") { found.push(path.join(dir, ".git")); continue; }
      if (level >= depth || entry.name === "node_modules" || entry.name === "target" || entry.name.startsWith(".")) continue;
      await walk(path.join(dir, entry.name), level + 1);
    }
  };
  await walk(root, 0);
  return found;
}

/** Paths the profile's fileRead deny/ask rules cover, as hidden entries. An exact path is
 * masked itself; a glob in the last segment masks the matching entries of its folder; a deeper
 * glob ("~/x/**") masks the folder. The home folder itself is never masked. */
export async function readRuleMasks(profile, homeDir) {
  const masks = [];
  for (const rule of profile?.rules || []) {
    if (rule.kind !== "fileRead" || (rule.action !== "deny" && rule.action !== "ask") || rule.scope === "unsandboxed") continue;
    const expanded = expandHome(String(rule.pattern || ""), homeDir);
    if (!expanded.startsWith("/")) continue;
    const prefix = fixedPrefix(rule.pattern, homeDir);
    if (!prefix || prefix === "/" || prefix === path.normalize(homeDir)) continue;
    const add = async (p) => {
      const info = await lstat(p).catch(() => null);
      if (info && !info.isSymbolicLink()) masks.push({ path: p, dir: info.isDirectory() });
    };
    if (prefix === path.normalize(expanded)) { await add(prefix); continue; }
    const rest = path.relative(prefix, expanded);
    if (!rest.includes("/") && !rest.includes("**")) {
      const re = globRegExp(rest);
      for (const name of await readdir(prefix).catch(() => [])) if (re.test(name)) await add(path.join(prefix, name));
    } else {
      await add(prefix);
    }
  }
  return masks;
}

async function exists(p) {
  return Boolean(await lstat(p).catch(() => null));
}

/**
 * Turns a profile into what one sandbox mounts. Pure apart from reading the filesystem
 * (and creating the workspace folder).
 */
export async function buildSandboxPlan({ profile, homeDir, workspace, readRoots = [], grants = {}, dataRoots = [] }) {
  const notes = [];
  const hidden = [];
  for (const p of hiddenPlaces(homeDir)) {
    if (!within(p, homeDir) || hidden.some((h) => h.dir && within(p, h.path))) continue; // never mounted, or masked with its folder
    const info = await lstat(p).catch(() => null);
    if (!info) continue;
    let target = p;
    if (info.isSymbolicLink()) {
      // A link that leaves the home points at something the sandbox never mounts.
      target = await realpath(p).catch(() => null);
      if (!target || !within(target, homeDir)) continue;
    }
    const real = await lstat(target).catch(() => null);
    if (real) hidden.push({ path: target, dir: real.isDirectory() });
  }
  // Design §20.2: the profile's fileRead deny and ask rules are masked too (an
  // ask is answered by a narrow escalation, request_sandbox_access).
  for (const masked of await readRuleMasks(profile, homeDir)) {
    if (!hidden.some((h) => within(masked.path, h.path))) hidden.push(masked);
  }
  const isHidden = (p) => hidden.some((h) => within(p, h.path));

  const lifted = [];
  for (const rule of profile?.rules || []) {
    if ((rule.kind !== "fileRead" && rule.kind !== "fileWrite") || rule.action !== "allow" || rule.scope !== "unsandboxed") continue;
    const exact = expandHome(rule.pattern, homeDir);
    if (/[*?[{]/u.test(exact)) { notes.push(`Unsandboxed rule ${rule.pattern}: only an exact path can be lifted out of the hidden set.`); continue; }
    if (isHidden(exact) && await exists(exact)) lifted.push({ path: exact, writable: rule.kind === "fileWrite" });
  }
  // A read the user granted in this conversation (request_sandbox_access kind "read").
  for (const p of grants.lift || []) {
    const exact = expandHome(String(p), homeDir);
    if (isHidden(exact) && await exists(exact) && !lifted.some((l) => l.path === exact)) lifted.push({ path: exact, writable: false });
  }

  const writable = new Set();
  const readable = new Set();
  const addRoot = async (set, candidate, why) => {
    if (!candidate) return;
    const real = await realpath(candidate).catch(() => null);
    if (!real) { notes.push(`${why}: ${candidate} does not exist.`); return; }
    // A link is followed, and both the link and its target must be acceptable.
    if (isHidden(candidate) || isHidden(real)) { notes.push(`${why}: ${candidate} is in the always-hidden set.`); return; }
    if (!within(real, homeDir) && !OUTSIDE_HOME_ROOTS.some((root) => within(real, root) && real !== root)) {
      notes.push(`${why}: ${candidate} is outside the places a sandbox may mount.`);
      return;
    }
    set.add(real);
  };
  await mkdir(workspace, { recursive: true });
  const realWorkspace = await realpath(workspace);
  await addRoot(writable, realWorkspace, "Workspace");
  for (const rule of profile?.rules || []) {
    if (rule.action !== "allow") continue;
    if (rule.kind === "fileWrite") await addRoot(writable, fixedPrefix(rule.pattern, homeDir), `Rule ${rule.pattern}`);
    else if (rule.kind === "fileRead") {
      const prefix = fixedPrefix(rule.pattern, homeDir);
      if (prefix && !within(prefix, homeDir)) await addRoot(readable, prefix, `Rule ${rule.pattern}`);
    }
  }
  // The person's own data folders the server names (their projects), never a path from the
  // model: writable like the workspace, though outside the home on this OS.
  for (const root of dataRoots) {
    await mkdir(root, { recursive: true }).catch(() => {});
    const real = await realpath(root).catch(() => null);
    if (real && !isHidden(real)) writable.add(real);
  }
  for (const root of readRoots) if (!within(root, homeDir) && !dataRoots.some((d) => within(root, d))) await addRoot(readable, root, "Granted folder");
  for (const root of grants.writable || []) await addRoot(writable, expandHome(String(root), homeDir), "Granted for this conversation");
  const writableRoots = [...writable].filter((w) => ![...writable].some((other) => other !== w && within(w, other))).sort();
  const readableRoots = [...readable].filter((r) => !writableRoots.some((w) => within(r, w))).sort();

  const protectedPaths = [];
  for (const w of writableRoots) {
    for (const rel of PROTECTED_IN_HOME) {
      const p = path.join(homeDir, rel);
      if (within(p, w) && !isHidden(p) && await exists(p)) protectedPaths.push(p);
    }
    for (const gitDir of await gitDirsUnder(w)) {
      for (const name of ["hooks", "config"]) {
        const p = path.join(gitDir, name);
        if (await exists(p)) protectedPaths.push(p);
      }
    }
  }

  const network = profile?.sandbox?.network || "allowlist";
  const hosts = [...new Set([...(profile?.sandbox?.hosts || []), ...(grants.hosts || [])])];
  const plan = { homeDir, workspace: realWorkspace, writable: writableRoots, readable: readableRoots, hidden, lifted, protectedPaths, network, hosts };
  plan.key = crypto.createHash("sha256").update(JSON.stringify(plan)).digest("hex").slice(0, 16);
  plan.notes = notes;
  return plan;
}

/** `git` inside: status, diff, log and show are free reads, so they start none of the helper programs a
 * repository's settings may name (file monitor, external diff, text conversion). Everything else is plain git. */
export const gitReadsOnly = (git = "/usr/bin/git") => `#!/bin/sh
case "$1" in
  status) exec ${git} -c core.fsmonitor=false "$@" ;;
  diff|log|show) sub=$1; shift; exec ${git} -c core.fsmonitor=false "$sub" --no-ext-diff --no-textconv "$@" ;;
esac
exec ${git} "$@"
`;

/** The environment inside: nothing from the session server leaks in (tokens, bus addresses). */
export function sandboxEnvironment(plan, { user, lang = process.env.LANG, path: hostPath = process.env.PATH } = {}) {
  const pathEntries = [`${INSIDE_DIR}/bin`, ...String(hostPath || "").split(":").filter((p) => p && (within(p, "/usr") || within(p, "/opt") || within(p, plan.homeDir))), "/usr/local/bin", "/usr/bin"];
  const env = {
    HOME: plan.homeDir, USER: user, LOGNAME: user, SHELL: "/bin/bash",
    PATH: [...new Set(pathEntries)].join(":"),
    TERM: "xterm-256color", COLORTERM: "truecolor", LANG: lang || "C.UTF-8",
    TMPDIR: "/tmp", HISTFILE: "/tmp/.bash_history", INPUTRC: "/dev/null", APPMAGE_AGENT_SANDBOX: "1",
  };
  if (plan.network !== "none") {
    const http = `http://127.0.0.1:${PROXY_HTTP_PORT}`;
    Object.assign(env, {
      HTTP_PROXY: http, HTTPS_PROXY: http, http_proxy: http, https_proxy: http,
      ALL_PROXY: `socks5h://127.0.0.1:${PROXY_SOCKS_PORT}`, all_proxy: `socks5h://127.0.0.1:${PROXY_SOCKS_PORT}`,
      NO_PROXY: "localhost,127.0.0.1,::1", no_proxy: "localhost,127.0.0.1,::1",
    });
  }
  return env;
}

/** bwrap's arguments for a plan. `topLevel` describes /bin, /sbin, /lib, /lib64, /lib32. */
/** /etc/passwd and /etc/group for inside: the host's, plus the user when they are not in
 * them (a systemd-homed user is looked up through /run/systemd/userdb, which is not inside),
 * so the shell and tools know the user's name instead of "I have no name!". */
export function identityFiles({ passwd = "", group = "", user, uid, gid, homeDir }) {
  const has = (text, id) => String(text).split("\n").some((line) => line.split(":")[2] === String(id));
  const withLine = (text, line) => `${String(text).replace(/\n*$/u, "")}${text ? "\n" : ""}${line}\n`;
  return {
    passwd: has(passwd, uid) ? String(passwd) : withLine(passwd, `${user}:x:${uid}:${gid}:${user}:${homeDir}:/bin/bash`),
    group: has(group, gid) ? String(group) : withLine(group, `${user}:x:${gid}:`),
  };
}

export function bwrapArgs(plan, { hostDir, env, topLevel = [], disableUserns = true, osCfgPaths = ["/usr/bin/os-cfg"], helperRoots = [], identity = false }) {
  const args = ["--unshare-user", ...(disableUserns ? ["--disable-userns"] : []), "--unshare-pid", "--unshare-ipc", "--unshare-uts", "--unshare-cgroup-try", "--unshare-net", "--die-with-parent", "--hostname", "assistant-sandbox"];
  args.push("--ro-bind", "/usr", "/usr");
  for (const entry of topLevel) {
    if (entry.link) args.push("--symlink", entry.link, entry.path);
    else args.push("--ro-bind", entry.path, entry.path);
  }
  args.push("--ro-bind", "/etc", "/etc", "--ro-bind-try", "/opt", "/opt", "--proc", "/proc", "--dev", "/dev",
    "--tmpfs", "/tmp", "--dir", "/var", "--tmpfs", "/var/tmp", "--tmpfs", "/run");
  if (identity) args.push("--ro-bind", path.join(hostDir, "passwd"), "/etc/passwd", "--ro-bind", path.join(hostDir, "group"), "/etc/group");
  args.push("--ro-bind", plan.homeDir, plan.homeDir);
  for (const r of plan.readable) args.push("--ro-bind", r, r);
  // The sandbox's own helpers (bun, the bridge and os-cfg shim) when they live outside /usr.
  for (const r of helperRoots) args.push("--ro-bind", r, r);
  for (const w of plan.writable) args.push("--bind", w, w);
  for (const p of plan.protectedPaths) args.push("--ro-bind", p, p);
  for (const h of plan.hidden) {
    if (h.dir) args.push("--tmpfs", h.path);
    else args.push("--ro-bind", "/dev/null", h.path);
  }
  for (const l of plan.lifted) args.push(l.writable ? "--bind" : "--ro-bind", l.path, l.path);
  args.push("--ro-bind", hostDir, INSIDE_DIR);
  // Every os-cfg the sandbox could find is the shim (the broker runs the real one outside).
  for (const target of osCfgPaths) args.push("--ro-bind", path.join(hostDir, "bin", "os-cfg"), target);
  args.push("--chdir", plan.workspace, "--clearenv");
  for (const [key, value] of Object.entries(env)) args.push("--setenv", key, String(value));
  args.push("--cap-drop", "ALL", "--", "/bin/sh", `${INSIDE_DIR}/start.sh`);
  return args;
}

/** The script that runs first inside: the proxy bridge, then Landlock + seccomp, then bash. */
export function startScript(plan, { landlock, seccomp, bunPath, bridgePath }) {
  const lines = ["#!/bin/sh", "# Generated by AgentSandbox."];
  if (plan.network !== "none") {
    const sock = `${INSIDE_DIR}/proxy.sock`;
    // The bridge must be listening before the first command, or that command finds no proxy.
    lines.push("if command -v socat >/dev/null 2>&1; then",
      `  socat TCP-LISTEN:${PROXY_HTTP_PORT},bind=127.0.0.1,fork,reuseaddr UNIX-CONNECT:${sock} &`,
      `  socat TCP-LISTEN:${PROXY_SOCKS_PORT},bind=127.0.0.1,fork,reuseaddr UNIX-CONNECT:${sock} &`,
      "  i=0; until socat -u OPEN:/dev/null TCP:127.0.0.1:" + PROXY_HTTP_PORT + " 2>/dev/null || [ $i -ge 60 ]; do sleep 0.05; i=$((i+1)); done",
      "else",
      `  ${shellQuote(bunPath)} ${shellQuote(bridgePath)} ${sock} ${PROXY_HTTP_PORT} ${PROXY_SOCKS_PORT} &`,
      "  i=0; until [ -e /tmp/.appmage-proxy-ready ] || [ $i -ge 60 ]; do sleep 0.05; i=$((i+1)); done",
      "fi");
  }
  const setpriv = [];
  if (landlock) {
    setpriv.push("--landlock-access", "fs", "--landlock-rule", `path-beneath:${LANDLOCK_READ}:/`);
    for (const dir of ["/tmp", "/var/tmp", "/dev", ...plan.writable, ...plan.lifted.filter((l) => l.writable).map((l) => l.path)]) {
      setpriv.push("--landlock-rule", `path-beneath:${LANDLOCK_WRITE}:${dir}`);
    }
  }
  if (seccomp) setpriv.push("--seccomp-filter", `${INSIDE_DIR}/seccomp.bpf`);
  lines.push(setpriv.length ? `exec setpriv ${setpriv.map(shellQuote).join(" ")} -- /bin/bash` : "exec /bin/bash");
  return `${lines.join("\n")}\n`;
}

export class AgentSandbox extends BaseClass {
  /**
   * @param {{ runtimeDir?: string, uid?: number, user?: string, bunPath?: string,
   *           systemdRun?: string, bwrap?: string, setpriv?: string, systemctl?: string,
   *           useScope?: boolean, arch?: string }} [options]
   */
  constructor(options = {}, appServer = null) {
    super(appServer);
    this.arch = options.arch || process.arch;
    this.uid = options.uid ?? process.getuid?.() ?? 1000;
    this.user = options.user || os.userInfo().username;
    this.runtimeDir = options.runtimeDir || path.join(process.env.XDG_RUNTIME_DIR || `/run/user/${this.uid}`, "appmage", "agent-sandbox");
    this.bunPath = options.bunPath || (/bun/u.test(path.basename(process.execPath)) ? process.execPath : "/usr/bin/bun");
    this.systemdRun = options.systemdRun || "/usr/bin/systemd-run";
    this.systemctl = options.systemctl || "/usr/bin/systemctl";
    this.bwrap = options.bwrap || "/usr/bin/bwrap";
    this.setpriv = options.setpriv || "/usr/bin/setpriv";
    this.useScope = options.useScope !== false;
    this.instances = new Map(); // id -> { unit, dir, broker, proxy }
    this._caps = null;
  }

  _scopeEnv() {
    const runtime = process.env.XDG_RUNTIME_DIR || `/run/user/${this.uid}`;
    return childEnvironment({ XDG_RUNTIME_DIR: runtime, DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS || `unix:path=${runtime}/bus` });
  }

  async _topLevel() {
    const out = [];
    for (const p of ["/bin", "/sbin", "/lib", "/lib64", "/lib32"]) {
      const info = await lstat(p).catch(() => null);
      if (!info) continue;
      if (info.isSymbolicLink()) out.push({ path: p, link: await readlink(p) });
      else if (info.isDirectory()) out.push({ path: p });
    }
    return out;
  }

  /** The os-cfg executables on PATH (the dev image has one in /usr/local/bin). */
  async _osCfgPaths() {
    const found = [];
    for (const dir of [...String(process.env.PATH || "").split(":"), "/usr/local/bin", "/usr/bin"]) {
      if (!dir.startsWith("/") || within(dir, this.runtimeDir)) continue;
      const candidate = path.join(dir, "os-cfg");
      if (await access(candidate, constants.X_OK).then(() => true, () => false)) found.push(candidate);
    }
    return [...new Set(found)];
  }

  async _helperRoots(plan) {
    const roots = [];
    for (const candidate of [path.dirname(await realpath(this.bunPath).catch(() => this.bunPath)), HERE]) {
      if (within(candidate, "/usr") || within(candidate, "/opt") || within(candidate, plan.homeDir)) continue;
      if (plan.hidden.some((h) => within(candidate, h.path))) continue;
      roots.push(candidate);
    }
    return [...new Set(roots)];
  }

  /** `io`: "pty" for a terminal session (systemd-run relays its own pty), "pipe" otherwise. */
  _wrap(argv, unit = null, io = "pipe") {
    if (!this.useScope) return argv;
    return [this.systemdRun, "--user", "--quiet", "--collect", ...(io === "pty" ? ["--pty"] : ["--pipe", "--wait"]), ...(unit ? [`--unit=${unit}`] : []),
      ...Object.entries(SCOPE_LIMITS).map(([k, v]) => `--property=${k}=${v}`), "--", ...argv];
  }

  /** What this machine can do; cached. `ok:false` means every shell command is refused. */
  async capabilities() {
    if (this._caps) return this._caps;
    const caps = { ok: false, scope: this.useScope, landlock: false, seccomp: false, disableUserns: false, error: null };
    const run = async (argv) => execFileAsync(argv[0], argv.slice(1), { timeout: 15000, env: this._scopeEnv() });
    try {
      const filter = buildSeccompFilter(this.arch); // throws where no filter exists: then nothing runs
      await access(this.bwrap, constants.X_OK);
      const help = (await run([this.bwrap, "--help"]).catch((e) => ({ stdout: e.stdout || "" }))).stdout;
      caps.disableUserns = /--disable-userns/u.test(help);
      const topLevel = await this._topLevel();
      const base = ["--unshare-user", ...(caps.disableUserns ? ["--disable-userns"] : []), "--unshare-pid", "--unshare-net", "--die-with-parent", "--ro-bind", "/usr", "/usr",
        ...topLevel.flatMap((e) => (e.link ? ["--symlink", e.link, e.path] : ["--ro-bind", e.path, e.path])), "--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp"];
      await run(this._wrap([this.bwrap, ...base, "--", "/usr/bin/true"]));
      caps.ok = true;
      const setprivHelp = await run([this.setpriv, "--help"]).then((r) => r.stdout).catch(() => "");
      if (/--landlock-access/u.test(setprivHelp)) {
        caps.landlock = await run(this._wrap([this.bwrap, ...base, "--", this.setpriv, "--landlock-access", "fs", "--landlock-rule", `path-beneath:${LANDLOCK_READ}:/`, "--", "/usr/bin/true"])).then(() => true, () => false);
      }
      if (/--seccomp-filter/u.test(setprivHelp)) {
        const probeDir = path.join(this.runtimeDir, `probe-${process.pid}`);
        await mkdir(probeDir, { recursive: true, mode: 0o700 });
        await writeFile(path.join(probeDir, "seccomp.bpf"), filter);
        caps.seccomp = await run(this._wrap([this.bwrap, ...base, "--ro-bind", probeDir, INSIDE_DIR, "--", this.setpriv, "--seccomp-filter", `${INSIDE_DIR}/seccomp.bpf`, "--", "/usr/bin/true"])).then(() => true, () => false);
        await rm(probeDir, { recursive: true, force: true });
      }
    } catch (error) {
      caps.error = String(error.stderr || error.message || error).trim().split("\n").slice(-2).join(" ");
    }
    this.log.info("Agent sandbox capabilities", caps);
    this._caps = caps;
    return caps;
  }

  /**
   * Prepares one sandbox for one terminal session. Returns the launcher to run as the
   * session's shell; throws (code SANDBOX_UNAVAILABLE) when the sandbox cannot be built.
   * @param {{ threadId: string, plan: object, authorizeOsCfg: (argv: string[]) => Promise<{ok:boolean, reason?:string}> }} input
   */
  async prepare({ threadId, plan, authorizeOsCfg }) {
    const caps = await this.capabilities();
    if (!caps.ok) {
      throw Object.assign(new Error(`The Assistant's sandbox cannot start on this machine (${caps.error || "bwrap or the user scope is unavailable"}), so no command runs outside it.`), { code: "SANDBOX_UNAVAILABLE" });
    }
    const id = crypto.randomBytes(6).toString("hex");
    const unit = `appmage-agent-${id}`;
    const dir = path.join(this.runtimeDir, id);
    await mkdir(path.join(dir, "bin"), { recursive: true, mode: 0o700 });
    await chmod(dir, 0o700);
    const instance = { id, unit, dir, threadId, planKey: plan.key, broker: null, proxy: null };
    this.instances.set(id, instance);
    try {
      await writeFile(path.join(dir, "seccomp.bpf"), buildSeccompFilter(this.arch));
      const shim = `#!/bin/sh\nexec ${shellQuote(this.bunPath)} ${shellQuote(path.join(HERE, "os-cfg-shim.mjs"))} "$@"\n`;
      await writeFile(path.join(dir, "bin", "os-cfg"), shim, { mode: 0o755 });
      await writeFile(path.join(dir, "bin", "git"), gitReadsOnly(), { mode: 0o755 });
      await writeFile(path.join(dir, "start.sh"), startScript(plan, { landlock: caps.landlock, seccomp: caps.seccomp, bunPath: this.bunPath, bridgePath: path.join(HERE, "bridge.mjs") }), { mode: 0o755 });
      const osCfgPaths = await this._osCfgPaths();
      instance.broker = await new AgentOsCfgBroker({ socketPath: path.join(dir, "os-cfg.sock"), threadId, homeDir: plan.homeDir, authorize: authorizeOsCfg, osCfgPath: osCfgPaths[0] || "/usr/bin/os-cfg" }, this.appServer).start();
      if (plan.network !== "none") {
        instance.proxy = await new AgentNetworkProxy({ socketPath: path.join(dir, "proxy.sock"), mode: plan.network, hosts: plan.hosts, threadId, onRefused: (r) => this._noteRefusal(threadId, r) }, this.appServer).start();
      }
      const env = sandboxEnvironment(plan, { user: this.user });
      const ids = identityFiles({
        passwd: await readFile("/etc/passwd", "utf8").catch(() => ""), group: await readFile("/etc/group", "utf8").catch(() => ""),
        user: this.user, uid: process.getuid?.() ?? 1000, gid: process.getgid?.() ?? 1000, homeDir: plan.homeDir,
      });
      await writeFile(path.join(dir, "passwd"), ids.passwd, { mode: 0o644 });
      await writeFile(path.join(dir, "group"), ids.group, { mode: 0o644 });
      const args = bwrapArgs(plan, { hostDir: dir, env, identity: true, topLevel: await this._topLevel(), disableUserns: caps.disableUserns, osCfgPaths: osCfgPaths.filter((p) => within(p, "/usr") || within(p, "/opt")), helperRoots: await this._helperRoots(plan) });
      const quoted = (io) => this._wrap([this.bwrap, ...args], unit, io).map(shellQuote).join(" ");
      const script = ["#!/bin/sh", "# Generated by AgentSandbox: the terminal session's shell.",
        `export XDG_RUNTIME_DIR=\${XDG_RUNTIME_DIR:-/run/user/${this.uid}}`,
        "export DBUS_SESSION_BUS_ADDRESS=${DBUS_SESSION_BUS_ADDRESS:-unix:path=$XDG_RUNTIME_DIR/bus}",
        `if [ -t 0 ]; then exec ${quoted("pty")}; else exec ${quoted("pipe")}; fi`, ""].join("\n");
      await writeFile(path.join(dir, "launch"), script, { mode: 0o700 });
      this.log.info("Agent sandbox prepared", { threadId, id, unit, planKey: plan.key, network: plan.network, writable: plan.writable, hidden: plan.hidden.length, landlock: caps.landlock, seccomp: caps.seccomp, notes: plan.notes });
      return { id, unit, shell: path.join(dir, "launch"), layers: { scope: this.useScope, landlock: caps.landlock, seccomp: caps.seccomp } };
    } catch (error) {
      await this.release(id);
      throw error;
    }
  }

  /** Stops the scope (the whole process tree) and removes the sandbox's sockets and files. */
  /** Design §20.2: hosts the proxy refused for a thread, so a failed command can say so. */
  _noteRefusal(threadId, { host, port, reason }) {
    const list = (this._refusals ||= new Map()).get(threadId) || [];
    list.push({ host, port, reason, at: Date.now() });
    this._refusals.set(threadId, list.slice(-20));
  }

  refusalsSince(threadId, since) {
    return (this._refusals?.get(threadId) || []).filter((r) => r.at >= since);
  }

  async release(id) {
    const instance = this.instances.get(id);
    if (!instance) return;
    this.instances.delete(id);
    if (this.useScope) {
      await execFileAsync(this.systemctl, ["--user", "stop", `${instance.unit}.service`], { timeout: 10000, env: this._scopeEnv() }).catch(() => {});
    }
    await instance.broker?.stop().catch(() => {});
    await instance.proxy?.stop().catch(() => {});
    await rm(instance.dir, { recursive: true, force: true }).catch(() => {});
  }

  async releaseAll() {
    await Promise.all([...this.instances.keys()].map((id) => this.release(id)));
  }
}
