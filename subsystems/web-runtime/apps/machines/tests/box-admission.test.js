import test from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { admitBox, checkBoxCapacity } from "../src/server/services/machines/boxes/BoxAdmission.js";

const disk = { role: "root", volume: "a", required: 6, available: 10 };
const plan = { physical: 20, minimum: 20, additional: 8, available: 8, disks: [disk] };

test("capacity checks distinguish permanent, busy and unknown memory", () => {
  assert.equal(admitBox(plan).minimum, 20);
  assert.throws(() => admitBox({ ...plan, physical: 19 }), { code: "BOX_MIN_RAM", retryable: false });
  assert.throws(() => admitBox({ ...plan, reserved: 1 }), { code: "BOX_RAM_BUSY", shortfall: 1 });
  for (const value of [-1, undefined, NaN, Infinity]) {
    assert.throws(() => admitBox({ ...plan, additional: value }), { code: "BOX_CAPACITY_UNKNOWN" });
  }
});

test("combine peak allocations only on the same filesystem and reject a full scratch mount", () => {
  const scratch = { ...disk, role: "scratch" };
  assert.throws(() => admitBox({ ...plan, disks: [disk, scratch] }), { code: "BOX_DISK_FULL", shortfall: 2 });
  scratch.volume = "b";
  assert.equal(admitBox({ ...plan, disks: [disk, scratch] }).volumes.length, 2);
  scratch.available = 0;
  assert.throws(() => admitBox({ ...plan, disks: [disk, scratch] }), { resource: "scratch" });
});

test("read the actual Linux memory and backing filesystem counters", { skip: !existsSync("/run/appmage-box-capacity.sock") && "needs the capacity service of AppMageOS" }, async () => {
  const result = await checkBoxCapacity({ minimum: 1, additional: 1, paths: [{ path: "/tmp", role: "scratch", required: 1 }] });
  assert.ok(result.volumes[0].available > 0);
});

test("Android and Wine require usable platform facts and budget cold runtime staging separately", async () => {
  const { desktopPlan } = await import("../src/server/services/machines/boxes/BoxAdmission.js");
  const options = { cache: "/cache", data: "/data", download: 400, arch: "x64" };
  const platform = { static: { capabilities: {
    "desktop.drm": { usable: true }, "isolation.userNamespaces": { usable: true }
  } } };
  assert.throws(() => desktopPlan("android", platform, options), /binder/);
  assert.throws(() => desktopPlan("wine", null, options), /userNamespaces/);
  platform.static.capabilities["workloads.binder"] = { usable: true };
  for (const profile of ["wine", "android"]) {
    const warm = desktopPlan(profile, platform, options);
    const cold = desktopPlan(profile, platform, { ...options, firstUse: true });
    assert.equal(cold.paths.length, warm.paths.length + 1);
    assert.equal(warm.paths[0].required, 400);
    assert.equal(warm.paths[0].path, options.data);
    assert.equal(desktopPlan(profile, platform, { ...options, download: undefined }).installerBytes, 0);
    assert.ok(desktopPlan(profile, platform, { ...options, download: null }).installerBytes > 0);
    assert.throws(() => desktopPlan(profile, platform, { ...options, download: -1 }));
    assert.throws(() => desktopPlan(profile, platform, { ...options, arch: "arm64" }));
  }
});

test("concurrent work cannot reserve the last RAM or disk twice, including nested setup", async () => {
  const { CapacityReservations } = await import("../src/server/services/machines/boxes/BoxAdmission.js");
  const budget = new CapacityReservations();
  let finish;
  const gate = new Promise(resolve => { finish = resolve; });
  const held = budget.run(async () => {
    budget.check(plan);
    await gate;
    await budget.run(async () => budget.check(plan));
    throw new Error("setup failed");
  });
  try {
    assert.throws(() => budget.check(plan), { code: "BOX_RAM_BUSY" });
    const roomy = { ...plan, available: 20 };
    await budget.run(async () => {
      assert.throws(() => budget.check(roomy), { code: "BOX_DISK_FULL", shortfall: 2 });
      budget.check({ ...roomy, disks: [{ ...disk, volume: "other" }] });
    });
  } finally {
    finish();
    await assert.rejects(held, /setup failed/);
  }
  assert.deepEqual(budget.check(plan), admitBox(plan));
});

