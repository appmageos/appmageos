import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { testMachines } from "./fixtures/boxSessionServices.js";
import { checkPackageName, packageIndex, searchPackages } from "../src/server/services/machines/boxes/BoxPackages.js";
import { testStore } from "./fixtures/boxTestStore.js";

const store = process.env.APPMAGE_BOX_TEST_STORE;

test("reject host components, service agents and non-literal package expressions", () => {
  for (const name of ["linux-image-generic", "linux-lts", "linux", "grub", "systemd", "dkms", "tailscale", "tinc",
    "netbird", "network-manager", "abc-", "--root", "./hello", "foo/bar", "hello=2", "editor*", "a\nb"]) {
    assert.throws(() => checkPackageName(name));
  }
  for (const name of ["hello", "tree", "libgtk-3-0t64", "7zip"]) checkPackageName(name);
});

async function testDisplay(t) {
  const { createServer } = await import("node:net");
  const { once } = await import("node:events");
  const { randomInt } = await import("node:crypto");
  const display = "wayland-" + randomInt(100000, 999999);
  const socket = createServer(connection => connection.destroy());
  socket.listen("/run/user/" + process.getuid() + "/" + display);
  await once(socket, "listening");
  t.after(() => socket.close());
  return { buildUserEnvironment: () => ({ WAYLAND_DISPLAY: display }) };
}

for (const [profile, name] of [["ubuntu", "hello"], ["arch", "tree"]]) {
  test(profile + " projects only approved native transactions into a stopped Box", { skip: !store, timeout: 360000 }, async t => {
    const runtime = testStore(store);
    const baseDir = await mkdtemp(store + "/box-metadata-");
    const session = await testDisplay(t);
    // This fixture has a Wayland listener but no installed session unit.
    runtime.desktopService = async () => {};
    const startService = () => {
      const manager = testMachines({ getService: () => ({ ...session, boxApps: () => [], hasLiveBoxSession: () => false }) }, { baseDir }).boxManager;
      manager.runtime = runtime;
      return manager;
    };
    let manager = startService();
    let box = profile === "ubuntu" ? { name: profile, profile } : await manager.action("create", { name: "fixture", profile });
    const images = [];
    t.after(async () => {
      if (box.id) await manager.action("delete", { name: box.id });
      await rm(baseDir, { recursive: true, force: true });
      for (const image of images) await assert.rejects(runtime.run(["image", "exists", image]), { code: 1 });
    });
    const change = async operation => {
      const request = { name, profile, operation };
      const key = box.id || box.name;
      const { transaction: plan, box: preview, capacity } = await manager.changePackage(key, request);
      assert.equal(capacity.firstUse, false);
      assert.equal(preview.create, !box.id);
      assert.equal(preview.access.display, profile === "ubuntu");
      assert.equal(plan.display, preview.access.display);
      if (!box.id) assert.equal((await manager.list()).length, 0);
      if (operation === "install") {
        assert.ok(plan.downloadBytes > 0 && plan.installedBytes > 0);
        assert.ok(plan.changes.some(item => item.name === name));
        const controller = new AbortController();
        const before = await manager.find(key);
        const workers = async () => (await runtime.run(["ps", "-aq", "--filter", "label=io.appmage.installer"])).stdout;
        const baseline = await workers();
        await assert.rejects(manager.changePackage(key, { ...request, approved: plan.digest, signal: controller.signal,
          report: phase => { if (phase === "download") controller.abort(); }
        }));
        assert.equal(controller.signal.aborted, true);
        assert.deepEqual(await manager.find(key), before);
        assert.equal(await workers(), baseline);
        if (box.id) assert.equal((await runtime.inspect(box)).running, false);
      }
      t.diagnostic(JSON.stringify({ profile, operation, download: plan.downloadBytes, changed: plan.changes.length }));
      const events = [];
      const result = await manager.changePackage(key, { ...request, approved: plan.digest, report: (...args) => events.push(args) });
      if (operation === "install") {
        assert.deepEqual(events[0], ["download", 0, plan.downloadBytes]);
        assert.deepEqual(events.at(-3), ["download", plan.downloadBytes, plan.downloadBytes]);
      }
      assert.deepEqual(events.slice(-2), [["install"], ["verify"]]);
      box.id = result.id;
      manager = startService();
      const restored = await manager.find(box.id);
      assert.deepEqual(restored.box.packages, result.packages);
      box = { ...box, ...restored.box };
      images.push(restored.box.packageImage);
      return result.packages;
    };
    const packages = await change("install");
    const command = "/usr/bin/" + name;
    assert.ok(packages[name].commands.includes(command));
    const id = await runtime.start(box);
    await runtime.run(["exec", id, command, "--version"]);
    await runtime.run(["exec", id, "test", ...(profile === "ubuntu" ? ["-S"] : ["!", "-e"]), "/tmp/appmage-wayland"]);
    if (profile === "ubuntu") {
      const preview = await manager.changePackage(box.id, { profile, name, operation: "uninstall" });
      assert.ok(preview.transaction.digest);
      assert.equal((await runtime.inspect(box)).running, true);
    } else {
      await assert.rejects(manager.changePackage(box.id, { profile, name, operation: "uninstall" }), /Stop the Box/);
      await runtime.stop(box);
    }
    assert.deepEqual(await change("uninstall"), {});
    const next = await runtime.start(box);
    await runtime.run(["exec", next, "test", "!", "-e", command]);
  });
}

test("package pages preserve Unicode and the last unterminated row", () => {
  const description = "Éditeur de texte · 日本語 📝";
  const row = "example-text-editor\t1.0\teditors\t" + description;
  const [entry] = searchPackages("other\t2\tcore\tOther\n" + row, "日本語");
  assert.equal(entry.name, "example-text-editor");
  assert.equal(entry.description, description);
});

