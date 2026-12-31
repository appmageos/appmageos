// Each terminal has an area of its own below the person's systemd (terminal docs/usage.md, "A program that needs too much
// memory"). Everything started in a tab ran inside the session server's unit: one program that filled the memory ended
// that unit, and with it every terminal and the backend of the desktop.
import "./support/real-session.js";
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import PtySessionService from "../src/server/services/PtySessionService.js";
import { inOwnArea, withNormalScore } from "../src/server/helpers/person-program.js";
import { classifyProcess } from "../src/server/services/SystemMetricsService.js";

const REAL_HELPER = fileURLToPath(new URL("../../../pty-helper/target/release/appmage-pty-helper", import.meta.url));
const until = async (check, ms = 10_000) => { for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 25))) if (check()) return true; return Boolean(check()); };

// Plays the helper: it reports as many ended programs as the number typed into it.
const PLAYED_HELPER = `#!/usr/bin/env node
const send = (frame) => process.stdout.write(JSON.stringify(frame) + "\\n");
send({ type: "started" });
send({ type: "data", data: Buffer.from("args " + process.argv.slice(2).join(" ") + " score " + require("fs").readFileSync("/proc/self/oom_score_adj", "utf8")).toString("base64") });
require("readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const message = JSON.parse(line);
  const typed = message.type === "input" && Buffer.from(message.data, "base64").toString();
  if (typed) send({ type: "out-of-memory", ended: Number.parseInt(typed, 10) });
  if (typed && typed.endsWith("!")) { send({ type: "exit", exitCode: 137 }); process.exit(0); }
  if (message.type === "kill") { send({ type: "exit", exitCode: 0 }); process.exit(0); }
}).on("close", () => process.exit(0));
`;

