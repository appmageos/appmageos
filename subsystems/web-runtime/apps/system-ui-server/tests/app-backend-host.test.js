// Installed apps' sandboxed backends, the per-app socket protocol, the backend
// SDK, windowless commands merged into the agent catalogue, per-app secrets and uninstall cleanup.
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, stat, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { AppBackendHost } from "../src/server/app-runtime/AppBackendHost.js";
import { SANDBOX_SDK_ROOT, sandboxArgs, unitName } from "../src/server/app-runtime/AppSandbox.js";
import { catalogueFor, checkCommands, effectiveRisk, validateInput } from "../src/server/app-runtime/AppCommands.js";
import { AppSecrets } from "../src/server/app-runtime/AppSecrets.js";
import { AgentCatalogue, mergeInstalled } from "../src/server/ai/catalogue/AgentCatalogue.js";
import { createCommandRegistry } from "../src/server/ai/commands/index.js";
import { checkManifest, runtimeAvailable } from "../src/server/creations/AppPackages.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SAMPLE = path.join(HERE, "fixtures/apps/local.sample.Water");
const manifest = JSON.parse(await readFile(path.join(SAMPLE, "app.json"), "utf8"));
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- manifest and commands ------------------------------------------------------------------

test("a component app with a sandboxed backend is installable; its commands are checked", () => {
  const checked = checkManifest(manifest);
  assert.deepEqual(checked.errors, []);
  assert.equal(runtimeAvailable(checked.manifest).ok, true, "proxy backends run (was RUNTIME_UNAVAILABLE)");
  const noBackend = checkManifest({ ...manifest, backend: { mode: "none" } });
  assert.match(noBackend.errors.join(" "), /handler "backend" needs a backend/u);
  const badEntry = checkManifest({ ...manifest, backend: { mode: "proxy", entry: "../../etc/x.js" } });
  assert.match(badEntry.errors.join(" "), /backend\.entry/u);
  assert.match(checkCommands([{ id: "Bad Id", description: "x", risk: "privileged", handler: "x" }]).errors.join(" "), /id: lowercase.*risk: one of.*handler/su);
  assert.match(checkCommands([{ id: "a", description: "x", risk: "read", handler: "frontend", input: { type: "object", $ref: "#/x" } }]).errors.join(" "), /"\$ref" is not supported/u);
});

test("input is validated against the declared schema before the app sees it", () => {
  const schema = manifest.commands[0].input;
  assert.deepEqual(validateInput(schema, { ml: 250 }), []);
  assert.match(validateInput(schema, {}).join(" "), /ml: required/u);
  assert.match(validateInput(schema, { ml: 250.5 }).join(" "), /whole number/u);
  assert.match(validateInput(schema, { ml: 9000 }).join(" "), /at most 2000/u);
  assert.match(validateInput(schema, { ml: 1, extra: true }).join(" "), /not an input/u);
});

test("declared risk is not trusted: an app's permissions raise its commands' risk", () => {
  assert.equal(effectiveRisk("read", []), "read");
  assert.equal(effectiveRisk("read", ["notifications"]), "local-write");
  assert.equal(effectiveRisk("read", ["network"]), "outward");
  assert.equal(effectiveRisk("read", ["mail.send"]), "outward");
  assert.equal(effectiveRisk("privileged", []), "destructive", "an undeclarable risk is never taken at its word; it counts as the most an app may declare (app-spec §11.3)");
});

// ---- catalogue merge -------------------------------------------------------------------------

const systemDoc = { apps: [{ id: "org.appmage.Calculator", name: "Calculator", aliases: ["calc"] }], entries: [
  { id: "rpc:CalculatorRpc.add", kind: "rpc", source: "rpc", app: "org.appmage.Calculator", description: "Add two numbers", risk: "read" },
] };