// Run in isolation with node --expose-gc --test --test-name-pattern="retain expired".
test("small package pages do not retain expired index generations", { skip: !globalThis.gc }, async () => {
  const heap = async () => {
    for (let i = 0; i < 4; i++) {
      await new Promise(resolve => setImmediate(resolve));
      globalThis.gc();
    }
    return process.memoryUsage().heapUsed;
  };
  function page(i) {
    const rows = Array.from({ length: 120 }, (_, j) =>
      `example-package-${i}-${j}\t1.2\tcore\tSome long description for package ${j}\n`).join("");
    return searchPackages(Buffer.from(rows.repeat(1000)).toString(), "example");
  }
  const before = await heap();
  const pages = Array.from({ length: 6 }, (_, i) => page(i));
  // Six retained backing strings take over 45 MiB. Allow ample runtime noise.
  assert.ok(await heap() - before < 16 * 1024 ** 2);
  for (const [i, rows] of pages.entries()) assert.equal(rows[119].name, `example-package-${i}-119`);
});

test("package search is literal and exact names survive truncation", () => {
  const text = "libtree\t1.1\tcore\tTree helper\ntree\t2.1\tcore\ttree listing\nlinux\t3\tcore\tkernel\n";
  assert.equal(searchPackages(text, "tree", 1)[0].name, "tree");
  assert.deepEqual(searchPackages(text, ".*"), []);
  assert.equal(searchPackages(text, "").length, 3);
  assert.match(searchPackages(text, "linux")[0].reason, /host/);
});

for (const [profile, name] of [["ubuntu", "hello"], ["arch", "tree"]]) {
  test(profile + " reads the distribution index without starting a user Box", { skip: !store, timeout: 180000 }, async t => {
    const runtime = testStore(store);
    const run = runtime.run.bind(runtime);
    const elapsed = {};
    runtime.run = async (args, ...options) => {
      const phase = args[0] !== "exec" ? "worker" : args.includes("bash") ? "export" : "repository";
      const start = performance.now();
      try { return await run(args, ...options); }
      finally { elapsed[phase] = (elapsed[phase] || 0) + Math.round(performance.now() - start); }
    };
    const catalog = await packageIndex(runtime, profile);
    const searchStart = performance.now();
    const [entry] = searchPackages(catalog, name);
    assert.equal(entry.name, name);
    assert.ok(entry.description);
    assert.ok(entry.version);
    elapsed.search = Math.round(performance.now() - searchStart);
    t.diagnostic(JSON.stringify({ profile, bytes: Buffer.byteLength(catalog), elapsedMs: elapsed, entry }));
  });
}

test("catalog refresh is shared and offline metadata cannot advertise upgrades", async t => {
  const { PackageCatalog } = await import("../src/server/services/machines/boxes/BoxPackages.js");
  const { readdir, utimes } = await import("node:fs/promises");
  const dir = await mkdtemp("/tmp/box-package-cache-");
  t.after(() => rm(dir, { recursive: true, force: true }));
  let count = 0;
  const catalog = new PackageCatalog(null, dir, async () => {
    if (count++) throw new Error("Offline");
    return "hello\t2.0\tdevel\ttest\n";
  });
  const results = await Promise.all([catalog.search("ubuntu", "hello"), catalog.search("ubuntu", "test")]);
  assert.equal(count, 1);
  assert.equal(results[1][0].name, "hello");
  assert.equal((await catalog.search("ubuntu", ["hello"]))[0].version, "2.0");
  await utimes(dir + "/" + (await readdir(dir))[0], 1, 1);
  assert.equal((await catalog.search("ubuntu", "hello"))[0].stale, true);
  assert.deepEqual(await catalog.search("ubuntu", ["hello"]), []);
});

for (const profile of ["ubuntu", "arch"]) {
  test(profile + " native version ordering matches the pinned image", { skip: !store, timeout: 90000 }, async t => {
    const { linuxProfile } = await import("../src/server/services/machines/boxes/LinuxBox.js");
    const { isPackageUpgrade } = await import("../src/server/services/machines/boxes/BoxPackages.js");
    const versions = ["0", "1", "1.0", "1.0.1", "1.0rc1", "1.0a", "1.0.a", "1.0.01",
      "1.0-2", "1.0-02", "1.0-10", "1.0-1.1", "1.0+git", "1.0.001", "1.0..1",
      "1.01", "1.10", "1.9", "1.0~rc1", "0:1.0", "1:0.1-1", "2:0.0-1", "1.0000000000000000000003"];
    if (profile === "ubuntu") versions.push("1.0-1ubuntu2", "1.0-1ubuntu10", "1.0~~", "1.0~", "1.0+dfsg-1");
    else versions.push("1.0_git-1", "1.0pre", "1.0beta", "1.0p", "r42.gabcd-1");
    const command = profile === "ubuntu"
      ? 'if dpkg --compare-versions "$b" gt "$a"; then echo 1; else test "$?" = 1; echo 0; fi'
      : 'v=$(vercmp "$b" "$a"); if test "$v" -gt 0; then echo 1; else echo 0; fi';
    const { stdout } = await testStore(store).run(["run", "--rm", "--network=none", "--pull=never",
      linuxProfile(profile).image, "bash", "-ec", 'for a in "$@"; do for b in "$@"; do ' +
        command + '; done; done', "versions", ...versions]);
    const results = stdout.trim().split("\n");
    assert.equal(results.length, versions.length ** 2);
    let i = 0;
    for (const a of versions) for (const b of versions) {
      assert.equal(isPackageUpgrade(profile, a, b), results[i++] === "1", a + " → " + b);
    }
    t.diagnostic(profile + " comparisons: " + i);
  });
}

// Each installs an inert older version of its package, in the worker.
const olderPackages = {
  ubuntu: { name: "hello", version: "0.1", install: `mkdir -p /tmp/test/DEBIAN
cat >/tmp/test/DEBIAN/control <<'EOF'
Package: hello
Version: 0.1
Architecture: amd64
Maintainer: Test <test@example.invalid>
Description: Upgrade test
EOF
dpkg-deb --build /tmp/test /tmp/old.deb
dpkg -i /tmp/old.deb
rm -r /tmp/test /tmp/old.deb` },
  arch: { name: "tree", version: "0.1-1", install: `mkdir /tmp/test
cd /tmp/test
printf '%s\\n' 'pkgname = tree' 'pkgbase = tree' 'pkgver = 0.1-1' 'pkgdesc = Upgrade test' 'arch = any' 'size = 1' >.PKGINFO
bsdtar -czf /tmp/old.pkg.tar.gz .PKGINFO
pacman -U --noconfirm /tmp/old.pkg.tar.gz` }
};

