import test from "node:test";
import assert from "node:assert/strict";
import CommandExecutionService from "../src/server/services/CommandExecutionService.js";
import AgentConnectionService from "../src/server/services/AgentConnectionService.js";
import dbus from "../src/server/helpers/dbus.js";

const { DBusError } = dbus;

test("CommandExecutionService: machines.instance.create fallback to IncusProvider", async () => {
  const incusCalls = [];
  const fakeIncus = {
    async createInstance(spec) {
      incusCalls.push(spec);
      return { ok: true };
    }
  };

  const service = new CommandExecutionService({}, { incusProvider: fakeIncus });
  // Mock _runOsCfg to fail so fallback is exercised
  service._runOsCfg = async () => { throw new Error("os-cfg failed: no user runtime"); };
  service._resolveUserUid = async () => 1000;

  const result = await service.executeJob({
    jobId: "job-1",
    operation: "machines.instance.create",
    payload: {
      name: "am-try-vm-test",
      runtimeType: "incus-vm",
      ephemeral: true,
      source: { type: "image", alias: "appmageos-dev" }
    }
  });

  assert.equal(result.ok, true);
  assert.equal(result.status, "created");
  assert.equal(incusCalls.length, 1);
  assert.equal(incusCalls[0].name, "am-try-vm-test");
  assert.equal(incusCalls[0].ephemeral, true);
});

test("CommandExecutionService: machines.instance.start/stop/restart/destroy with IncusProvider fallback", async () => {
  const operations = [];
  const fakeIncus = {
    async startInstance(name) { operations.push(["start", name]); return { ok: true }; },
    async stopInstance(name, force) { operations.push(["stop", name, force]); return { ok: true }; },
    async restartInstance(name) { operations.push(["restart", name]); return { ok: true }; },
    async deleteInstance(name) { operations.push(["delete", name]); return { ok: true }; }
  };

  const service = new CommandExecutionService({}, { incusProvider: fakeIncus });
  service._runOsCfg = async () => { throw new Error("User session offline"); };
  service._resolveUserUid = async () => 1000;

  const startRes = await service.executeJob({
    operation: "machines.instance.start",
    payload: { name: "am-try-test" }
  });
  assert.equal(startRes.status, "started");
  assert.deepEqual(operations[0], ["start", "am-try-test"]);

  const stopRes = await service.executeJob({
    operation: "machines.instance.stop",
    payload: { name: "am-try-test", force: true }
  });
  assert.equal(stopRes.status, "stopped");
  assert.deepEqual(operations[1], ["stop", "am-try-test", true]);

  const restartRes = await service.executeJob({
    operation: "machines.instance.restart",
    payload: { name: "am-try-test" }
  });
  assert.equal(restartRes.status, "restarted");
  assert.deepEqual(operations[2], ["restart", "am-try-test"]);

  const destroyRes = await service.executeJob({
    operation: "machines.instance.destroy",
    payload: { name: "am-try-test" }
  });
  assert.equal(destroyRes.status, "destroyed");
  assert.deepEqual(operations[3], ["delete", "am-try-test"]);
});

test("CommandExecutionService: machines.instance.status reads Incus directly and distinguishes absence", async () => {
  const service = new CommandExecutionService({}, {
    incusProvider: {
      async getInstanceState(name) {
        if (name === "missing") throw new Error("Incus GET /state error: Instance not found");
        return { status: "Running", status_code: 103 };
      }
    }
  });

  const running = await service.executeJob({
    operation: "machines.instance.status", payload: { name: "am-try-running" }
  });
  assert.deepEqual(running.data, {
    name: "am-try-running", exists: true, status: "running", statusCode: 103
  });

  const missing = await service.executeJob({
    operation: "machines.instance.status", payload: { name: "missing" }
  });
  assert.deepEqual(missing.data, {
    name: "missing", exists: false, status: "missing", statusCode: null
  });

  service.incus.getInstanceState = async () => { throw new Error("connect ECONNREFUSED"); };
  await assert.rejects(
    service.executeJob({ operation: "machines.instance.status", payload: { name: "unknown" } }),
    /ECONNREFUSED/
  );
});