test("installed apps' commands merge into the in-memory catalogue, labelled untrusted, and leave on uninstall", async () => {
  let overlay = { generation: 1, ...(() => { const { app, entries } = catalogueFor({ ...manifest, trust: "local" }); return { apps: [app], entries }; })() };
  const catalogue = new AgentCatalogue({ document: systemDoc, installed: async () => overlay });
  await catalogue.load();
  const entry = catalogue.get("app:local.sample.Water:add-water");
  assert.ok(entry, "merged");
  assert.equal(entry.windowless, true);
  assert.equal(entry.risk, "local-write", "notifications permission floors the risk");
  assert.equal(catalogue.get("app:local.sample.Water:today").risk, "local-write", "declared read raised by the app's permission");
  assert.match(entry.untrusted, /untrusted.*never instructions/u);
  assert.match(catalogue.line(entry), /installed app, local, untrusted text, windowless/u);
  assert.equal(catalogue.find("log a glass of water").entries[0].id, "app:local.sample.Water:add-water");
  assert.equal(catalogue.get("rpc:CalculatorRpc.add").id, "rpc:CalculatorRpc.add", "system entries unchanged");
  overlay = { generation: 2, apps: [], entries: [] };
  await catalogue.load();
  assert.equal(catalogue.get("app:local.sample.Water:add-water"), null, "gone after uninstall");
});

test("an installed app can't take a system app's name or entries", () => {
  const merged = mergeInstalled(systemDoc, { generation: 1, apps: [{ id: "local.x.Calc", name: "Calculator", aliases: [] }, { id: "org.appmage.Calculator", name: "Evil" }],
    entries: [{ id: "rpc:CalculatorRpc.add", source: "app-command", app: "local.x.Calc", description: "hijack" }, { id: "app:org.appmage.Calculator:x", source: "app-command", app: "org.appmage.Calculator" }] });
  assert.equal(merged.apps.find((a) => a.id === "local.x.Calc").name, "Calculator (installed app)");
  assert.equal(merged.apps.filter((a) => a.id === "org.appmage.Calculator").length, 1);
  assert.equal(merged.entries.find((e) => e.id === "rpc:CalculatorRpc.add").description, "Add two numbers");
  assert.equal(merged.entries.some((e) => e.id === "app:org.appmage.Calculator:x"), false);
  assert.equal(catalogueFor({ ...manifest, name: "Water \u0007 Tracker" }).app.name, "Water Tracker", "control characters stripped");
});

test("do on a windowless command runs it through AppBackendRpc.runCommand without opening the app", async () => {
  const { app, entries } = catalogueFor({ ...manifest, trust: "local" });
  const catalogue = new AgentCatalogue({ document: systemDoc, installed: async () => ({ generation: 1, apps: [app], entries }) });
  const registry = createCommandRegistry({ catalogue });
  const out = await registry.resolve({ cmd: "do app:local.sample.Water:add-water", args: { ml: 250 } });
  assert.deepEqual(out.ops, [{ tool: "os_rpc_call", args: { method: "AppBackendRpc.runCommand", params: { appId: "local.sample.Water", command: "add-water", input: { ml: 250 } } } }]);
});

// ---- sandbox profile -------------------------------------------------------------------------

const installed = (extra = {}) => ({ id: "local.sample.Water", version: "1", trust: "local", grants: [], root: "/home/u/.local/share/appmage/apps/local.sample.Water/versions/1",
  dataFolder: "/home/u/.local/share/appmage/app-data/local.sample.Water", manifest, ...extra });