for (const [profile, { name, version, install }] of Object.entries(olderPackages)) test(profile + " upgrades an older explicit package, clears its App Center update and removes it", {
  skip: !store, timeout: 360000
}, async t => {
  const { default: AppCenterService } = await import("../../system-ui-server/src/server/services/AppCenterService.js");
  const baseDir = await mkdtemp(store + "/upgrade-metadata-");
  const runtime = testStore(store);
  runtime.desktopService = async () => {};
  const manager = testMachines({ getService: () => ({ boxApps: () => [], hasLiveBoxSession: () => false }) },
    { baseDir }).boxManager;
  manager.runtime = runtime;
  const { default: TaskRunnerService } = await import("../../system-ui-server/src/server/services/TaskRunnerService.js");
  const events = [], refreshes = [];
  const finished = Promise.withResolvers();
  const server = {
    io: { emit(event, task) {
      if (event !== "task-progress") return;
      events.push(task);
      if (["completed", "failed", "cancelled"].includes(task.status)) finished.resolve(task);
    } },
    getService: async name => {
      if (name === "TaskRunnerService") return runner;
      if (name === "DesktopAppRegistryService") return { refresh: async ({ provider }) => {
        refreshes.push([provider, manager.installedPackages(provider)[0].version]);
      } };
      return {};
    }
  };
  const runner = new TaskRunnerService(server, { statePath: baseDir + "/tasks.json" });
  await runner.initialize();
  const center = Object.assign(new AppCenterService(server), {
    boxes: async () => manager, commandExists: async () => true, loadCurationPolicy: async () => ({})
  });
  let box;
  t.after(async () => {
    clearTimeout(runner.persistTimer);
    if (box) {
      // This isolated store can contain the seeded package on failure.
      // Release the test runtime even before a transaction has committed.
      await runtime.stop(box, true);
      assert.equal(await runtime.inspect(box), null);
      assert.equal((await runtime.run(["images", "--all", "--filter", "label=io.appmage.packages=" + box.id, "-q"])).stdout.trim(), "");
    }
    await rm(baseDir, { recursive: true, force: true });
  });
  box = await manager.action("create", { profile, name: "upgrade-test" });
  // Seed an inert lower version locally. Only the reviewed repository
  // transaction supplies the executable, through the real worker.
  const packageImage = await runtime.stagePackages(box, async worker => {
    await runtime.run(["exec", worker, "sh", "-ec", install]);
    const { stdout } = await runtime.run(["commit", "--quiet", "--format", "oci",
      "--change", "LABEL io.appmage.packages=" + box.id, "--change", "LABEL io.appmage.profile=" + profile, worker]);
    return stdout.trim().replace(/^sha256:/, "");
  });
  await runtime.replaceStopped({ ...box, packageImage }, runtime);
  await manager.saveBox(await manager.find(box.id), { packageImage,
    packages: { [name]: { version, commands: [], repository: "fixture" } } });
  const provider = center.providers.get(profile);
  const [offer] = await provider.updates();
  assert.equal(offer.id, name + "@" + box.id);
  assert.equal(offer.installedVersion, version);
  const plan = await center.planInstall(profile, offer.id, undefined, undefined, "update");
  const change = plan.transaction.changes.find(entry => entry.name === name);
  assert.equal(change.previous, version);
  const receipt = await center.update(profile, offer.id, { destination: plan.box.id, approved: plan.transaction.digest });
  const done = await finished.promise;
  assert.equal(done.id, receipt.taskId);
  assert.equal(done.status, "completed", done.error);
  assert.equal(done.type, "app-update");
  assert.equal(done.appId, offer.id);
  assert.equal(done.providerId, profile);
  assert.equal(done.progress, 100);
  assert.deepEqual(refreshes, [[profile, change.version]]);
  const download = events.filter(event => event.phase === "download");
  assert.equal(download[0].metadata.downloadedBytes, 0);
  assert.equal(download.at(-1).metadata.downloadedBytes, plan.transaction.downloadBytes);
  assert.ok(events.some(event => event.phase === "install"));
  assert.deepEqual(await center.listUpdates(profile), []);
  clearTimeout(runner.persistTimer);
  await runner.persistTasks();
  const reopened = new TaskRunnerService(server, { statePath: runner.statePath });
  await reopened.initialize();
  assert.equal(reopened.getTask(receipt.taskId).status, "completed");
  const id = await runtime.start(box);
  await runtime.run(["exec", id, "/usr/bin/" + name, "--version"]);
  await runtime.stop(box);
  const removal = { profile, name, operation: "uninstall" };
  const { transaction } = await manager.changePackage(box.id, removal);
  assert.deepEqual((await manager.changePackage(box.id, { ...removal, approved: transaction.digest })).packages, {});
  t.diagnostic([profile, name, version, "to", change.version, "with", plan.transaction.changes.length, "packages"].join(" "));
});

test("distribution updates are strictly newer per Box, including epochs and revisions", async () => {
  const { default: AppCenterService } = await import("../../system-ui-server/src/server/services/AppCenterService.js");
  const { BoxManager } = await import("../src/server/services/machines/boxes/BoxManager.js");
  const boxes = Object.create(BoxManager.prototype);
  const center = Object.assign(Object.create(AppCenterService.prototype), { boxes: async () => boxes });
  for (const [profile, older, candidate, equal, newer] of [
    ["ubuntu", "1:2.0~rc1-1", "1:2.0-1", "1:2.0-01", "1:2.0-1ubuntu1"],
    ["arch", "1:2.0rc1-1", "1:2.0-2", "1:2.0-02", "1:2.0-10"]
  ]) {
    boxes.installedPackages = () => [older, candidate, equal, newer, "2:1.0-1"].map((version, i) =>
      ({ name: "hello", version, boxId: String(i), boxName: "box" + i, commands: [] }));
    boxes.searchPackages = async () => [{ name: "hello", version: candidate }];
    const updates = await center.providers.get(profile).updates();
    assert.deepEqual(updates.map(x => [x.boxId, x.installedVersion, x.version]), [["0", older, candidate]]);
  }
});