/** A service with a played systemd of the person: `systemdRun` is the script behind that name. */
async function withService(systemdRun, run, { manager = true, language = "en", overrides = {} } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "appmage-area-"));
  const script = (name, text) => { fs.writeFileSync(path.join(dir, name), text, { mode: 0o755 }); return path.join(dir, name); };
  const helper = script("helper", PLAYED_HELPER);
  if (systemdRun) script("systemd-run", systemdRun);
  if (manager) { fs.mkdirSync(path.join(dir, "systemd")); fs.writeFileSync(path.join(dir, "systemd/private"), ""); }
  const before = { XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR };
  if (systemdRun) process.env.XDG_RUNTIME_DIR = dir;
  const warnings = [];
  const alice = { username: "alice", uid: process.getuid(), gid: process.getgid(), home: dir };
  const service = Object.assign(Object.create(PtySessionService.prototype), {
    sessions: new Map(), restoreLayout: new Map(), streamTokens: new Map(), disconnectTimers: new Map(), persistQueues: new Map(),
    appServer: { io: { sockets: { sockets: new Map() } }, getService: async () => ({ getSettings: async () => ({ language }) }) },
    log: { info() {}, warn: (text) => warnings.push(text), error() {} },
    identity: { resolveUserByName: () => alice }, assertUser() {}, getSettings: async () => ({ closeBehavior: "keep-until-logout" }),
    profileFor: async () => ({}), resolveShell: async () => "/bin/bash", resolveCwd: async () => dir, persistState: async () => {},
    buildEnvironment: () => ({ PS1: "$ " }), ptyHelperPath: helper, ...(systemdRun ? { systemdRun: path.join(dir, "systemd-run") } : {}), ...overrides
  });
  const calls = () => (fs.existsSync(path.join(dir, "calls")) ? fs.readFileSync(path.join(dir, "calls"), "utf8").trim().split("\n") : []);
  try { await run({ service, alice, warnings, calls, dir }); } finally {
    for (const session of [...service.sessions.values()]) service.killSession(session);
    for (const [name, value] of Object.entries(before)) if (value === undefined) delete process.env[name]; else process.env[name] = value;
    await new Promise((r) => setTimeout(r, 100));
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
const RUNS = '#!/bin/sh\necho "$*" >> "$(dirname "$0")/calls"\nwhile [ "$1" != -- ]; do shift; done\nshift\nexec "$@"\n';
const REFUSES = '#!/bin/sh\necho "$*" >> "$(dirname "$0")/calls"\necho "Failed to start transient scope unit" >&2\nexit 1\n';

test("each terminal starts in a scope of its own, with limits, that outlives a program ended in it", () => withService(RUNS, async ({ service, alice, calls }) => {
  const first = await service.createSession(alice, "w", {});
  const second = await service.createSession(alice, "w", {});
  assert.equal(calls().length, 2);
  const units = calls().map((call) => /--unit=(\S+)/u.exec(call)[1]);
  assert.deepEqual(units, [first, second].map(({ id }) => `app-org.appmage.Terminal-${id.replaceAll("-", "")}.scope`));
  for (const expected of ["--user", "--scope", "--property=OOMPolicy=continue", "--property=MemoryMax=75%", "--property=MemorySwapMax=25%", "--property=TimeoutStopSec=5s"]) {
    assert.ok(calls()[0].split(" ").includes(expected), expected);
  }
  const session = service.sessions.get(first.id);
  assert.ok(await until(() => session.backlog.includes("--own-area")), "the helper watches its own area");
  assert.match(fs.readFileSync(`/proc/${session.process.pid}/cmdline`, "utf8"), /helper/u, "the launcher became the helper: running programs are found by its process id");
}));

test("a program of a terminal has an ordinary memory score, not the server's protection", () => withService(RUNS, async ({ service, alice }) => {
  const { id } = await service.createSession(alice, "w", {});
  assert.ok(await until(() => /score \d+/u.test(service.sessions.get(id).backlog)));
  assert.ok(Number(/score (\d+)/u.exec(service.sessions.get(id).backlog)[1]) >= 200);
  const [file, ...args] = withNormalScore(["printf", "%s|", "a b", "$HOME", "'"]);
  assert.equal(execFileSync(file, args, { encoding: "utf8" }), "a b|$HOME|'|", "arguments stay as they are");
  assert.match(execFileSync(...[["env"]].map((argv) => withNormalScore(argv)).flatMap(([f, ...rest]) => [f, rest]), { encoding: "utf8", env: { score: "5" } }), /^score=5$/mu, "nor is its environment changed");
}));

test("a terminal still opens when systemd gives it no area, and the log says so", () => withService(REFUSES, async ({ service, alice, calls, warnings }) => {
  const { id } = await service.createSession(alice, "w", {});
  assert.equal(calls().length, 1);
  assert.ok(await until(() => service.sessions.get(id).backlog.includes("args --shell")));
  assert.ok(!service.sessions.get(id).backlog.includes("--own-area"), "it doesn't count what is ended in the server's area");
  assert.equal(service.sessions.get(id).exited, false);
  assert.ok(warnings.some((text) => text.includes("no area of its own")));
}));

test("without a systemd of the person nothing is asked of it", () => withService(RUNS, async ({ service, alice, calls }) => {
  const { id } = await service.createSession(alice, "w", {});
  assert.deepEqual(calls(), []);
  assert.equal(service.sessions.get(id).exited, false);
}, { manager: false }));

test("a program ended for lack of memory is told in its own tab, in the person's language, and the tab goes on", () => withService(RUNS, async ({ service, alice }) => {
  const one = await service.createSession(alice, "w", {});
  const other = await service.createSession(alice, "w", {});
  const session = service.sessions.get(one.id);
  session.process.write("1");
  assert.ok(await until(() => session.backlog.includes("Un programa de este terminal")), session.backlog);
  assert.equal(service.readOutputSnapshot(alice, one.id).endedForMemory, 1);
  session.process.write("2");
  assert.ok(await until(() => session.backlog.includes("Varios programas de este terminal")), session.backlog);
  assert.equal(service.listSessions(alice).find(({ id }) => id === one.id).endedForMemory, 3);
  assert.equal(session.exited, false);
  assert.equal("endedForMemory" in service.readOutputSnapshot(alice, other.id), false, "the other tab says nothing");
}, { language: "es" }));

test("when the shell itself was ended, the tab says why before it says that it ended", () => withService(RUNS, async ({ service, alice }) => {
  const { id } = await service.createSession(alice, "w", {});
  const session = service.sessions.get(id);
  let atExit = null;
  session.exitListeners = new Set([() => { atExit = session.backlog; }]);
  session.process.write("1!");
  assert.ok(await until(() => atExit !== null));
  assert.match(atExit, /A program in this terminal needed more memory/u);
}));

test("Resources names the programs of a tab and calls the rest of it Terminal", () => {
  const cgroup = `/user.slice/user-1000.slice/user@1000.service/app.slice/app-org.appmage.Terminal-${"ab".repeat(16)}.scope`;
  assert.equal(classifyProcess({ uid: 1000, name: "python3", cmd: "python3 train.py", cgroup }).name, "python3");
  for (const cmd of ["/bin/bash -l", "-bash", "/usr/bin/appmage-pty-helper --shell /bin/bash"]) {
    assert.equal(classifyProcess({ uid: 1000, name: "x", cmd, cgroup }).name, "Terminal", cmd);
  }
});

test("the scope's command keeps the program's arguments apart from systemd's", () => {
  const argv = inOwnArea(["helper", "--shell", "$HOME; x"], { unit: "u.scope", description: "d" });
  assert.deepEqual(argv.slice(-3), ["helper", "--shell", "$HOME; x"]);
  assert.ok(argv.includes("--expand-environment=no"));
});

// The real thing, small: needs a person's systemd with the memory controller, and the built helper.
const bus = process.env.XDG_RUNTIME_DIR && fs.existsSync(path.join(process.env.XDG_RUNTIME_DIR, "systemd/private"));
const works = bus && fs.existsSync(REAL_HELPER) && spawnSync("systemd-run", ["--user", "--scope", "--quiet", "--collect", "--property=MemoryMax=80M", "true"]).status === 0;
test("live: the kernel ends the program that reached the limit; the shell, the other tab and this process stay", { skip: works ? false : "no systemd of a person here, or the helper is not built" }, () => withService(null, async ({ service, alice }) => {
  const one = service.sessions.get((await service.createSession(alice, "w", {})).id);
  const other = service.sessions.get((await service.createSession(alice, "w", {})).id);
  one.process.write("python3 -c \"b = b'x' * (400 << 20)\"; echo ended-with-$?\n");
  assert.ok(await until(() => /ended-with-137/u.test(one.backlog), 30_000), one.backlog);
  assert.ok(await until(() => one.backlog.includes("needed more memory than there is")), one.backlog);
  one.process.write("echo still-$((40+2))\n");
  assert.ok(await until(() => one.backlog.includes("still-42")), one.backlog);
  assert.equal(one.exited, false);
  assert.equal(other.exited, false);
  const unit = `app-org.appmage.Terminal-${one.id.replaceAll("-", "")}.scope`;
  assert.equal(execFileSync("systemctl", ["--user", "is-active", unit], { encoding: "utf8" }).trim(), "active");
  await service.closeSession(alice, one.id);
  assert.ok(await until(() => spawnSync("systemctl", ["--user", "is-active", "--quiet", unit]).status !== 0), "the scope is gone with its tab");
}, { overrides: { ptyHelperPath: REAL_HELPER, areaLimits: { MemoryMax: "80M", MemorySwapMax: "0" } } }));
