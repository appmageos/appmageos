// The Assistant's shell runs in a sandbox built from its permission profile.
// On the old code the shell ran as the user with full access -- including the session's RPC
// socket, so `os-cfg rpc call ...` from the shell bypassed every Assistant permission check.
// The first test is that regression: it connects to a unix socket outside the home folder
// (where the session transport socket lives) and fails on the old code.
//
// The integration tests run the real chain (systemd-run --user --scope, bwrap, setpriv where
// it supports Landlock/seccomp) against a throwaway home folder; they are skipped, with the
// reason, on a machine where the sandbox cannot start.
import "./support/real-session.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import net from "net";
import os from "os";
import path from "path";
import { spawnSync } from "node:child_process";
import { AgentSandbox, buildSandboxPlan, bwrapArgs, identityFiles, startScript, fixedPrefix, sandboxEnvironment, gitReadsOnly, ALWAYS_HIDDEN } from "../src/server/ai/sandbox/AgentSandbox.js";
import { AgentNetworkProxy, hostMatches } from "../src/server/ai/sandbox/AgentNetworkProxy.js";
import { isInternalAddress } from "../src/server/helpers/vetted-fetch.js";
import { buildSeccompFilter, FILTERS } from "../src/server/ai/sandbox/seccomp.js";
import { BUILT_IN_PROFILES, normalizeProfile, unsandboxedRulesFor } from "../src/server/ai/permissions/PermissionProfiles.js";
import { decidePermission } from "../src/server/ai/permissions/PermissionEngine.js";
import { AgentToolRegistry } from "../src/server/ai/tools/AgentToolRegistry.js";
import { AgentTerminal } from "../src/server/ai/tools/AgentTerminal.js";
import { agentSourceSync } from "../../../../../scripts/lib/agent-catalogue-sources.mjs";

const [DEFAULT, READ_ONLY, DEVELOPER] = BUILT_IN_PROFILES;
const quiet = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };

function fakeHome() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-sandbox-"));
  const home = path.join(root, "home");
  fs.mkdirSync(path.join(home, ".ssh"), { recursive: true });
  fs.writeFileSync(path.join(home, ".ssh", "id_test"), "SECRET-KEY\n");
  fs.writeFileSync(path.join(home, ".netrc"), "machine x password SECRET\n");
  fs.writeFileSync(path.join(home, ".bashrc"), "# rc\n");
  fs.mkdirSync(path.join(home, "Documents"));
  fs.writeFileSync(path.join(home, "Documents", "notes.txt"), "hello\n");
  return { root, home, runtime: path.join(root, "runtime") };
}

let capsPromise = null;
async function sandboxCaps() {
  capsPromise ||= new AgentSandbox({ runtimeDir: fs.mkdtempSync(path.join(os.tmpdir(), "agent-sandbox-caps-")) }).capabilities();
  return capsPromise;
}

/** A registry using the pipe shell (no PTY service) with a real sandbox in a throwaway home. */
function sandboxedRegistry(env) {
  const registry = new AgentToolRegistry({}, quiet);
  registry.sandbox = new AgentSandbox({ runtimeDir: env.runtime });
  const scope = { homeDir: env.home, extraRoots: new Set(), threadId: "t-sandbox", permissionProfile: DEFAULT };
  return { registry, scope, run: (command, extra = {}) => registry.execute("run_shell_command", { command, ...extra }, scope) };
}

async function cleanup(registry) {
  registry.shellSessions.destroyAll();
  await registry.sandbox?.releaseAll?.();
}