test("separate session clients share the device budget and release on failure", async t => {
  const { mkdtemp, rm, writeFile } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { capacityServer } = await import("../src/server/services/machines/boxes/BoxCapacityServer.js");
  const { DeviceReservations } = await import("../src/server/services/machines/boxes/BoxCapacityClient.js");
  const dir = await mkdtemp(tmpdir() + "/box-capacity-");
  const path = dir + "/socket";
  await writeFile(path + ".lock", "");
  const service = capacityServer({ idleMs: 200 });
  await new Promise(resolve => service.listen(path, resolve));
  t.after(async () => {
    if (service.listening) service.close();
    await rm(dir, { recursive: true, force: true });
  });
  const alice = new DeviceReservations(path);
  const bob = new DeviceReservations(path);
  const request = { ...plan, disks: [{ ...disk, volume: "21" }] };
  const diskOnly = { ...request, additional: 0 };
  const expected = admitBox(request);
  assert.deepEqual(await alice.check(request), expected);
  await assert.rejects(alice.run(async () => {
    assert.deepEqual(await alice.check(request), expected);
    await alice.run(async () => assert.deepEqual(await alice.check(request), expected));
    await assert.rejects(bob.check(request), { code: "BOX_RAM_BUSY", shortfall: 8 });
    await bob.run(async () => {
      await assert.rejects(bob.check(diskOnly), { code: "BOX_DISK_FULL", shortfall: 2 });
      await bob.check({ ...diskOnly, disks: [{ ...disk, volume: "22" }] });
    });
    throw Error("failed installer");
  }), /failed installer/);
  assert.deepEqual(await bob.check(request), expected);
  await assert.rejects(bob.check({ ...request, available: null }), { code: "BOX_CAPACITY_UNKNOWN" });
  const offline = new DeviceReservations(dir + "/absent");
  await assert.rejects(offline.check(request), { code: "BOX_CAPACITY_UNKNOWN" });
  assert.equal(await offline.run(() => "cleanup"), "cleanup");
  const { once } = await import("node:events");
  if (service.listening) await once(service, "close");
  assert.equal(service.listening, false);
});

test("socket activation serializes simultaneous claims and a lost session frees its budget", {
  skip: process.platform !== "linux" || !process.env.APPMAGE_TEST_CAPACITY_SOCKET, timeout: 15000
}, async t => {
  const { spawn } = await import("node:child_process");
  const { once } = await import("node:events");
  const { createConnection } = await import("node:net");
  const { mkdtemp, rm, writeFile } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { fileURLToPath } = await import("node:url");
  const { DeviceReservations } = await import("../src/server/services/machines/boxes/BoxCapacityClient.js");
  const dir = await mkdtemp(tmpdir() + "/box-activate-");
  const path = dir + "/socket";
  await writeFile(path + ".lock", "");
  const server = fileURLToPath(new URL("../src/server/services/machines/boxes/BoxCapacityServer.js", import.meta.url));
  const child = spawn("systemd-socket-activate", ["-l", path, "bun", server], { stdio: ["ignore", "ignore", "pipe"] });
  const exited = once(child, "exit");
  t.after(async () => {
    child.kill();
    await exited;
    await rm(dir, { recursive: true, force: true });
  });
  await Promise.race([once(child.stderr, "data"), exited]);
  const request = { ...plan, disks: [{ ...disk, volume: "21" }] };
  const client = new DeviceReservations(path);
  const lost = createConnection(path);
  t.after(() => lost.destroy());
  lost.write(JSON.stringify({ plan: request, reserve: true }) + "\n");
  assert.deepEqual(JSON.parse(String((await once(lost, "data"))[0])).result, admitBox(request));
  await assert.rejects(client.check(request), { code: "BOX_RAM_BUSY" });
  lost.destroy();
  const { setTimeout: delay } = await import("node:timers/promises");
  for (let n = 0; ; n++) {
    try { await client.check(request); break; }
    catch (error) {
      if (error.code !== "BOX_RAM_BUSY" || n >= 50) throw error;
      await delay(10);
    }
  }
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  let attempts = 0;
  const results = await Promise.allSettled(Array.from({ length: 12 }, () => client.run(async () => {
    try { await client.check(request); }
    finally { if (++attempts === 12) release(); }
    await gate;
  })));
  assert.equal(results.filter(r => r.status === "fulfilled").length, 1);
  assert.equal(results.filter(r => r.reason?.code === "BOX_RAM_BUSY").length, 11);
  // Match the service's startup barrier. A killed worker must not allow a
  // second ledger to admit work against a still-running installation.
  const guard = async () => {
    const lock = spawn("/usr/bin/flock", ["--exclusive", "--nonblock", path + ".lock", "/usr/bin/true"]);
    return (await once(lock, "exit"))[0];
  };
  assert.equal(await guard(), 0);
  await client.run(async () => {
    await Promise.all([client.check(request), client.check(request)]);
    assert.equal(await guard(), 1);
    child.kill("SIGKILL");
    await exited;
    await assert.rejects(client.check(request), { code: "BOX_CAPACITY_UNKNOWN" });
    assert.equal(await guard(), 1);
  });
  assert.equal(await guard(), 0);
});