test("an update of a package without content of its own doesn't stop an installation", async () => {
  const { packageTransaction } = await import("../src/server/services/machines/boxes/BoxPackages.js");
  const box = { id: "e8a65ca4-30d5-4319-8470-638a686e7203", profile: "arch", isDefault: true };
  const packages = [["base", "2-1", 1500, "core", "a"], ["tree", "3-1", 5, "extra", "b"]];
  const plan = baseSize => packageTransaction({
    inspect: async () => ({ running: false }),
    stagePackages: (_box, op) => op("worker"),
    run: async args => {
      const cmd = args.slice(args.indexOf("worker") + 1);
      if (cmd[0] === "pacman" && cmd[1] === "-Q") return { stdout: "base 1-1\n" };
      if (cmd[0] === "pacman" && cmd[1] === "-Sy") return { stdout: "" };
      if (cmd[0] === "pacman" && cmd.includes("--print")) return { stdout: packages
        .map(([name, version, size, repo, digest]) => [name, version, size, repo, digest.repeat(64)].join(" ")).join("\n") };
      if (cmd[0] === "bsdtar") return { stdout: packages.filter(([, , , repo]) => cmd[2].endsWith("/" + repo + ".db"))
        .map(([name, , , , digest]) => "%FILENAME%\n" + name + "\n\n" + (name === "base" ? baseSize : "%ISIZE%\n100\n\n") +
          "%SHA256SUM%\n" + digest.repeat(64) + "\n").join("\n") };
      assert.fail("unexpected command " + cmd.join(" "));
    }
  }, box, { name: "tree", operation: "install" });
  const { changes, installedBytes } = await plan("%ISIZE%\n0\n\n");
  assert.deepEqual(changes.map(item => [item.name, item.installedBytes]), [["base", 0], ["tree", 100]]);
  assert.equal(installedBytes, 100);
  for (const unknown of ["", "%ISIZE%\n\n\n", "%ISIZE%\n-1\n\n", "%ISIZE%\n1e30\n\n"]) await assert.rejects(plan(unknown), /no valid size for base/);
});

test("review rejects a solver downgrade of the target or any dependency before a download", async () => {
  const { packageTransaction } = await import("../src/server/services/machines/boxes/BoxPackages.js");
  const box = { id: "e8a65ca4-30d5-4319-8470-638a686e7203", profile: "ubuntu", isDefault: true,
    packages: { hello: { version: "2" } } };
  const versions = { hello: "3", dependency: "10" };
  const runtime = {
    inspect: async () => ({ running: false }),
    stagePackages: (_box, op) => op("worker"),
    run: async args => {
      const cmd = args.slice(args.indexOf("worker") + 1);
      if (cmd[0] === "dpkg-query") return { stdout: "installed hello 2\ninstalled dependency 9\n" };
      if (cmd[0] === "apt-get" && cmd.includes("update")) return { stdout: "" };
      if (cmd[0] === "apt-get" && cmd.includes("-s")) return { stdout: Object.entries(versions)
        .map(([name, version]) => "Inst " + name + " (" + version + " Ubuntu [amd64])").join("\n") };
      if (cmd[0] === "apt-cache") return { stdout: Object.entries(versions).map(([name, version]) =>
        "Package: " + name + "\nVersion: " + version +
        "\nArchitecture: amd64\nSize: 5\nInstalled-Size: 10\nSHA256: " + "a".repeat(64)).join("\n\n") };
      assert.fail("unexpected download or mutation");
    }
  };
  const request = { operation: "update", name: "hello" };
  const { digest } = await packageTransaction(runtime, box, request);
  for (const [name, old] of [["hello", "1.99"], ["hello", "02"], ["dependency", "8.99"]]) {
    const previous = versions[name];
    versions[name] = old;
    for (const approved of [undefined, digest]) {
      await assert.rejects(packageTransaction(runtime, box, { ...request, approved }), /downgrade or reinstall/);
    }
    versions[name] = previous;
  }
});

test("changed dependency approval rejects the transaction before application or publication", async () => {
  const { packageTransaction } = await import("../src/server/services/machines/boxes/BoxPackages.js");
  const box = { id: "e8a65ca4-30d5-4319-8470-638a686e7203", profile: "ubuntu" };
  const commands = [];
  let version = "1";
  const runtime = {
    inspect: async () => ({ running: false }),
    stagePackages: (_box, op) => op("worker"),
    run: async args => {
      const cmd = args.slice(args.indexOf("worker") + 1);
      commands.push(cmd);
      if (cmd[0] === "apt-cache") return { stdout: ["hello", "dependency"].map(name =>
        "Package: " + name + "\nVersion: " + (name === "hello" ? 1 : version) +
        "\nArchitecture: amd64\nSize: 5\nInstalled-Size: 10\nSHA256: " + "a".repeat(64)).join("\n\n") };
      return { stdout: cmd.includes("-s") ?
        "Inst hello (1 Ubuntu [amd64])\nInst dependency (" + version + " Ubuntu [amd64])" : "" };
    }
  };
  const request = { name: "hello", operation: "install" };
  const { digest } = await packageTransaction(runtime, box, request);
  version = "2";
  await assert.rejects(packageTransaction(runtime, box, { ...request, approved: digest }), { code: "BOX_PLAN_CHANGED" });
  assert.ok(!commands.some(args => args.includes("-y") || args.includes("commit")));
});

test("desktop exports use a single literal owned binary", async () => {
  const { desktopEntry } = await import("../src/server/services/machines/boxes/BoxPackages.js");
  const parse = row => desktopEntry("[Desktop Entry]\nType=Application\nExec=" + row, "org.calc", ["/usr/bin/calc"]);
  assert.deepEqual(parse("calc %F"), { executable: "/usr/bin/calc", nativeIds: ["org.calc", "calc"] });
  for (const row of ["sh -c calc", "/tmp/calc", "other", "calc %k", "calc\nHidden=true", "calc\nExec=other", "calc\nTerminal=true", "calc\nNoDisplay=true"]) {
    assert.equal(parse(row), undefined);
  }
});