test("CommandExecutionService: machines.image.list detects presence of target image", async () => {
  const fakeIncus = {
    async _request(method, path) {
      if (method === "GET" && path.startsWith("/1.0/images")) {
        return [
          {
            fingerprint: "abc12345",
            aliases: [{ name: "appmageos-dev" }, { name: "appmageos" }],
            type: "virtual-machine",
            architecture: "x86_64",
            size: 4294967296,
            properties: { description: "AppMageOS Dev VM" }
          }
        ];
      }
      return [];
    }
  };

  const service = new CommandExecutionService({}, { incusProvider: fakeIncus });

  const result = await service.executeJob({
    operation: "machines.image.list",
    payload: { alias: "appmageos-dev" }
  });

  assert.equal(result.ok, true);
  assert.equal(result.isPresent, true);
  assert.equal(result.images.length, 1);
  assert.equal(result.images[0].aliases[0], "appmageos-dev");

  const missingResult = await service.executeJob({
    operation: "machines.image.list",
    payload: { alias: "non-existent-image" }
  });
  assert.equal(missingResult.isPresent, false);
});

test("CommandExecutionService: machines.image.pull detects already present image", async () => {
  const fakeIncus = {
    async _request(method, path) {
      if (method === "GET" && path.startsWith("/1.0/images")) {
        return [{ aliases: [{ name: "appmageos-dev" }] }];
      }
      return {};
    }
  };

  const service = new CommandExecutionService({}, { incusProvider: fakeIncus });
  const result = await service.executeJob({
    operation: "machines.image.pull",
    payload: { reference: "appmageos-dev", vm: true }
  });

  assert.equal(result.ok, true);
  assert.equal(result.status, "already_present");
});

test("CommandExecutionService: machines.image.pull initiates Incus pull from specified server or URL", async () => {
  let pullRequest = null;
  const fakeIncus = {
    async _request(method, path, body) {
      if (method === "GET") return [];
      if (method === "POST" && path === "/1.0/images") {
        pullRequest = body;
        return { operation: "/1.0/operations/op-123" };
      }
      return {};
    },
    async waitOperation(opId) {
      assert.equal(opId, "/1.0/operations/op-123");
      return { status: "Success" };
    }
  };

  const service = new CommandExecutionService({}, { incusProvider: fakeIncus });

  // 1. Pull with explicit remote server
  const serverResult = await service.executeJob({
    operation: "machines.image.pull",
    payload: { reference: "appmageos-dev", vm: true, server: "https://images.custom.org" }
  });

  assert.equal(serverResult.ok, true);
  assert.equal(serverResult.status, "pulled");
  assert.equal(pullRequest?.source?.server, "https://images.custom.org");
  assert.equal(pullRequest?.source?.alias, "appmageos-dev");

  // 2. Pull with direct URL
  const urlResult = await service.executeJob({
    operation: "machines.image.pull",
    payload: { reference: "appmageos-dev", vm: true, url: "https://os.appmage.online/artifacts/appmageos-dev.tar.xz" }
  });

  assert.equal(urlResult.ok, true);
  assert.equal(urlResult.status, "pulled");
  assert.equal(pullRequest?.source?.type, "url");
  assert.equal(pullRequest?.source?.url, "https://os.appmage.online/artifacts/appmageos-dev.tar.xz");

  // 3. Fallback to ubuntu public image when standard reference is given
  const publicResult = await service.executeJob({
    operation: "machines.image.pull",
    payload: { reference: "ubuntu/24.04", vm: true }
  });
  assert.equal(publicResult.ok, true);
  assert.equal(publicResult.status, "pulled");
  assert.equal(pullRequest?.source?.server, "https://images.linuxcontainers.org");
});

test("CommandExecutionService: system.console.status and system.console.switch-user", { timeout: 15_000 }, async () => {
  const calls = [];
  const fakeRoot = {
    async RemoteSessionSwitchConsoleUser() {
      calls.push("switchConsoleUser");
      return JSON.stringify({ ok: true, message: "Console returned to login screen" });
    },
    async RemoteSessionLogoutConsoleUser() {
      calls.push("logoutConsoleUser");
      return JSON.stringify({ ok: true, message: "Console user logged out" });
    },
    async RemoteSessionLockConsoleUser() {
      calls.push("lockConsole");
      return JSON.stringify({ ok: true, message: "Console lock requested" });
    }
  };

  const service = new CommandExecutionService({}, { fakeRoot });

  const statusRes = await service.executeJob({
    operation: "system.console.status",
    payload: {}
  });
  assert.equal(statusRes.ok, true);
  assert.ok(statusRes.data.consoleState === "login_screen" || statusRes.data.consoleState === "active_desktop");

  const switchRes = await service.executeJob({
    operation: "system.console.switch-user",
    payload: {}
  });
  assert.equal(switchRes.ok, true);
  assert.equal(switchRes.message, "Console returned to login screen");

  const logoutRes = await service.executeJob({
    operation: "system.console.logout",
    payload: {}
  });
  assert.equal(logoutRes.ok, true);

  const lockRes = await service.executeJob({
    operation: "system.console.lock",
    payload: {}
  });
  assert.equal(lockRes.ok, true);

  assert.deepEqual(calls, ["switchConsoleUser", "logoutConsoleUser", "lockConsole"]);
});