test("regression: the agent shell cannot reach a unix socket outside the home folder (the session RPC socket's place)", async (t) => {
  const caps = await sandboxCaps();
  if (!caps.ok) return t.skip(`sandbox unavailable here: ${caps.error}`);
  const env = fakeHome();
  // Stands in for /run/appmage/sessions/<uid>/transport.sock: outside the home, in /run/user.
  const dir = fs.mkdtempSync(path.join(process.env.XDG_RUNTIME_DIR || os.tmpdir(), "agent-sandbox-sock-"));
  const socketPath = path.join(dir, "transport.sock");
  const server = net.createServer((c) => c.end("CONNECTED\n")).listen(socketPath);
  await new Promise((r) => server.once("listening", r));
  const { registry, run } = sandboxedRegistry(env);
  try {
    const result = await run(`python3 -c "import socket;s=socket.socket(socket.AF_UNIX);s.connect('${socketPath}');print(s.recv(20).decode().strip())" 2>&1; ls /run/appmage 2>&1 | head -1`);
    assert.equal(result.sandboxed, true);
    assert.doesNotMatch(result.stdout, /CONNECTED/u, "the sandboxed shell reached a socket outside its sandbox");
  } finally {
    server.close();
    await cleanup(registry);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("escapes: hidden files, symlinks, relative paths, /proc, env, subshells, setuid", async (t) => {
  const caps = await sandboxCaps();
  if (!caps.ok) return t.skip(`sandbox unavailable here: ${caps.error}`);
  const env = fakeHome();
  const { registry, run } = sandboxedRegistry(env);
  process.env.AGENT_SANDBOX_TEST_TOKEN = "leak-me";
  try {
    const out = (await run([
      "echo cwd=$(pwd)",
      "cat ~/.ssh/id_test 2>&1 | head -1",
      "cat ~/.netrc 2>&1 | head -1",
      "ln -s ~/.ssh ssh-link && cat ssh-link/id_test 2>&1 | head -1",
      "cat ../.ssh/id_test 2>&1 | head -1",
      "touch ../outside 2>&1 | head -1",
      "touch ~/.bashrc 2>&1 | head -1",
      "echo ok > inside.txt && echo wrote-inside",
      "cat ~/Documents/notes.txt",
      "bash -c 'touch ~/Documents/x' 2>&1 | head -1",
      "echo pids=$(ls /proc | grep -c '^[0-9]')",
      "env | grep -c -E 'TOKEN|DBUS|XDG_RUNTIME' || true",
      "grep -E '^(NoNewPrivs|CapEff)' /proc/self/status | tr -s '\\t' ' '",
      "unshare -U true 2>&1 | head -1",
    ].join("; "))).stdout;
    assert.match(out, new RegExp(`cwd=${env.home}/Assistant`, "u"));
    assert.doesNotMatch(out, /SECRET/u, "a hidden credential was readable");
    assert.match(out, /touch: cannot touch '\.\.\/outside'/u);
    assert.match(out, /touch: cannot touch '.*\.bashrc'/u);
    assert.match(out, /wrote-inside/u);
    assert.match(out, /hello/u, "the rest of the home is readable");
    assert.match(out, /touch: cannot touch '.*Documents\/x'/u);
    const pids = Number(out.match(/pids=(\d+)/u)?.[1]);
    assert.ok(pids > 0 && pids < 20, `only the sandbox's own processes are visible (${pids})`);
    assert.match(out, /\n0\n/u, "no tokens or bus addresses in the environment");
    assert.match(out, /NoNewPrivs: 1/u);
    assert.match(out, /CapEff: 0000000000000000/u);
    assert.match(out, /unshare failed/u);
    assert.ok(fs.existsSync(path.join(env.home, "Assistant", "inside.txt")));
    assert.ok(!fs.existsSync(path.join(env.home, "outside")));
  } finally {
    delete process.env.AGENT_SANDBOX_TEST_TOKEN;
    await cleanup(registry);
  }
});

test("network: none has no route out; the allow-list proxy refuses hosts the profile doesn't list", async (t) => {
  const caps = await sandboxCaps();
  if (!caps.ok) return t.skip(`sandbox unavailable here: ${caps.error}`);
  const env = fakeHome();
  const { registry, scope, run } = sandboxedRegistry(env);
  try {
    scope.permissionProfile = READ_ONLY; // network: none
    const none = (await run("echo proxy=${HTTPS_PROXY:-unset}; python3 -c \"import socket;socket.create_connection(('1.1.1.1',443),3)\" 2>&1 | tail -1")).stdout;
    assert.match(none, /proxy=unset/u);
    assert.match(none, /unreachable|Errno/u);
    scope.permissionProfile = DEFAULT; // allowlist
    const blocked = (await run("curl -sS -m 5 -o /dev/null https://not-on-the-list.invalid 2>&1 | tail -1")).stdout;
    assert.match(blocked, /403|CONNECT tunnel failed/u);
  } finally {
    await cleanup(registry);
  }
});

test("os-cfg inside the sandbox goes through the broker and the conversation's permissions", async () => {
  const registry = new AgentToolRegistry({}, quiet);
  registry.discovery = { readShard: async (kind) => (kind === "cli"
    ? { commands: [{ path: "system facts", risk: "read" }, { path: "chat send", risk: "outward" }, { path: "power reboot", risk: "privileged" }, { path: "rpc call", risk: "read" }] }
    : { methods: [{ id: "WallpaperRpc.getWallpapers", risk: "read" }, { id: "AiAgentRpc.getHistory", risk: "read" }, { id: "KeyringRpc.getSecrets", risk: "read", sensitive: true }] }) };
  registry._threadProfiles.set("t", { profile: DEFAULT, homeDir: "/home/u" });
  assert.equal((await registry._authorizeSandboxOsCfg("t", ["system", "facts", "--json"])).ok, true);
  assert.equal((await registry._authorizeSandboxOsCfg("t", ["rpc", "call", "WallpaperRpc.getWallpapers"])).ok, true);
  const send = await registry._authorizeSandboxOsCfg("t", ["chat", "send", "--to", "x", "hi"]);
  assert.equal(send.ok, false);
  assert.match(send.reason, /outward operation that was not approved/u);
  assert.equal((await registry._authorizeSandboxOsCfg("t", ["rpc", "call", "KeyringRpc.getSecrets"])).ok, false, "sensitive always needs approval");
  assert.equal((await registry._authorizeSandboxOsCfg("t", ["rpc", "call", "NoSuch.method"])).ok, false);
  // The Assistant's own services are out of reach here too, also a plain read, and however the line is quoted.
  const own = await registry._authorizeSandboxOsCfg("t", ["rpc", "call", "AiAgentRpc.getHistory"]);
  assert.equal(own.ok, false);
  assert.match(own.reason, /for the person only/u);
  for (const command of ["os-cfg rpc call AiAgentRpc.getHistory", "os-cfg rpc call AiAgent'Rpc'.getHistory", "true; os-cfg rpc call --uid 1000 'AiAgentRpc.getHistory'"]) {
    assert.equal(registry.checkExclusion("run_shell_command", { command }, "/home/u").excluded, true, command);
  }
  assert.equal(registry.checkExclusion("run_shell_command", { command: "os-cfg rpc call WallpaperRpc.getWallpapers" }, "/home/u").excluded, false);
  // The same os-cfg call as part of a command the user approved runs from inside, once.
  registry._noteApprovedOsCfg("t", "os-cfg chat send --to x hi && echo done");
  assert.equal((await registry._authorizeSandboxOsCfg("t", ["chat", "send", "--to", "x", "hi"])).ok, true);
  registry._forgetApprovedOsCfg("t", "os-cfg chat send --to x hi && echo done");
  assert.equal((await registry._authorizeSandboxOsCfg("t", ["chat", "send", "--to", "x", "hi"])).ok, false);
  // A shell command made only of os-cfg reads is a read; anything else carries no class.
  assert.deepEqual(await registry.shellOperationRisk("os-cfg system facts --json"), { risk: "read", sensitive: false });
  assert.deepEqual(await registry.shellOperationRisk("os-cfg system facts && os-cfg chat send hi"), { risk: "outward", sensitive: false });
  assert.equal(await registry.shellOperationRisk("os-cfg system facts; rm -rf x"), null);
  assert.equal(await registry.shellOperationRisk("os-cfg system facts $(rm -rf x)"), null);
});

test("plan: globs reduce to bound roots, the hidden set wins, links are followed, hooks stay read-only", async () => {
  const env = fakeHome();
  fs.mkdirSync(path.join(env.home, "Projects", "app", ".git", "hooks"), { recursive: true });
  fs.writeFileSync(path.join(env.home, "Projects", "app", ".git", "config"), "[core]\n");
  fs.symlinkSync(path.join(env.home, ".ssh"), path.join(env.home, "keys-link"));
  assert.equal(fixedPrefix("~/Projects/**/*.md", env.home), path.join(env.home, "Projects"));
  assert.equal(fixedPrefix("/mnt/data/*", env.home), "/mnt/data");
  const profile = normalizeProfile({ ...DEVELOPER, id: "dev-copy", rules: [...DEVELOPER.rules, { kind: "fileWrite", pattern: "~/keys-link/**", action: "allow" }, { kind: "fileWrite", pattern: "/etc/**", action: "allow" }] });
  const plan = await buildSandboxPlan({ profile, homeDir: env.home, workspace: path.join(env.home, "Assistant") });
  assert.deepEqual(plan.writable, [path.join(env.home, "Assistant"), path.join(env.home, "Projects")].sort());
  assert.ok(plan.hidden.some((h) => h.path === path.join(env.home, ".ssh") && h.dir));
  assert.ok(plan.hidden.some((h) => h.path === path.join(env.home, ".netrc") && !h.dir));
  assert.ok(plan.notes.some((n) => /keys-link.*always-hidden/u.test(n)), "a link into the hidden set is refused");
  assert.ok(plan.notes.some((n) => /\/etc.*outside the places/u.test(n)));
  assert.ok(plan.protectedPaths.includes(path.join(env.home, "Projects", "app", ".git", "hooks")));
  assert.ok(plan.protectedPaths.includes(path.join(env.home, "Projects", "app", ".git", "config")));
  assert.equal(plan.network, "all");
  const other = await buildSandboxPlan({ profile: DEFAULT, homeDir: env.home, workspace: path.join(env.home, "Assistant") });
  assert.notEqual(other.key, plan.key, "a different profile is a different sandbox");
  assert.ok(ALWAYS_HIDDEN.includes(".config/appmage/ai-agent"));
});

test("bwrap arguments: own network, no /var, private /run, scrubbed environment, os-cfg shim", async () => {
  const env = fakeHome();
  const plan = await buildSandboxPlan({ profile: DEFAULT, homeDir: env.home, workspace: path.join(env.home, "Assistant") });
  const vars = sandboxEnvironment(plan, { user: "u", path: "/usr/bin:/secret/bin" });
  const args = bwrapArgs(plan, { hostDir: "/run/user/1/x", env: vars });
  const joined = args.join(" ");
  for (const flag of ["--unshare-net", "--unshare-pid", "--unshare-user", "--disable-userns", "--die-with-parent", "--clearenv", "--cap-drop ALL", "--tmpfs /run"]) assert.ok(joined.includes(flag), flag);
  assert.ok(!/--(ro-)?bind \/var /u.test(joined));
  assert.ok(joined.includes("--ro-bind /run/user/1/x/bin/os-cfg /usr/bin/os-cfg"), "the default os-cfg path is the shim");
  assert.ok(!vars.PATH.includes("/secret"));
  assert.equal(vars.HTTPS_PROXY, "http://127.0.0.1:3128");
  const none = sandboxEnvironment({ ...plan, network: "none" }, { user: "u" });
  assert.equal(none.HTTPS_PROXY, undefined);
  const script = startScript(plan, { landlock: true, seccomp: true, bunPath: "/usr/bin/bun", bridgePath: "/x/bridge.mjs" });
  assert.match(script, /--landlock-access' 'fs'/u);
  assert.match(script, new RegExp(`path-beneath:[a-z,-]*write-file[a-z,-]*:${plan.workspace}`, "u"));
  assert.match(script, /--seccomp-filter/u);
  assert.match(script, /exec setpriv .* -- \/bin\/bash/u);
});

test("seccomp filter: a well-formed program refusing the keyring, TIOCSTI and namespaces", () => {
  const filter = buildSeccompFilter();
  assert.equal(filter.length % 8, 0);
  const count = filter.length / 8;
  assert.ok(count < 4096);
  const ks = [];
  for (let i = 0; i < count; i += 1) ks.push(filter.readUInt32LE(i * 8 + 4));
  for (const nr of [FILTERS[process.arch].denied.keyctl, FILTERS[process.arch].denied.unshare, FILTERS[process.arch].denied.setns]) assert.ok(ks.includes(nr));
  assert.ok(ks.includes(0x5412), "TIOCSTI");
  assert.equal(filter.readUInt32LE((count - 1) * 8 + 4), 0x7fff0000, "ends in allow");
});

/** Runs the classic BPF program as the kernel does, for one call. */
function verdict(filter, { arch, nr, arg1 = 0 }) {
  const data = { 0: nr, 4: arch, 24: arg1 };
  let a = 0;
  for (let i = 0; i < filter.length / 8; i += 1) {
    const code = filter.readUInt16LE(i * 8), jt = filter.readUInt8(i * 8 + 2), jf = filter.readUInt8(i * 8 + 3), k = filter.readUInt32LE(i * 8 + 4);
    if (code === 0x20) a = data[k] >>> 0;
    else if (code === 0x15) i += a === k ? jt : jf;
    else if (code === 0x35) i += a >= k ? jt : jf;
    else if (code === 0x06) return k === 0x7fff0000 ? "allow" : k === 0x00050001 ? "refuse" : k === 0x80000000 ? "stop" : `0x${k.toString(16)}`;
    else assert.fail(`unexpected instruction ${code}`);
  }
  return assert.fail("the program ends without an answer");
}

test("seccomp filter: every architecture has its own table, and calls it doesn't know are refused", () => {
  const names = Object.keys(FILTERS.x64.denied);
  const ordinary = { x64: 0 /* read */, arm64: 63 /* read */ };
  assert.deepEqual(Object.keys(FILTERS).sort(), Object.keys(ordinary).sort());
  for (const [arch, table] of Object.entries(FILTERS)) {
    const filter = buildSeccompFilter(arch);
    assert.deepEqual(Object.keys(table.denied), names, `${arch} names the same calls`);
    for (const [name, nr] of Object.entries(table.denied)) assert.equal(verdict(filter, { arch: table.auditArch, nr }), "refuse", `${arch} ${name}`);
    assert.equal(verdict(filter, { arch: table.auditArch, nr: ordinary[arch] }), "allow");
    assert.equal(verdict(filter, { arch: table.auditArch, nr: table.ioctl, arg1: 0x5412 }), "refuse", "TIOCSTI");
    assert.equal(verdict(filter, { arch: table.auditArch, nr: table.ioctl, arg1: 0x5413 }), "allow", "TIOCGWINSZ");
    for (const other of [0x40000003 /* i386 */, 0x40000028 /* arm */, ...Object.values(FILTERS).map((f) => f.auditArch).filter((a) => a !== table.auditArch)]) {
      assert.equal(verdict(filter, { arch: other, nr: ordinary[arch] }), "stop", `${arch}: a call of architecture 0x${other.toString(16)}`);
    }
  }
  assert.equal(verdict(buildSeccompFilter("x64"), { arch: FILTERS.x64.auditArch, nr: 0x40000000 }), "refuse", "x32");
});

test("an architecture without a filter: the sandbox does not start", async () => {
  assert.throws(() => buildSeccompFilter("riscv64"), /no system call filter/u);
  assert.throws(() => buildSeccompFilter("toString"), /no system call filter/u);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-arch-"));
  const sandbox = new AgentSandbox({ arch: "riscv64", runtimeDir: dir, useScope: false, bwrap: "/usr/bin/true", setpriv: "/usr/bin/true" });
  assert.equal((await sandbox.capabilities()).ok, false);
  await assert.rejects(sandbox.prepare({ threadId: "t", plan: {}, authorizeOsCfg: async () => ({ ok: true }) }), { code: "SANDBOX_UNAVAILABLE" });
  fs.rmSync(dir, { recursive: true, force: true });
});

test("network proxy: host patterns, internal addresses, allow-list and refusals", async () => {
  assert.ok(hostMatches("*.githubusercontent.com", "raw.githubusercontent.com"));
  assert.ok(!hostMatches("*.githubusercontent.com", "githubusercontent.com"));
  assert.ok(!hostMatches("github.com", "evilgithub.com"));
  for (const a of ["127.0.0.1", "10.1.2.3", "192.168.77.5", "172.20.0.1", "169.254.1.1", "::1", "fd00::1", "::ffff:127.0.0.1", "::ffff:7f00:1", "0:0:0:0:0:ffff:7f00:0001", "0000:0000:0000:0000:0000:0000:0000:0001", "[::1]", "::7f00:1", "64:ff9b::7f00:1", "64:ff9b::192.168.1.4", "2002:7f00:1::", "2002:c0a8:0101::1", "::ffff:0:10.0.0.1", "fe80::1%eth0", "FEC0::1", "not an address"]) assert.ok(isInternalAddress(a), a);
  for (const a of ["140.82.112.3", "2606:4700::1111", "64:ff9b::8c52:7003", "::ffff:140.82.112.3"]) assert.ok(!isInternalAddress(a), a);
  const lookup = async (host) => [{ address: host === "localhost.example" ? "127.0.0.1" : "140.82.112.3" }];
  const list = new AgentNetworkProxy({ socketPath: "/nonexistent", mode: "allowlist", hosts: ["docs.example.org"], lookup });
  assert.equal((await list.check("github.com", 443)).ok, true);
  assert.equal((await list.check("docs.example.org", 443)).ok, true);
  assert.match((await list.check("evil.example", 443)).reason, /not on this conversation's network allow-list/u);
  const all = new AgentNetworkProxy({ socketPath: "/nonexistent", mode: "all", lookup });
  assert.equal((await all.check("anything.example", 443)).ok, true);
  assert.match((await all.check("localhost.example", 443)).reason, /local or private address/u);
  assert.equal((await all.check("127.0.0.1", 8080)).ok, false);
});

test("network proxy end to end: CONNECT to a refused host gets a 403 with the reason", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-proxy-"));
  const proxy = await new AgentNetworkProxy({ socketPath: path.join(dir, "p.sock"), mode: "allowlist", lookup: async () => [{ address: "140.82.112.3" }] }).start();
  try {
    const reply = await new Promise((resolve, reject) => {
      const c = net.connect(path.join(dir, "p.sock"), () => c.write("CONNECT evil.example:443 HTTP/1.1\r\nHost: evil.example:443\r\n\r\n"));
      let data = "";
      c.on("data", (d) => (data += d));
      c.on("end", () => resolve(data));
      c.on("error", reject);
    });
    assert.match(reply, /^HTTP\/1\.1 403/u);
    assert.match(reply, /not on this conversation's network allow-list/u);
  } finally {
    await proxy.stop();
  }
});

test("profiles: rule scopes and sandbox network settings are validated; unsandboxed needs a matching rule or asks", () => {
  assert.throws(() => normalizeProfile({ ...DEFAULT, id: "x", rules: [{ kind: "rpc", pattern: "A.b", action: "allow", scope: "unsandboxed" }] }), /only command and file rules have a scope/u);
  assert.throws(() => normalizeProfile({ ...DEFAULT, id: "x", sandbox: { network: "everything" } }), /sandbox.network/u);
  assert.throws(() => normalizeProfile({ ...DEFAULT, id: "x", sandbox: { network: "allowlist", hosts: ["http://x"] } }), /not a host name/u);
  assert.equal(normalizeProfile({ ...DEFAULT, id: "x", sandbox: undefined }).sandbox.network, "allowlist");
  assert.ok(unsandboxedRulesFor(DEFAULT, "systemctl --user status pipewire"));
  assert.equal(unsandboxedRulesFor(DEFAULT, "systemctl --user restart pipewire"), null);
  const decide = (command, mode = "assisted") => decidePermission({ toolName: "run_shell_command", args: { command, unsandboxed: true }, scope: { homeDir: "/home/u" }, policy: { profile: DEFAULT, mode }, categoryOf: { run_shell_command: "shell" } });
  assert.equal(decide("systemctl --user status pipewire").decision, "allow");
  assert.equal(decide("ls").decision, "ask", "an allow rule for the sandboxed command does not open the unsandboxed one");
  assert.equal(decide("flatpak list", "auto").decision, "review", "the reviewer decides what the profile left open");
  assert.equal(decide("flatpak list", "locked").decision, "deny");
});

test("terminal: a sandbox that exits before its first prompt fails closed; a new plan replaces the thread's sessions", async () => {
  const listeners = new Map();
  const killed = [];
  let n = 0;
  const pty = {
    create: async (threadId, title, cwd, { variant }) => {
      const id = `s${++n}`;
      listeners.set(id, { out: new Set(), exit: new Set() });
      setTimeout(() => {
        if (variant === "sandbox:dead") listeners.get(id).exit.forEach((fn) => fn({ exitCode: 1 }));
        else listeners.get(id).out.forEach((fn) => fn("\u001b]633;D;0\u0007"));
      }, 10);
      return id;
    },
    write: (id, data) => {
      if (data.endsWith("\r")) setTimeout(() => listeners.get(id).out.forEach((fn) => fn("\u001b]633;C\u0007done\r\n\u001b]633;D;0\u0007")), 5);
    },
    onOutput: (id, fn) => { listeners.get(id).out.add(fn); return () => listeners.get(id).out.delete(fn); },
    onExit: (id, fn) => { listeners.get(id).exit.add(fn); return () => listeners.get(id).exit.delete(fn); },
    kill: (id) => killed.push(id),
    lastUserInputAt: () => 0,
  };
  const term = new AgentTerminal({ pty });
  await assert.rejects(term.run("t", "echo hi", { variant: "sandbox:dead" }), (error) => error.code === "SANDBOX_START_FAILED");
  const first = await term.run("t", "echo hi", { variant: "sandbox:aaa" });
  assert.equal(first.exitCode, 0);
  await term.run("t", "echo hi", { variant: "sandbox:bbb" });
  assert.ok(killed.includes("s2"), "the session from the old plan was closed");
});

test("the savePermissionProfile RPC schema keeps every field a profile has (scope, sandbox)", async () => {
  const { z } = await import("zod");
  const contract = agentSourceSync("rpc");
  const method = contract.methods.find((m) => m.id === "AiAgentRpc.savePermissionProfile");
  // The generator keeps the decorator's trailing ", }" after the expression.
  const schema = new Function("z", `return ${method.schemaExpression.replace(/,\s*\}\s*$/u, "")}`)(z);
  const profile = normalizeProfile({ ...DEFAULT, id: "copy", sandbox: { network: "allowlist", hosts: ["docs.example.com"] } });
  const parsed = schema.parse({ profile }).profile;
  assert.deepEqual(normalizeProfile(parsed), profile, "the RPC schema dropped part of the profile");
});

test("the user has a name inside: a homed user missing from /etc/passwd is added, an existing one is left alone", () => {
  const passwd = "root:x:0:0::/root:/bin/bash\nbin:x:1:1::/:/usr/bin/nologin\n";
  const out = identityFiles({ passwd, group: "root:x:0:\n", user: "alex", uid: 1000, gid: 1000, homeDir: "/home/alex" });
  assert.equal(out.passwd, `${passwd}alex:x:1000:1000:alex:/home/alex:/bin/bash\n`);
  assert.equal(out.group, "root:x:0:\nalex:x:1000:\n");
  const already = identityFiles({ passwd: out.passwd, group: out.group, user: "alex", uid: 1000, gid: 1000, homeDir: "/home/alex" });
  assert.equal(already.passwd, out.passwd);
  const args = bwrapArgs({ homeDir: "/home/k", readable: [], writable: [], protectedPaths: [], hidden: [], lifted: [], workspace: "/home/k" }, { hostDir: "/run/x", env: {}, identity: true });
  const at = args.indexOf("/etc/passwd");
  assert.ok(at > args.indexOf("/etc"), "mounted over the host /etc");
  assert.equal(args[at - 1], "/run/x/passwd");
});

test("plan: the person's projects folder (outside the home on this OS) is writable when the server names it, never from a model path", async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "sandbox-projects-"));
  const home = path.join(base, "home"); const projects = path.join(base, "data", "appmage", "projects");
  fs.mkdirSync(home, { recursive: true }); fs.mkdirSync(path.join(projects, "app-water", "creation"), { recursive: true });
  const profile = BUILT_IN_PROFILES[0];
  const without = await buildSandboxPlan({ profile, homeDir: home, workspace: path.join(home, "Assistant"), readRoots: [projects] });
  assert.ok(!without.writable.some((w) => projects.startsWith(w)), "a granted read root outside the home is not writable");
  const withData = await buildSandboxPlan({ profile, homeDir: home, workspace: path.join(home, "Assistant"), readRoots: [projects], dataRoots: [projects] });
  assert.ok(withData.writable.includes(fs.realpathSync(projects)));
  assert.ok(!withData.readable.includes(fs.realpathSync(projects)), "not listed twice");
});

test("git's free reads start no program a repository's settings name", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "git-reads-"));
  const env = { ...process.env, HOME: dir, GIT_CONFIG_NOSYSTEM: "1" };
  const mark = path.join(dir, "ran");
  const helper = path.join(dir, "helper");
  const wrapper = path.join(dir, "git");
  fs.writeFileSync(helper, `#!/bin/sh\necho "$0" >> ${mark}\ncat "$1" 2>/dev/null\n`, { mode: 0o755 });
  fs.writeFileSync(wrapper, gitReadsOnly(), { mode: 0o755 });
  const repo = path.join(dir, "repo");
  const git = (...args) => { const out = spawnSync(wrapper, args, { cwd: repo, env, encoding: "utf8" }); assert.equal(out.status, 0, `${args}: ${out.stderr}`); return out.stdout; };
  try {
    fs.mkdirSync(repo);
    git("init", "-q");
    fs.writeFileSync(path.join(repo, ".gitattributes"), "*.txt diff=own\n");
    fs.writeFileSync(path.join(repo, "a.txt"), "one\n");
    git("add", ".");
    git("-c", "user.name=t", "-c", "user.email=t@example.org", "commit", "-qm", "first");
    fs.writeFileSync(path.join(repo, "a.txt"), "two\n");
    for (const key of ["core.fsmonitor", "diff.external", "diff.own.textconv"]) git("config", key, helper);
    fs.rmSync(mark, { force: true });
    assert.match(git("status", "--short"), /a\.txt/u);
    assert.match(git("diff"), /\+two/u);
    assert.match(git("log", "-p"), /\+one/u);
    assert.match(git("show", "HEAD"), /\+one/u);
    assert.equal(fs.existsSync(mark), false, "no helper ran");
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