test("a package with several launcher entries opens as the program it is named after", async () => {
  const { inspectDesktop } = await import("../src/server/services/machines/boxes/BoxPackages.js");
  const inspect = async (name, entries) => {
    const files = Object.fromEntries(Object.entries(entries).map(([id, exec]) => ["/usr/share/applications/" + id + ".desktop", "[Desktop Entry]\nType=Application\nExec=" + exec + "\n"]));
    const run = async (...args) => args[0] === "head" ? files[args.at(-1)] : "";
    const found = await inspectDesktop(run, Object.keys(files), ["pad", "pad-tool", "view"].map(command => "/usr/bin/" + command), name);
    return [found.graphical, found.desktop?.nativeIds[0]];
  };
  assert.deepEqual(await inspect("pad", { "org.x.pad-settings": "pad --preferences", "org.x.pad": "pad %U" }), [true, "org.x.pad"]);
  assert.deepEqual(await inspect("pad", { "a": "pad-tool", "org.x.pad": "pad %U" }), [true, "org.x.pad"]);
  assert.deepEqual(await inspect("pad-gtk", { "org.x.view-tool": "view", "org.x.view": "view %f" }), [true, "org.x.view"], "none has the package's name");
  assert.deepEqual(await inspect("pad", { "one": "pad" }), [true, "one"]);
  assert.deepEqual(await inspect("pad", { "one": "sh -c pad", "two": "pad --x" }), [true, undefined], "none can be opened safely");
  assert.deepEqual(await inspect("pad", {}), [undefined, undefined]);
});

test("ubuntu GUI grant is stopped-only and independent of the package image", { skip: !store, timeout: 360000 }, async t => {
  const session = await testDisplay(t);
  const baseDir = await mkdtemp(store + "/box-display-");
  const server = { getService: () => ({ boxApps: () => [], inventoryChanged() {}, ...session }) };
  const manager = testMachines(server, { baseDir }).boxManager;
  const runtime = manager.runtime = testStore(store);
  const profile = "ubuntu";
  const name = "galculator";
  const box = await manager.action("create", { name: "display", profile });
  const change = async operation => {
    const request = { profile, name, operation };
    const { transaction } = await manager.changePackage(box.id, request);
    t.diagnostic(JSON.stringify({ operation, download: transaction.downloadBytes, changes: transaction.changes.length }));
    return manager.changePackage(box.id, { ...request, approved: transaction.digest });
  };
  t.after(async () => {
    await manager.action("stop", { name: box.id });
    if ((await manager.find(box.id)).box.packages?.[name]) await change("uninstall");
    await manager.action("delete", { name: box.id });
    await rm(baseDir, { recursive: true, force: true });
  });
  const { packages } = await change("install");
  assert.equal(packages[name].desktop?.executable, "/usr/bin/galculator");
  const configure = display => manager.action("configure", { name: box.id, display });
  await configure("on");
  const check = async enabled => manager.withRunning(box.id, async target => {
    const run = (...args) => runtime.run(["exec", target.container, "test", ...args]);
    await run("-x", packages[name].desktop.executable);
    await run("!", "-e", "/run/user/1000/bus");
    if (enabled) {
      const { stdout } = await runtime.run(["exec", target.container, "stat", "-c", "%a %u", "/tmp/appmage-runtime"]);
      assert.equal(stdout.trim(), "700 1000");
    }
    await run(...(enabled ? ["-S"] : ["!", "-e"]), "/tmp/appmage-wayland");
  });
  await check(true);
  await assert.rejects(configure("off"), /Stop this Box/);
  await manager.action("stop", { name: box.id });
  await configure("off");
  await check(false);
});

test("missing catalog image points to Machines before creating any worker", async () => {
  const { LinuxBox } = await import("../src/server/services/machines/boxes/LinuxBox.js");
  const runtime = new LinuxBox({ run: async args => {
    assert.deepEqual(args.slice(0, 2), ["image", "exists"]);
    throw Object.assign(new Error("not cached"), { code: 1 });
  } });
  await assert.rejects(runtime.stagePackages({ profile: "ubuntu", catalog: true }), /Machines/);
});