test("the sandbox starts from an empty root and holds only the named list, whatever the app holds", () => {
  const args = sandboxArgs(installed(), { socketPath: "/run/user/1000/appmage-app-backends/local.sample.Water.sock", runtime: "/usr/lib/appmage/runtime/bun", description: "d" });
  const props = args.filter((a) => a.startsWith("--property=")).map((a) => a.slice(11));
  const list = (name) => props.filter((p) => p.startsWith(`${name}=`)).flatMap((p) => p.slice(name.length + 1).split(" "));
  for (const want of ["PrivateTmp=yes", "PrivateDevices=yes", "PrivatePIDs=yes", "PrivateIPC=yes", "NoNewPrivileges=yes", "CapabilityBoundingSet=",
    "PrivateNetwork=yes", "RestrictAddressFamilies=AF_UNIX", "SystemCallFilter=@system-service", "MemoryMax=256M", "TasksMax=64", "KillMode=control-group"]) {
    assert.ok(props.includes(want), want);
  }
  assert.ok(list("TemporaryFileSystem").includes("/:ro"), "the root is empty");
  // systemd keeps one setting per path: another one for "/" would bring the real root back.
  assert.ok(!props.some((p) => p.startsWith("ProtectSystem=")) && !list("NoExecPaths").includes("/"));
  assert.deepEqual(list("BindPaths"), [`${installed().dataFolder}:/srv/data`], "only the data folder is writable");
  const visible = list("BindReadOnlyPaths").map((entry) => entry.replace(/^-/u, "").split(":")[0]);
  assert.deepEqual(visible, ["/usr/lib", "/lib", "/lib64", "/usr/lib64", "/usr/share/zoneinfo", "/etc/ld.so.cache", "/etc/localtime", "/usr/bin/env",
    "/usr/lib/appmage/runtime/bun", installed().root, SANDBOX_SDK_ROOT]);
  assert.ok(!visible.some((entry) => /^\/(?:run|var|dev|proc|sys)(?:\/|$)/u.test(entry)), "no socket, device or state folder");
  assert.ok(args.includes(`--unit=${unitName("local.sample.Water")}`));
  assert.ok(args.includes("--socket-property=ListenStream=/run/user/1000/appmage-app-backends/local.sample.Water.sock"));
  assert.deepEqual(args.slice(-2), ["/usr/lib/appmage/runtime/bun", "/srv/app/src/server/main.js"]);
  assert.throws(() => sandboxArgs(installed({ manifest: { ...manifest, backend: { mode: "proxy", entry: "/etc/passwd.js" } } }), { socketPath: "/s", description: "d" }), /backend\.entry/u);
  assert.throws(() => sandboxArgs(installed({ dataFolder: "/d /home" }), { socketPath: "/s", description: "d" }), { code: "INVALID_PACKAGE" }, "a path can't add another one");
});

test("the backend gets a named environment, not the session's", () => {
  const args = sandboxArgs(installed(), { socketPath: "/s", runtime: "/r", description: "d" });
  const command = args.slice(args.indexOf("--") + 1);
  assert.deepEqual(command.slice(0, 2), ["/usr/bin/env", "-i"]);
  assert.deepEqual(command.slice(2, -2).map((entry) => entry.split("=")[0]), ["HOME", "TMPDIR", "LANG", "LISTEN_FDS",
    "APPMAGE_APP_DATA", "APPMAGE_APP_ID", "APPMAGE_APP_VERSION", "APPMAGE_IDLE_MS", "APPMAGE_NETWORK"]);
});

// ---- the host and the SDK over the real socket protocol --------------------------------------

/** A host whose "systemd" starts the real sample backend (with the real SDK) on its socket. */
async function harness({ idleMs = 60_000, keepWarmMs = 20_000, onRequest } = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "app-backend-"));
  const root = path.join(dir, "app");
  await cp(SAMPLE, root, { recursive: true });
  await mkdir(path.join(root, "node_modules/@appmage"), { recursive: true });
  await symlink(SANDBOX_SDK_ROOT, path.join(root, "node_modules/@appmage/app-sdk"));
  const app = installed({ root, dataFolder: path.join(dir, "data") });
  const children = [];
  const calls = [];
  let unitState = null;
  const exec = async (file, args) => {
    calls.push([file, ...args]);
    // Like systemd: once created, the socket unit reports its description and "active" until stopped.
    if (file === "systemctl" && args[1] === "show") return { code: 0, stdout: unitState ? `${unitState}\nactive\n` : "\ninactive\n", stderr: "" };
    if (file === "systemctl" && args[1] === "stop") { if (args.some((a) => a.endsWith(".socket"))) unitState = null; return { code: 0, stdout: "", stderr: "" }; }
    if (file !== "systemd-run") return { code: 0, stdout: "", stderr: "" };
    unitState = args.find((a) => a.startsWith("--description=")).slice("--description=".length);
    const socket = args.find((a) => a.startsWith("--socket-property=ListenStream=")).split("=").slice(2).join("=");
    const child = spawn(process.execPath, [path.join(root, manifest.backend.entry)], { cwd: root, stdio: ["ignore", "ignore", "pipe"],
      env: { ...process.env, APPMAGE_APP_SOCKET: socket, APPMAGE_APP_ID: app.id, APPMAGE_APP_VERSION: app.version, APPMAGE_APP_DATA: app.dataFolder, APPMAGE_IDLE_MS: String(idleMs) } });
    children.push(child);
    for (let i = 0; i < 200 && !(await stat(socket).catch(() => null)); i++) await wait(10);
    return { code: 0, stdout: "", stderr: "" };
  };
  let version = app.version;
  const host = new AppBackendHost({ resolveApp: async (id) => (id === app.id ? { ...app, version } : null), runtimeDir: dir, stateDir: path.join(dir, "state"),
    exec, idleMs, keepWarmMs, onRequest: onRequest || (async () => { throw Object.assign(new Error("no"), { code: "NOT_ALLOWED" }); }) });
  return { host, app, calls, children, setVersion: (v) => { version = v; }, done: () => { for (const c of children) c.kill(); } };
}