test("finite ancestor memory is shared only by members and malformed counters fail closed", async t => {
  const { memoryScopes, CapacityReservations } = await import("../src/server/services/machines/boxes/BoxAdmission.js");
  const { mkdtemp, mkdir, writeFile, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const dir = await mkdtemp(tmpdir() + "/box-limits-");
  t.after(() => rm(dir, { recursive: true, force: true }));
  const membership = dir + "/membership";
  await mkdir(dir + "/sessions/child", { recursive: true });
  await writeFile(membership, "0::/sessions/child\n");
  await writeFile(dir + "/sessions/memory.max", "20\n");
  await writeFile(dir + "/sessions/memory.current", "12\n");
  await writeFile(dir + "/sessions/child/memory.max", "max\n");
  const scopes = await memoryScopes(dir, membership);
  assert.equal(scopes.length, 1);
  const scoped = { ...plan, scopes, available: 80 };
  const ledger = new CapacityReservations();
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const first = ledger.run(async () => {
    ledger.check(scoped);
    await gate;
    ledger.check(scoped);
  });
  const sibling = { ...scoped, disks: [{ ...disk, volume: "b" }] };
  try {
    assert.throws(() => ledger.check(sibling), { code: "BOX_RAM_BUSY", resource: "session memory", shortfall: 8 });
    ledger.check({ ...sibling, scopes: [{ ...scopes[0], id: "different" }] });
  } finally {
    release();
    await first;
  }
  await writeFile(dir + "/sessions/child/memory.max", "7\n");
  await writeFile(dir + "/sessions/child/memory.current", "0\n");
  const capped = await memoryScopes(dir, membership);
  assert.throws(() => ledger.check({ ...scoped, scopes: capped }), { code: "BOX_RAM_LIMIT", shortfall: 1 });
  await writeFile(dir + "/sessions/child/memory.current", "unknown");
  await assert.rejects(memoryScopes(dir, membership), { code: "BOX_CAPACITY_UNKNOWN" });
  await writeFile(membership, "0::/../other\n");
  await assert.rejects(memoryScopes(dir, membership), { code: "BOX_CAPACITY_UNKNOWN" });
});

test("subvolume and bind mount reservations share a filesystem budget across namespaces", async () => {
  const { mountVolume } = await import("../src/server/services/machines/boxes/BoxAdmission.js");
  const table = [
    "61 51 0:47 / /var rw - btrfs /dev/vda4 rw",
    "68 51 0:47 /home /home rw - btrfs /dev/vda4 rw",
    "71 51 0:50 / /var/tmp rw - tmpfs tmpfs rw",
    "72 51 7:47 / /other rw - btrfs /dev/loop47 rw"
  ].join("\n");
  const on = id => mountVolume("pos:\t0\nmnt_id:\t" + id + "\nino:\t40\n", table);
  assert.equal(on(61), on(68));
  assert.notEqual(on(61), on(71));
  assert.notEqual(on(61), on(72));
  assert.match(on(61), /^[0-9]{1,20}$/);
  assert.throws(() => on(6), { code: "BOX_CAPACITY_UNKNOWN" });
  assert.throws(() => mountVolume("", table), { code: "BOX_CAPACITY_UNKNOWN" });
  const diskAt = id => ({ ...disk, volume: on(id) });
  assert.throws(() => admitBox({ ...plan, disks: [diskAt(61), diskAt(68)] }), { code: "BOX_DISK_FULL", shortfall: 2 });
  assert.equal(admitBox({ ...plan, disks: [diskAt(61), diskAt(71)] }).volumes.length, 2);
});

test("cold and warm Box plans enforce every memory and disk threshold at byte precision", async () => {
  const { desktopPlan } = await import("../src/server/services/machines/boxes/BoxAdmission.js");
  const platform = { static: { capabilities: Object.fromEntries(
    ["workloads.binder", "desktop.drm", "isolation.userNamespaces"].map(id => [id, { usable: true }])) } };
  const { linuxProfiles } = await import("../src/server/services/machines/boxes/LinuxBox.js");
  const { containerPlan } = await import("../src/server/services/machines/boxes/BoxAdmission.js");
  const { wineProfile } = await import("../src/server/services/machines/boxes/WineBox.js");
  const resume = { data: "/data", arch: "x64", resume: true };
  const frozen = desktopPlan("android", platform, resume);
  assert.equal(frozen.minimum, 3584 * 1024 ** 2);
  assert.equal(frozen.additional, 256 * 1024 ** 2);
  assert.deepEqual(frozen.paths.map(p => p.required), [64 * 1024 ** 2, 1024 ** 3]);
  for (const extra of [{ download: null }, { firstUse: true }, { storage: [] }]) {
    assert.throws(() => desktopPlan("android", platform, { ...resume, ...extra }), { code: "BOX_CAPACITY_UNKNOWN" });
  }
  assert.throws(() => desktopPlan("wine", platform, resume), { code: "BOX_CAPACITY_UNKNOWN" });
  const plans = [frozen];
  for (const firstUse of [true, false]) {
    for (const profile of Object.values(linuxProfiles)) {
      const plan = containerPlan(profile, "/graph", "/scratch", firstUse, 42);
      assert.equal(plan.paths[1].required, firstUse ? profile.disk : 0);
      assert.equal(plan.paths[0].required, (firstUse ? profile.disk : 64 * 1024 ** 2) + 42);
      plans.push(plan);
    }
    const options = { data: "/data", download: null, arch: "x64", firstUse };
    plans.push(desktopPlan("android", platform, options));
    const { paths } = containerPlan(wineProfile, "/graph", "/scratch", firstUse);
    plans.push(desktopPlan("wine", platform, { ...options, storage: paths }));
  }
  assert.throws(() => containerPlan(linuxProfiles.arch, "/graph", "/scratch", true, -1), { code: "BOX_CAPACITY_UNKNOWN" });
  for (const { paths, minimum, additional } of plans) {
    const disks = paths.map(({ role, required }, i) => ({ role, required, volume: String(i), available: required }));
    const exact = { minimum, physical: minimum, available: additional, additional, disks };
    assert.equal(admitBox(exact).volumes.length, disks.length);
    for (const [key, code] of [["physical", "BOX_MIN_RAM"], ["available", "BOX_RAM_BUSY"]]) {
      assert.throws(() => admitBox({ ...exact, [key]: exact[key] - 1 }), { code, shortfall: 1 });
      assert.doesNotThrow(() => admitBox({ ...exact, [key]: exact[key] + 1 }));
    }
    for (const entry of disks) {
      if (!entry.required) continue;
      entry.available--;
      assert.throws(() => admitBox(exact), { code: "BOX_DISK_FULL", shortfall: 1, resource: entry.role });
      entry.available += 2;
      assert.doesNotThrow(() => admitBox(exact));
      entry.available--;
    }
  }
});

test("stopped Wine uses desktop capacity before any start, running Wine reuses its reservation", async () => {
  const { WineBox, wineProfile } = await import("../src/server/services/machines/boxes/WineBox.js");
  const { LinuxBox } = await import("../src/server/services/machines/boxes/LinuxBox.js");
  const runtime = new LinuxBox({
    run: () => assert.fail("unexpected Podman command"),
    desktopService: (_, action) => assert.equal(action, "ensure")
  });
  let running = false;
  runtime.inspect = async () => ({ running, id: "existing" });
  runtime.checkRunning = async () => {}; // box-network-guard.test.js
  const storage = [{ role: "graph" }];
  runtime.resourcePlan = async (profile, creating) => {
    assert.equal(profile, wineProfile);
    assert.equal(creating, false);
    return { paths: storage };
  };
  let checks = 0;
  const wine = new WineBox({ runtime,
    machines: { appServer: { getService: () => ({ assertDesktopBoxAllowed() {} }) } },
    preflightDesktop(profile, options) {
      checks++;
      assert.equal(profile, "wine");
      assert.equal(options.storage, storage);
      assert.equal(options.firstUse, false);
      throw Object.assign(new Error("memory busy"), { code: "BOX_RAM_BUSY" });
    }
  });
  const target = { profile: "wine" };
  await assert.rejects(wine.start(target), { code: "BOX_RAM_BUSY" });
  running = true;
  assert.equal(await wine.start(target), "existing");
  assert.equal(checks, 1);
});

test("cold Android rechecks capacity before guest files or control calls and skips it on reuse", async t => {
  const { AndroidBox } = await import("../src/server/services/machines/boxes/AndroidBox.js");
  const { mkdtemp, writeFile, rm, access } = await import("node:fs/promises");
  const dir = await mkdtemp("/tmp/android-admission-");
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(dir + "/wayland-0", "");
  const env = { XDG_RUNTIME_DIR: dir, XDG_DATA_HOME: dir };
  const service = { identity: { requireCurrentUser: () => ({}) }, buildUserEnvironment: () => env };
  const android = new AndroidBox({ machines: {} });
  let checks = 0;
  android.capacity = async options => {
    checks++;
    assert.deepEqual(options, { variant: "vanilla", data: dir });
    throw Object.assign(new Error("disk full"), { code: "BOX_DISK_FULL" });
  };
  const start = () => android.ensureSession(service, () => assert.fail("unexpected control"), null, { variant: "vanilla" }, false);
  android.status = async () => ({ stdout: "Session: STOPPED" });
  await assert.rejects(start(), { code: "BOX_DISK_FULL" });
  await assert.rejects(access(dir + "/waydroid"), { code: "ENOENT" });
  android.status = async () => ({ stdout: "Session: RUNNING" });
  android.waitForSession = async () => { throw new Error("reused existing session"); };
  await assert.rejects(start(), /reused existing session/);
  assert.equal(checks, 1);
});