test("CLI worker streams and checks a pinned script before export", { skip: !store || !process.env.APPMAGE_BOX_TEST_BUN, timeout: 180000 }, async t => {
  const { shellArgs } = await import("../src/server/services/machines/boxes/BoxTools.js");
  const baseDir = await mkdtemp(store + "/box-tool-");
  let active;
  const runtime = testStore(store);
  const session = await testDisplay(t);
  const restart = () => {
    const center = { ...session, boxApps: () => [], readState: () => ({ boxTools: active ? { [active.id]: active } : {} }) };
    const boxes = testMachines({ getService: () => center }, { baseDir }).boxManager;
    boxes.runtime = runtime;
    return boxes;
  };
  let manager = restart();
  runtime.bun = process.env.APPMAGE_BOX_TEST_BUN;
  const record = { id: "cowsay", command: "cowsay", integrity: "sha512-8C4H1jdrgNusTQr3Yu4SCm+ZKsAlDFbpa0KS0Z3im8ueag+9pGOf3CrioruvmeaW/A5oqg9L0ar6qeftAh03jw==" };
  const older = { ...record, integrity: "sha512-8Ipzr54Z8zROr/62C8f0PdhQcDusS05gKTS87xxdji8VbWefWly0k8BwGK7+VqamOrkv3eGsCkPtvlHzrhWsCA==" };
  const url = "https://registry.npmjs.org/cowsay/-/cowsay-1.6.0.tgz";
  assert.throws(() => manager.toolArchive(url, 513 * 1024 ** 2), /reserved space/);
  assert.throws(() => manager.toolArchive("https://example.com/tool"), /Untrusted/);
  const box = await manager.action("create", { profile: "ubuntu" });
  t.after(async () => {
    await manager.action("delete", { name: box.id });
    await rm(baseDir, { recursive: true, force: true });
  });
  const trace = [];
  const save = async target => { active = { ...record, ...target }; };
  await assert.rejects(manager.installTool({ ...record, integrity: "sha512-bad" }, url, box.id, save), /integrity mismatch/);
  assert.equal(active, undefined);
  await manager.installTool(older, url.replace("1.6.0", "1.5.0"), box.id, save);
  const staleTab = shellArgs(box, [active]).at(-1) + "/cowsay";
  const run = arg => manager.withRunning(box.id, async target =>
    (await runtime.run(["exec", target.container, staleTab, arg])).stdout);
  assert.match(await run("--version"), /1\.5\.0/);
  const previous = active;
  await assert.rejects(manager.installTool(record, url, box.id, async () => {
    throw new Error("state write failed");
  }, { previous }), /state write failed/);
  assert.match(await run("--version"), /1\.5\.0/);
  // Simulate losing the session after publication but before pruning the old generation.
  manager.finishApp = async () => { throw new Error("interrupted cleanup"); };
  await assert.rejects(manager.installTool(record, url, box.id, save, {
    previous, report: (...event) => trace.push(event)
  }), /interrupted cleanup/);
  manager = restart();
  assert.equal((await manager.find(box.id)).box.appChange.previous, previous.generation);
  assert.ok(trace.at(-3)[1] > 0);
  assert.deepEqual(trace.slice(-2), [["install"], ["verify"]]);
  assert.match(await run("--version"), /1\.6\.0/);
  assert.match(await run("after update"), /after update/);
  assert.equal((await manager.find(box.id)).box.appChange, undefined);
  const oldPath = "/home/ubuntu/.appmage/tools/" + previous.generation;
  await manager.withRunning(box.id, target => runtime.run(["exec", target.container, "test", "!", "-e", oldPath]));
  // Simulate losing the session while the stable link is absent but the provider still owns the tool.
  manager.recoverApp = async () => { throw new Error("interrupted removal"); };
  await assert.rejects(manager.removeTool(active, () => { throw new Error("failed publication"); }), /interrupted removal/);
  manager = restart();
  assert.match(await run("--version"), /1\.6\.0/);
  await manager.removeTool(active, () => { active = undefined; });
  await manager.withRunning(box.id, target => runtime.run(["exec", target.container, "test", "!", "-e", staleTab]));
  t.diagnostic(JSON.stringify(trace));
});

test("CLI worker verifies and reports a wrapper and its pinned Linux executable", {
  skip: !store || !process.env.APPMAGE_BOX_TEST_BUN, timeout: 240000
}, async t => {
  const { CliSource } = await import("../../system-ui-server/src/server/services/app-center/CliSource.js");
  const { shellArgs } = await import("../src/server/services/machines/boxes/BoxTools.js");
  const baseDir = await mkdtemp(store + "/box-native-tool-");
  const session = await testDisplay(t);
  const manager = testMachines({ getService: () => ({ ...session, boxApps: () => [], readState: () => ({ boxTools: active ? { [active.id]: active } : {} }) }) }, { baseDir }).boxManager;
  const runtime = manager.runtime = testStore(store);
  runtime.bun = process.env.APPMAGE_BOX_TEST_BUN;
  const record = { id: "anthropic-claude-code", command: "claude", package: "@anthropic-ai/claude-code", version: "2.1.233",
    integrity: "sha512-WS0ZSsNu2zkQonC+rW7HdByMCkPQ2l+hO1G0LdvWTj40kiYr0qAiSJjCBNRIbi0foBol4IFTCKwLHAN83qxxUQ==" };
  const { url, ...transfer } = await new CliSource({}).archive(record, manager);
  assert.equal(transfer.platform.integrity, "sha512-ubMVvBBlsks5NE0EmucELB2h/XZ64L86JgmMBUWShLgDAkrrzCh1zIf5qX1+SPskXAnMfKBFTMNeaT6UruxRkQ==");
  assert.equal(transfer.downloadBytes, transfer.primaryBytes + transfer.platform.bytes);
  assert.ok(transfer.stagingBytes > transfer.downloadBytes);
  const box = await manager.action("create", { profile: "ubuntu" });
  t.after(async () => {
    await manager.action("delete", { name: box.id });
    await rm(baseDir, { recursive: true, force: true });
  });
  const trace = [];
  let active;
  await manager.installTool(record, url, box.id, target => { active = { ...record, ...target }; },
    { ...transfer, report: (...event) => trace.push(event) });
  assert.deepEqual(trace.at(-3), ["download", transfer.downloadBytes, transfer.downloadBytes]);
  const command = shellArgs(box, [active]).at(-1) + "/claude";
  const version = await manager.withRunning(box.id, target => runtime.run(["exec", target.container, command, "--version"]));
  assert.match(version.stdout, /2\.1\.233/);
  await manager.removeTool(active, () => { active = undefined; });
  t.diagnostic(JSON.stringify(trace));
});