test("a refused restart, shutdown or log out reaches the portal as refused, with the reason in words", async () => {
  const methods = { "system.console.switch-user": "RemoteSessionSwitchConsoleUser", "system.console.logout": "RemoteSessionLogoutConsoleUser",
    "system.power.reboot": "RemoteSessionReboot", "system.power.shutdown": "RemoteSessionPoweroff" };
  const reasons = { UnsavedWork: ["UNSAVED_WORK", "Somebody at this computer has unsaved work."],
    UpdateRunning: ["UPDATE_RUNNING", "An update is being installed on this computer."], ShutdownHeld: ["SHUTDOWN_HELD", "A program on this computer has to finish first."] };
  for (const [cmd, method] of Object.entries(methods)) {
    for (const [name, [code, words]] of Object.entries(reasons)) {
      const execution = new CommandExecutionService({}, { fakeRoot: { [method]: async () => { throw new DBusError(`org.appmage.Root1.Error.${name}`, "for the log"); } } });
      const sent = [];
      const agent = Object.assign(Object.create(AgentConnectionService.prototype), {
        ws: { readyState: 1, send: (text) => sent.push(JSON.parse(text)) }, log: { info() {}, warn() {}, error() {} },
        _executeCommand: (operation, payload) => execution.executeJob({ jobId: "j1", operation, payload }),
      });
      await agent._handleFrame({ type: "cmd", commandId: "c1", cmd, payload: {} });
      assert.deepEqual(sent, [{ type: "cmd-result", commandId: "c1", ok: false, error: `${code}: ${words}`, code }], cmd);
    }
  }
});

test("CommandExecutionService: a console or power action that root did not do is a failed job", async () => {
  const methods = { "system.console.switch-user": "RemoteSessionSwitchConsoleUser", "system.console.logout": "RemoteSessionLogoutConsoleUser",
    "system.console.lock": "RemoteSessionLockConsoleUser", "system.power.reboot": "RemoteSessionReboot", "system.power.shutdown": "RemoteSessionPoweroff" };
  for (const [operation, method] of Object.entries(methods)) {
    const run = (answer) => new CommandExecutionService({}, { fakeRoot: { [method]: answer } }).executeJob({ jobId: "j1", operation, payload: {} });
    const failed = { code: "ROOT_CALL_FAILED", message: /^This computer could not [a-z -]+\.$/ };
    await assert.rejects(run(async () => { throw new Error("org.freedesktop.DBus.Python.TypeError: secret detail"); }), failed, `${operation} threw`);
    await assert.rejects(run(async () => JSON.stringify({ ok: false, error: "busy" })), failed, `${operation} refused`);
    assert.equal((await run(async () => JSON.stringify({ ok: true }))).ok, true, operation);
  }
});

test("CommandExecutionService: machines.instance.list lists nobody's VMs for a non-admin with no OS users", async () => {
  const service = new CommandExecutionService({}, { incusProvider: {} });
  const asked = [];
  service._resolveUserUid = async (user) => { asked.push(user); return 1000; };
  service._runOsCfg = async () => JSON.stringify([{ id: "c1", name: "work", runtimeType: "incus-vm", live: {} }]);
  const result = await service.executeJob({ jobId: "job-vm-list", operation: "machines.instance.list", payload: { allowedUsers: [], isAdmin: false } });
  assert.equal(result.ok, true);
  assert.deepEqual(result.data, []);
  assert.deepEqual(asked, [], "no fallback OS user is queried");
});