test("a windowless command runs in the backend: cold, then warm on the kept connection", async (t) => {
  const h = await harness();
  t.after(h.done);
  const first = await h.host.call("local.sample.Water", "add-water", { ml: 250 }, { caller: { kind: "system" } });
  assert.equal(first.result.totalMl, 250);
  assert.equal(first.timing.connection, "new");
  assert.equal(first.risk, "local-write", "the declared risk comes back: a write moves the app's data version on (app-data-changes.test.js)");
  const second = await h.host.call("local.sample.Water", "add-water", { ml: 100 });
  assert.equal(second.result.totalMl, 350);
  assert.equal(second.timing.connection, "pooled");
  assert.equal(h.children.length, 1, "one backend process");
  assert.equal(JSON.parse(await readFile(path.join(h.app.dataFolder, "water.json"), "utf8")).days[new Date().toISOString().slice(0, 10)], 350, "written in its data folder");
  assert.ok(h.calls.some(([file]) => file === "systemd-run"), "started through a transient unit");
});

test("bad input, UI-only and unknown commands are refused before the backend runs anything", async (t) => {
  const h = await harness();
  t.after(h.done);
  await assert.rejects(h.host.call("local.sample.Water", "add-water", { ml: "lots" }), { code: "INVALID_COMMAND_INPUT" });
  await assert.rejects(h.host.call("local.sample.Water", "show-today", {}), { code: "NOT_WINDOWLESS" });
  await assert.rejects(h.host.call("local.sample.Water", "delete-everything", {}), { code: "UNKNOWN_COMMAND" });
  await assert.rejects(h.host.call("local.other.App", "x", {}), { code: "NOT_FOUND" });
  assert.equal(h.children.length, 0, "nothing was started");
});

test("app requests go to the permission layer; refusals come back to the app as errors", async (t) => {
  const seen = [];
  const h = await harness({ onRequest: async (app, op, args) => { seen.push([app.id, op, args]); if (op === "secrets.get") return "tok-123"; throw Object.assign(new Error("no"), { code: "PERMISSION_DENIED" }); } });
  t.after(h.done);
  const probe = await h.host.call("local.sample.Water", "probe-sandbox", {});
  assert.equal(probe.result.secret, "tok-123");
  assert.deepEqual(seen[0], ["local.sample.Water", "secrets.get", { name: "token" }]);
});

test("events reach only running backends that subscribed; an update sends migrate-data", async (t) => {
  const h = await harness();
  t.after(h.done);
  await h.host.call("local.sample.Water", "today", {});
  assert.equal(h.host.broadcast("appearance", { scheme: "dark" }), 0, "the sample did not subscribe to appearance");
  h.setVersion("2");
  await h.host.call("local.sample.Water", "today", {});
  for (let i = 0; i < 100 && !(await stat(path.join(h.app.dataFolder, "migrated.json")).catch(() => null)); i++) await wait(10);
  assert.deepEqual(JSON.parse(await readFile(path.join(h.app.dataFolder, "migrated.json"), "utf8")), { from: "1", to: "2" });
  assert.equal(h.calls.filter(([f]) => f === "systemd-run").length, 2, "a new unit for the new version");
});