for (const profile of ["ubuntu", "arch", "wine"]) test(profile + " stopped home streams through the encrypted backup worker and restores to staging", { skip: !store || (profile === "wine" && !process.env.APPMAGE_BOX_TEST_WINE), timeout: process.env.APPMAGE_BOX_TEST_LARGE ? 480000 : 180000 }, async t => {
  const { serveBoxBackups, BoxRecovery } = await import("../src/server/services/machines/boxes/BoxBackup.js");
  const { execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  const baseDir = await mkdtemp("/tmp/bx-home-");
  const large = Boolean(process.env.APPMAGE_BOX_TEST_LARGE);
  const wine = profile === "wine";
  const session = wine ? await testDisplay(t) : {};
  const manager = testMachines({ getService: () => ({ ...session, boxApps: () => [], assertDesktopBoxAllowed() {} }) }, { baseDir }).boxManager;
  const runtime = manager.runtime = testStore(store);
  manager.wine.engine = runtime;
  if (wine) {
    // Local recovery fixture has no AppMage display service or platform agent.
    runtime.desktopService = async () => {};
    manager.preflightDesktop = async () => ({});
  }
  const close = await serveBoxBackups(manager, baseDir + "/sessions/" + process.getuid());
  let box, restored;
  t.after(async () => {
    close();
    if (restored) await manager.action("delete", { name: restored.id });
    if (box) await manager.action("delete", { name: box.id });
    await rm(baseDir, { recursive: true, force: true });
  });
  box = await manager.action("create", { profile, name: wine ? profile : "backup", folders: [] });
  await manager.action("start", { name: box.id });
  await runtime.run(["exec", "am-box-" + box.id, "sh", "-c", 'umask 077; printf preserved > "$HOME/test file"']);
  if (large) {
    assert.ok(process.env.APPMAGE_TEST_CLAMD_CONFIG);
    await runtime.run(["exec", "am-box-" + box.id, "sh", "-ec",
      'cd "$HOME"; for i in 1 2 3; do dd if=/dev/zero of=part$i bs=1M count=88 status=none; printf "$i" >> part$i; done; sha256sum part? > sums']);
  }
  await manager.action("stop", { name: box.id });
  const { stderr } = await promisify(execFile)("python3", ["-B", new URL("../../../../../tests/root1/test_storage_backup.py", import.meta.url).pathname,
    "BackupTests.test_android_data_round_trip_to_protected_staging"], {
    env: { ...process.env, APPMAGE_TEST_HOME_EXPORT_ID: box.id, APPMAGE_TEST_HOME_EXPORT_RUN: baseDir, APPMAGE_TEST_RECOVERY_DIR: baseDir + "/recovery" }, timeout: large ? 360000 : 60000
  });
  assert.match(stderr, /OK/);
  const { readFile } = await import("node:fs/promises");
  const boxHomes = JSON.parse(await readFile(baseDir + "/recovery/fixture.json", "utf8"));
  if (large) assert.ok(boxHomes[0].size > 256 * 1024 ** 2);
  const id = "123e4567-e89b-12d3-a456-426614174000";
  const job = { id, type: "storage.backup.restore-stage", status: "completed", metadata: { securityState: "pending-scan", boxHomes } };
  const key = id + "/" + box.id;
  manager.recovery = new BoxRecovery(manager, baseDir + "/recovery", process.getuid());
  const service = manager.machines.appServer.getService;
  manager.machines.appServer.getService = name => name === "RootJobService"
    ? { getTask: () => job, listTasks: () => [job] } : service(name);
  const recoveredName = wine ? profile : "recovered";
  const create = () => manager.action("create", { profile, name: recoveredName, folders: [], restore: key });
  await assert.rejects(create(), /No matching scanned/);
  assert.deepEqual(await manager.recovery.list(), []);
  job.metadata.securityState = "clean";
  assert.equal((await manager.recovery.list())[0].key, key);
  await assert.rejects(manager.recovery.resolve(key, profile === "arch" ? "ubuntu" : "arch"), /No matching scanned/);
  await assert.rejects(manager.action("create", { profile, name: box.name, restore: key }), /already in use/);
  if (wine) {
    await manager.action("delete", { name: box.id });
    box = null;
  }
  try { restored = await create(); }
  catch (error) {
    restored = await manager.find(recoveredName);
    throw error;
  }
  assert.equal(key.endsWith("/" + restored.id), false);
  assert.equal((await runtime.inspect(restored)).running, false);
  await manager.action("start", { name: restored.id });
  if (large) await runtime.run(["exec", "am-box-" + restored.id, "sh", "-ec", 'cd "$HOME"; sha256sum -c sums']);
  const result = await runtime.run(["exec", "am-box-" + restored.id, "sh", "-ec", 'test "$(stat -c %a "$HOME/test file")" = 600; cat "$HOME/test file"; printf modified > "$HOME/test file"' ]);
  assert.equal(result.stdout, "preserved");
  if (wine) return; // Only one Wine Box per user.
  assert.equal((await runtime.inspect(box)).running, false);
  await manager.action("start", { name: box.id });
  const original = await runtime.run(["exec", "am-box-" + box.id, "sh", "-ec", 'cat "$HOME/test file"']);
  assert.equal(original.stdout, "preserved");
});

for (const profile of ["ubuntu", "arch"]) test(profile + " idle stop protects Terminal and background processes", {
  skip: !store, timeout: 120000
}, async t => {
  const { default: Pty } = await import("../../system-ui-server/src/server/services/PtySessionService.js");
  const runtime = testStore(store);
  const baseDir = await mkdtemp(store + "/idle-check-");
  const terminal = Object.assign(Object.create(Pty.prototype), { sessions: new Map(), boxLaunches: new Map() });
  const service = testMachines({ getService: name =>
    name === "PtySessionService" ? terminal : { boxApps: () => [] } }, { baseDir });
  const manager = service.boxManager;
  manager.runtime = runtime;
  const box = await manager.action("create", { profile, name:"idle-test" });
  t.after(async () => {
    await manager.action("delete", { name: box.id });
    await manager.shutdown();
    await rm(baseDir, { recursive:true, force:true });
  });
  const start = () => manager.action("start", { name:box.id });
  const idle = () => manager.checkIdle(box.id, box.name, manager.idleChecks.get(box.id));
  await start();
  const current = await runtime.inspect(box);
  assert.equal(await runtime.isIdle(current.id),true);
  const stale = manager.idleChecks.get(box.id);
  assert.ok(stale);
  await start();
  await manager.checkIdle(box.id, box.name, stale);
  assert.equal((await runtime.inspect(box)).running,true);
  terminal.boxLaunches.set("pending", {box});
  await idle();
  assert.equal((await runtime.inspect(box)).running,true);
  terminal.boxLaunches.clear();
  terminal.sessions.set("detached", {boxId:box.id,exited:false});
  await idle();
  assert.equal((await runtime.inspect(box)).running,true);
  terminal.sessions.get("detached").exited = true;
  await idle();
  assert.equal((await runtime.inspect(box)).running,false);
  assert.equal(manager.idleChecks.size,0);
  assert.equal((await manager.list())[0].status,"stopped");
  await start();
  await runtime.run(["exec", "-d", current.id, "sleep", "120"]);
  await idle();
  assert.equal((await runtime.inspect(box)).running,true);
  assert.equal(manager.idleChecks.size,1);
});

test("cold catalog setup creates only the approved default and publishes the same image to discovery", {
  skip: !store || !process.env.APPMAGE_BOX_TEST_COLD, timeout: 300000
}, async t => {
  const { default: AppCenterService } = await import("../../system-ui-server/src/server/services/AppCenterService.js");
  const root = await mkdtemp(store + "/cold-");
  const runtime = testStore(root);
  // The fixture provides its own Wayland listener instead of the OS unit.
  runtime.desktopService = async () => {};
  const session = await testDisplay(t);
  let theme = "Adwaita:dark";
  const server = { getService: () => ({ ...session, boxApps: () => [], readState: () => ({}),
    nativePreferences: () => ({ GTK_THEME: theme, LANGUAGE: "es", SECRET: "private" }) }) };
  const manager = testMachines(server, { baseDir: root + "/metadata" }).boxManager;
  manager.runtime = runtime;
  const center = Object.assign(Object.create(AppCenterService.prototype), {
    boxes: async () => manager, commandExists: async () => true, loadCurationPolicy: async () => ({})
  });
  t.after(async () => {
    const record = await manager.find("ubuntu");
    if (record) await manager.action("delete", { name: record.id });
    // Layer files belong to subordinate UIDs. Remove only this disposable
    // mkdtemp store from the same rootless namespace that created them.
    await testStore(store).run(["unshare", "rm", "-rf", "--", root]);
  });
  // A saved result can outlive the base. Preview its setup without
  // pulling a runtime or allowing an install against a missing image.
  const preview = await center.planInstall("ubuntu", "hello");
  assert.equal(preview.executable, false);
  assert.equal(preview.transaction, undefined);
  assert.equal(preview.catalogSetup.box.create, true);
  assert.equal(preview.catalogSetup.box.profile, "ubuntu");
  const { catalogSetup, apps } = await center.search("hello", "ubuntu");
  assert.deepEqual(apps, []);
  assert.equal(catalogSetup.box.access.display, true);
  assert.equal((await manager.list()).length, 0);
  assert.equal((await runtime.run(["images", "-q"])).stdout.trim(), "");
  const box = await manager.action("create", { profile: preview.catalogSetup.box.profile });
  assert.equal(box.display, true);
  const result = await center.search("hello", "ubuntu");
  assert.equal(result.catalogSetup, undefined);
  assert.ok(result.apps.some(item => item.id === "hello"));
  const reviewed = await center.planInstall("ubuntu", "hello");
  assert.equal(reviewed.executable, true);
  assert.equal(reviewed.catalogSetup, undefined);
  assert.match(reviewed.transaction.digest, /^[a-f0-9]{64}$/);
  assert.deepEqual(manager.installedPackages("ubuntu"), []);
  for (theme of ["Adwaita:dark", "Adwaita"]) {
    const options = await manager.terminalArgs(box.id);
    const current = await runtime.inspect(box);
    const args = options.slice(1, options.indexOf(current.id) + 1).filter(value => value !== "-it");
    const { stdout } = await runtime.run([...args, "sh", "-ec",
      'test -S "$WAYLAND_DISPLAY"; test ! -e /run/user/1000/bus; test -z "$SECRET"; echo "$GTK_THEME $LANGUAGE"']);
    assert.equal(stdout.trim(), theme + " es");
  }
});

test("expired discovery returns before its shared refresh, while upgrades wait for fresh versions", async t => {
  const { PackageCatalog } = await import("../src/server/services/machines/boxes/BoxPackages.js");
  const { readdir, utimes } = await import("node:fs/promises");
  const dir = await mkdtemp("/tmp/box-refresh-");
  t.after(() => rm(dir, { recursive: true, force: true }));
  let complete, count = 0;
  const catalog = new PackageCatalog(null, dir, async () => {
    if (++count === 1) return "hello\t1.0\tmath\told\n";
    return new Promise(resolve => { complete = resolve; });
  });
  await catalog.search("ubuntu", "hello");
  await utimes(dir + "/" + (await readdir(dir))[0], 1, 1);
  const updates = [], hints = [];
  const browse = q => catalog.search("ubuntu", q, 120, data => hints.push(data), id => updates.push(id));
  const [previous, miss] = await Promise.all([browse("hello"), browse("missing")]);
  assert.equal(previous[0].stale, true);
  assert.equal(previous[0].version, "1.0");
  assert.deepEqual(miss, []);
  assert.deepEqual(hints, [{ stale: true }, { stale: true }]);
  const versions = catalog.search("ubuntu", ["hello"]);
  assert.equal(count, 2);
  assert.deepEqual(updates, []);
  complete("hello\t2.0\tmath\tnew\n");
  assert.equal((await versions)[0].version, "2.0");
  assert.deepEqual(updates, ["ubuntu"]);
  assert.equal((await browse("hello"))[0].stale, false);
  assert.deepEqual([...hints.at(-1).rows], ["hello"]);
  assert.equal(count, 2);
});

test("warm searches respect atomic replacement and deletion of a catalog file", async t => {
  const { PackageCatalog } = await import("../src/server/services/machines/boxes/BoxPackages.js");
  const { readdir, rename, writeFile, utimes } = await import("node:fs/promises");
  const dir = await mkdtemp("/tmp/box-warm-");
  t.after(() => rm(dir, { recursive: true, force: true }));
  let count = 0;
  const row = version => "hello\t" + version + "\tcore\ttest\n";
  const catalog = new PackageCatalog(null, dir, async () => row(++count));
  const version = async () => (await catalog.search("ubuntu", "hello"))[0].version;
  assert.equal(await version(), "1");
  const file = dir + "/" + (await readdir(dir))[0];
  const timestamp = Math.floor(Date.now() / 1000);
  await utimes(file, timestamp, timestamp);
  assert.equal(await version(), "1");
  assert.ok(catalog.snapshots.has("ubuntu"));
  await writeFile(file + ".new", row(3));
  await utimes(file + ".new", timestamp, timestamp);
  await rename(file + ".new", file);
  assert.equal(await version(), "3");
  await rm(file);
  assert.equal(await version(), "2");
  assert.equal(catalog.snapshots.size, 0);
});