// cloud-try-compute-pool.md G7: a named owner that doesn't exist on the host is an error, never
// a machine owned by the desktop's own login (the old 1000 fallback).
test("CommandExecutionService: machines.instance.create refuses an explicit owner that does not exist", async () => {
  const created = [];
  const service = new CommandExecutionService({}, { incusProvider: { async createInstance(spec) { created.push(spec); return { ok: true }; } } });
  service._runOsCfg = async () => { throw new Error("os-cfg unavailable"); };
  await assert.rejects(service.executeJob({
    operation: "machines.instance.create",
    payload: { name: "am-try-000000000000", runtimeType: "incus-vm", ownerUser: "no-such-user-appmage-test", source: { type: "image", alias: "ubuntu/24.04" } }
  }), /does not exist/);
  assert.equal(created.length, 0);
  await assert.rejects(service._resolveUserUid("no-such-user-appmage-test", { required: true }), /does not exist/);
  assert.equal(await service._resolveUserUid("no-such-user-appmage-test"), 1000, "unnamed callers keep the old fallback");
});

// cloud-try-compute-pool.md §5.5 / AC 0.11: an AppMageOS release given with a digest is checked
// before import; a mismatch imports nothing.
test("CommandExecutionService: machines.image.pull verifies an AppMageOS image digest before import", async () => {
  const { createHash } = await import("node:crypto");
  const { mkdir, mkdtemp, readdir, stat, symlink, utimes, writeFile, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const path = await import("node:path");
  const dir = await mkdtemp(path.join(tmpdir(), "img-digest-"));
  const disk = Buffer.from("fake qcow2 bytes");
  await writeFile(path.join(dir, "disk.qcow2"), disk);
  await writeFile(path.join(dir, "meta.tar.xz"), "meta");
  const good = createHash("sha256").update(disk).digest("hex");
  const service = new CommandExecutionService({ getService: async () => ({ getPortalUrl: async () => "https://portal.invalid" }) }, { incusProvider: { async _request() { return []; } } });
  try {
    await assert.rejects(service.executeJob({
      operation: "machines.image.pull",
      payload: { reference: "appmageos-0.3.0", vm: true, url: `file://${dir}/disk.qcow2`, metadataUrl: `file://${dir}/meta.tar.xz`, sha256: "0".repeat(64) }
    }), /digest mismatch/);
    // The right digest passes the check (the import itself needs a real Incus, so it fails after).
    await assert.rejects(service.executeJob({
      operation: "machines.image.pull",
      payload: { reference: "appmageos-0.3.0", vm: true, url: `file://${dir}/disk.qcow2`, metadataUrl: `file://${dir}/meta.tar.xz`, sha256: good }
    }), (err) => !/digest mismatch/.test(err.message));
    // A folder somebody else prepared: the download goes into a new private one inside, which is gone afterwards.
    const place = path.join(dir, "images");
    await mkdir(path.join(place, "download-old"), { recursive: true });
    await utimes(path.join(place, "download-old"), 1, 1); // left by a killed download
    await symlink("nowhere", path.join(place, "download-dead"));
    service.imagePlaces = [place];
    const made = [];
    const newFolder = service._newImageFolder.bind(service);
    service._newImageFolder = async () => { const folder = await newFolder(); made.push([folder, (await stat(folder)).mode & 0o777]); return folder; };
    await assert.rejects(service.executeJob({
      operation: "machines.image.pull",
      payload: { reference: "appmageos-0.3.0", vm: true, url: `file://${dir}/none.qcow2`, metadataUrl: `file://${dir}/meta.tar.xz`, sha256: good }
    }));
    assert.equal(made.length, 1);
    assert.equal(path.dirname(made[0][0]), place);
    assert.equal(made[0][1], 0o700);
    assert.deepEqual(await readdir(place), ["download-dead"], "nothing stays after a failed download");
    service.imagePlaces = ["/proc/none"];
    const [one, two] = [await newFolder(), await newFolder()];
    await Promise.all([one, two].map((folder) => rm(folder, { recursive: true })));
    assert.notEqual(one, two, "no name that is known before");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("CommandExecutionService: a job that names its owner resolves it strictly on every lifecycle call (no UID 1000 fallback)", async () => {
  const touched = [];
  const fakeIncus = {
    async startInstance(name) { touched.push(["start", name]); },
    async stopInstance(name) { touched.push(["stop", name]); },
    async restartInstance(name) { touched.push(["restart", name]); },
    async deleteInstance(name) { touched.push(["delete", name]); },
    async updateInstanceConfig(name) { touched.push(["config", name]); },
    async unsetInstanceConfig(name) { touched.push(["unset", name]); }
  };
  const service = new CommandExecutionService({}, { incusProvider: fakeIncus });
  const envs = [];
  service._runOsCfg = async (_args, env) => { envs.push(env); throw new Error("offline"); };
  service._runOsCfgJson = async (_args, env) => { envs.push(env); return []; };
  // `id -u` knows only try-agent (uid 1201).
  const realResolve = service._resolveUserUid.bind(service);
  service._resolveUserUid = async (username, opts) => {
    if (username === "try-agent") return 1201;
    if (opts?.required) return realResolve("no-such-user-for-test-xyz", opts);
    return 1000;
  };
  for (const operation of ["machines.instance.start", "machines.instance.stop", "machines.instance.restart", "machines.instance.destroy", "machines.instance.config"]) {
    await assert.rejects(
      service.executeJob({ operation, payload: { name: "am-try-abc", ownerUser: "gone-user", username: "gone-user", set: { "user.x": "1" } } }),
      /does not exist/, operation);
  }
  assert.deepEqual(touched, [], "nothing ran as anyone else");
  await service.executeJob({ operation: "machines.instance.stop", payload: { name: "am-try-abc", ownerUser: "try-agent" } });
  assert.equal(envs.at(-1).APPMAGE_UID, "1201");
});

test("CommandExecutionService: machines.instance.config sets and clears only inert user.* keys", async () => {
  const calls = [];
  const fakeIncus = {
    async updateInstanceConfig(name, set) { calls.push(["set", name, set]); },
    async unsetInstanceConfig(name, keys) { calls.push(["unset", name, keys]); }
  };
  const service = new CommandExecutionService({}, { incusProvider: fakeIncus });
  service._resolveUserUid = async () => 1201;
  const set = { "user.appmage.provisioning.reference": "r".repeat(43), "user.appmage.provisioning.portal": "https://portal.test" };
  await service.executeJob({ operation: "machines.instance.config", payload: { name: "am-try-abc", ownerUser: "try-agent", set } });
  await service.executeJob({ operation: "machines.instance.config", payload: { name: "am-try-abc", ownerUser: "try-agent", unset: Object.keys(set) } });
  assert.deepEqual(calls, [["set", "am-try-abc", set], ["unset", "am-try-abc", Object.keys(set)]]);
  for (const bad of [{ set: { "security.privileged": "true" } }, { set: { "raw.qemu": "-x" } }, { unset: ["limits.cpu"] }, { set: { "user.x": 5 } }]) {
    await assert.rejects(service.executeJob({ operation: "machines.instance.config", payload: { name: "am-try-abc", ownerUser: "try-agent", ...bad } }), /user\.\*|string/);
  }
  assert.equal(calls.length, 2);
});

test("a person's machines go by the engine's name, never by the name they are shown by; a list that can't be read is an error", async () => {
  const service = new CommandExecutionService({ getService: async () => null }, {});
  service._runOsCfgJson = async (args, { APPMAGE_UID }) => (APPMAGE_UID === "1000" ? [{ name: "box", runtimeName: "am-ann-box" }, { name: "plain" }] : null);
  assert.deepEqual(await service.machinesOf(1000), ["am-ann-box", "plain"]);
  await assert.rejects(service.machinesOf(1001), /could not be read/u);
});

test("removing a machine takes the one with that engine name, not one that is shown by it", async () => {
  const service = new CommandExecutionService({ getService: async () => null }, {});
  const deleted = [];
  service._jobUid = async () => 1000;
  service._runOsCfgJson = async () => [{ id: "c1", name: "box", runtimeName: "am-1" }, { id: "c2", name: "work", runtimeName: "box" }];
  service._runOsCfg = async (args) => { deleted.push(args[3]); };
  await service.executeJob({ operation: "machines.instance.destroy", payload: { name: "box" } });
  assert.deepEqual(deleted, ["c2"]);
});

test("a job without a person runs in this service's own account, also when names can't be looked up", async () => {
  const service = new CommandExecutionService({ getService: async () => null }, {});
  service._resolveUserUid = async () => 4242; // what an unknown name falls back to
  assert.equal(await service._jobUid({ name: "3f0c" }), process.getuid());
  assert.equal(await service._jobUid({ name: "3f0c", ownerUser: null }), process.getuid());
});