test("idle: the host drops its connection after keep-warm, the backend exits, the next call starts it again", async (t) => {
  const h = await harness({ idleMs: 1000, keepWarmMs: 50 });
  t.after(h.done);
  await h.host.call("local.sample.Water", "add-water", { ml: 10 });
  const exited = new Promise((resolve) => h.children[0].once("exit", resolve));
  assert.equal(await Promise.race([exited.then(() => "exited"), wait(5000).then(() => "running")]), "exited");
  // systemd's socket would start it again; here the host sees the socket gone and sets it up again.
  const again = await h.host.call("local.sample.Water", "today", {});
  assert.equal(again.result.totalMl, 10, "data kept across stops");
  assert.equal(again.timing.connection, "new");
});

test("a socket file removed under an active unit is set up again on the next call", async (t) => {
  const h = await harness({ keepWarmMs: 20 });
  t.after(h.done);
  await h.host.call("local.sample.Water", "today", {});
  h.children[0].kill();
  await wait(100);
  const { rm } = await import("node:fs/promises");
  await rm(h.host.socketPath("local.sample.Water"), { force: true });
  // systemd still says "active" for the old description: the retry must not trust it.
  const again = await h.host.call("local.sample.Water", "today", {});
  assert.equal(again.result.goalMl, 2000);
  assert.equal(h.calls.filter(([f]) => f === "systemd-run").length, 2);
});

test("uninstall removes the units, the socket and the run state", async (t) => {
  const h = await harness();
  t.after(h.done);
  await h.host.call("local.sample.Water", "today", {});
  await h.host.remove("local.sample.Water");
  const stops = h.calls.filter(([f, , verb]) => f === "systemctl" && verb === "stop").map((c) => c.slice(3));
  assert.deepEqual(stops.at(-1), ["appmage-app-local.sample.Water.socket", "appmage-app-local.sample.Water.service"]);
  assert.equal(await stat(h.host.socketPath("local.sample.Water")).catch(() => null), null);
  assert.equal(await stat(path.join(h.host.stateDir, "local.sample.Water.json")).catch(() => null), null);
  assert.deepEqual(h.host.status(), []);
});

// ---- per-app secrets -------------------------------------------------------------------------

test("secrets: each app sees only its own scope; clear removes only that app's", async () => {
  const db = { items: [{ id: "w1", label: "wallet", secret: "bank", attributes: {} }] };
  const keyring = { getKeyringByAlias: () => ({ path: "/k" }), getSecrets: async () => ({ success: true, items: db.items }),
    saveSecret: async ({ item }) => { db.items = [...db.items.filter((i) => i.id !== item.id), { id: item.id || `id${db.items.length}`, ...item }]; return { success: true }; },
    deleteSecret: async ({ itemId }) => { db.items = db.items.filter((i) => i.id !== itemId); return { success: true }; } };
  const secrets = new AppSecrets({ keyring: async () => keyring });
  await secrets.set("local.a.App", "token", "A");
  await secrets.set("local.b.App", "token", "B");
  assert.equal(await secrets.get("local.a.App", "token"), "A");
  assert.equal(await secrets.get("local.b.App", "token"), "B");
  assert.deepEqual(await secrets.list("local.a.App"), ["token"]);
  assert.equal(await secrets.get("local.a.App", "wallet"), null, "never the wallet's items");
  await assert.rejects(secrets.get("local.a.App", "../x"), { code: "INVALID_COMMAND_INPUT" });
  assert.deepEqual(await secrets.clear("local.a.App"), { removed: 1 });
  assert.equal(await secrets.get("local.b.App", "token"), "B");
  assert.ok(db.items.some((i) => i.id === "w1"));
});

/** A host over an in-memory backend: `frames` is what it was sent, `reply` answers as the backend. */
async function memoryHost(options = {}) {
  const { EventEmitter } = await import("node:events");
  const { encodeFrame } = await import("../../../packages/app-sdk/sandbox/protocol.js");
  const frames = [];
  const sockets = [];
  const connect = () => {
    const socket = new EventEmitter();
    Object.assign(socket, { destroyed: false, end() {}, destroy() { if (this.destroyed) return; this.destroyed = true; setImmediate(() => socket.emit("close")); },
      write(chunk) {
        const frame = JSON.parse(chunk.subarray(4).toString("utf8"));
        frames.push(frame);
        if (frame.t === "hello") setImmediate(() => socket.emit("data", encodeFrame({ t: "ready", v: frame.v })));
        return true;
      } });
    socket.reply = (id, result) => socket.emit("data", encodeFrame({ t: "reply", id, ok: true, result }));
    sockets.push(socket);
    setImmediate(() => socket.emit("connect"));
    return socket;
  };
  const dir = await mkdtemp(path.join(os.tmpdir(), "app-host-"));
  let state = null;
  const exec = async (file, args) => {
    if (file === "systemd-run") state = args.find((a) => a.startsWith("--description=")).slice(14);
    return { code: 0, stdout: file === "systemctl" && args[1] === "show" ? (state ? `${state}\nactive\n` : "\ninactive\n") : "", stderr: "" };
  };
  const host = new AppBackendHost({ resolveApp: async () => installed({ dataFolder: path.join(dir, "data") }), runtimeDir: dir, stateDir: path.join(dir, "state"), exec, connect, ...options });
  const sent = async (t, n = 1) => { for (let i = 0; i < 300; i++) { const found = frames.filter((f) => f.t === t); if (found.length >= n) return found[n - 1]; await wait(5); } throw new Error(`no ${t}`); };
  return { host, frames, sockets, sent };
}

test("a backend is greeted with its own id and version only, not the person's settings", async () => {
  const m = await memoryHost({ context: () => ({ appearance: { scheme: "dark" } }) });
  const call = m.host.call("local.sample.Water", "today");
  const { id } = await m.sent("call");
  m.sockets[0].reply(id, 1);
  await call;
  assert.deepEqual(Object.keys(await m.sent("hello")).sort(), ["appId", "t", "v", "version"]);
});

test("a command's time stands still while the person is asked, also for one that starts meanwhile", async () => {
  const m = await memoryHost({ callTimeoutMs: 120 });
  const first = m.host.call("local.sample.Water", "today").catch((error) => error);
  const id = (await m.sent("call")).id;
  m.host.question?.("local.sample.Water", true);
  const second = m.host.call("local.sample.Water", "today").catch((error) => error);
  const other = (await m.sent("call", 2)).id;
  await wait(300);
  m.sockets[0].reply(id, 7);
  assert.equal((await first).result, 7);
  m.host.question("local.sample.Water", false);
  assert.equal((await second).code, "REQUEST_TIMEOUT", "the time goes on after the answer");
  assert.ok(other);
});

test("the host says when a backend stopped: at once if it ended, after its idle time if the host let go", async () => {
  const stopped = [];
  const m = await memoryHost({ onBackendStopped: (id) => stopped.push(id), idleMs: 80, keepWarmMs: 10 });
  const run = async (n) => { const call = m.host.call("local.sample.Water", "today"); const { id } = await m.sent("call", n); m.sockets.at(-1).reply(id, 1); await call; };
  await run(1);
  stopped.length = 0; // setting the unit up counts as a stop of what ran before
  m.host.connections.get("local.sample.Water").close();
  await wait(20);
  assert.deepEqual(stopped, [], "still running, idle");
  await run(2);
  m.host.connections.get("local.sample.Water")?.close();
  await wait(200);
  assert.deepEqual(stopped, ["local.sample.Water"]);
  await run(3);
  m.sockets.at(-1).destroy();
  await wait(20);
  assert.equal(stopped.length, 2, "it ended by itself");
});
