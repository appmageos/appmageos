import test from "node:test";
import assert from "node:assert/strict";
import { testStore } from "./fixtures/boxTestStore.js";
import { randomInt, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import path from "node:path";
import { BoxManager } from "../src/server/services/machines/boxes/BoxManager.js";
import { winePrefix } from "../src/server/services/machines/boxes/WineBox.js";
import { folderGrants, projectGrant, windowsDocument } from "../src/server/services/machines/boxes/BoxProject.js";

const store = process.env.APPMAGE_BOX_TEST_STORE;

// Opt in with a disposable rootless Podman store containing the current Wine
// image. Never connect to the person's desktop or build an image in this test.
test("Wine project drive is read-only, revocable and independent of the private prefix", {
  skip: !store, timeout: 240000
}, async t => {
  const runtime = testStore(store);
  const display = "wayland-" + randomInt(100000, 999999);
  const socket = createServer(connection => connection.destroy());
  socket.listen("/run/user/" + process.getuid() + "/" + display);
  await once(socket, "listening");
  t.after(() => socket.close());
  const dataRoot = await mkdtemp(path.join(store, "project-test-"));
  t.after(() => rm(dataRoot, { recursive: true, force: true }));
  const projectRoot = path.join(dataRoot, "example");
  const document = path.join(projectRoot, "Example document.txt");
  await mkdir(projectRoot);
  await writeFile(document, "private fixture");
  const downloads = path.join(dataRoot, "Downloads");
  await mkdir(downloads);
  await writeFile(path.join(downloads, "sample.txt"), "folder fixture");
  const services = {
    FileManagerService: { refreshUserDirectories: () => ({ home: dataRoot, desktop: path.join(dataRoot, "Desktop"), downloads }) },
    OSProcessService: { buildUserEnvironment: () => ({ WAYLAND_DISPLAY: display }) },
    AppCenterService: { assertDesktopBoxAllowed() {} },
    PlatformCapabilityService: { getState: () => ({ static: { capabilities: {
      "isolation.userNamespaces": { usable: true }, "desktop.drm": { usable: true }
    } } }) },
    ProjectWorkspaceService: { store: { dataRoot }, listWorkspaces: () => ({
      projects: [{ id: "example", kind: "managed", projectRoot }]
    }) }
  };
  const appServer = { getService: name => services[name] };
  const manager = new BoxManager({ appServer }, runtime);
  const wine = manager.wine;
  assert.equal(await wine.hasImage(), true, "Prepare the Wine image in the disposable store first");
  const box = { id: randomUUID(), profile: "wine", shares: await folderGrants(appServer, [{ id: "Downloads", mode: "ro" }]), grant: await projectGrant(appServer, "example") };
  // This fixture supplies its own display and has no host session unit.
  // The isolated D-Bus bridge is exercised separately by box-session.
  runtime.desktopService = async (_, action) => {
    if (action === "stop") await rm("/run/user/" + process.getuid() + "/appmage-box-" + box.id,
      { recursive: true, force: true });
  };
  const installationId = randomUUID();
  const prefix = winePrefix(installationId);
  t.after(() => wine.stop(box, true));
  await wine.create(box);
  box.container = await wine.start(box);
  assert.equal(await runtime.isIdle(box.container), true);
  const run = (...args) => wine.execute(box, prefix, args);
  await run("mkdir", "-p", prefix);
  await run("wineboot", "-u");
  await run("wineserver", "-w");
  await wine.mapDrives(box, prefix);
  assert.equal((await run("wine", "cmd", "/c", "type", "F:\\Downloads\\sample.txt")).stdout.trim(), "folder fixture");
  await assert.rejects(run("touch", "/files/Downloads/sample.txt"), /Read-only file system/);
  const mapped = await windowsDocument(box.grant, document);
  assert.equal(mapped, "P:\\Example document.txt");
  assert.equal((await run("wine", "cmd", "/c", "type", mapped)).stdout.trim(), "private fixture");
  await run("wineserver", "-w");
  const guest = prefix + "/dosdevices/p:/Example document.txt";
  assert.equal((await run("cat", guest)).stdout, "private fixture");
  await assert.rejects(run("touch", guest), /Read-only file system/);
  await assert.rejects(runtime.replaceStopped(box, wine), /Stop this Box/);
  await wine.stop(box);
  box.network = false;
  box.grant = null;
  box.shares = [];
  await runtime.replaceStopped(box, wine);
  box.container = await wine.start(box);
  assert.equal((await run("ls", "/sys/class/net")).stdout.trim(), "lo");
  await run("test", "-f", prefix + "/system.reg");
  await wine.mapDrives(box, prefix);
  await assert.rejects(run("test", "-e", "/project/Example document.txt"));
  await assert.rejects(run("test", "-L", prefix + "/dosdevices/p:"));
  await assert.rejects(run("test", "-L", prefix + "/dosdevices/f:"));
  await assert.rejects(run("test", "-f", "/files/Downloads/sample.txt"));
  await assert.rejects(windowsDocument(null, document), /No project/);
  assert.equal(await readFile(document, "utf8"), "private fixture");

  const id = "editor";
  const record = { id, boxId: box.id, installationId, executablePath: "windows/system32/cmd.exe" };
  let selected = record;
  let intent = { box: {} };
  manager.saveBox = (_, fields) => intent = { box: fields };
  manager.find = () => intent;
  services.AppCenterService.readState = () => ({ windowsApps: { [id]: selected } });
  // A stopped install may leave a partially initialized replacement and its installer.
  const next = randomUUID();
  const staged = winePrefix(next);
  const source = "/tmp/appmage-" + next + ".msi";
  await run("mkdir", "-p", staged);
  await run("touch", source);
  const interrupted = { box: { appChange: { id, previous: installationId, next } } };
  await manager.recoverApp(box, interrupted);
  await manager.recoverApp(box, interrupted);
  await run("test", "!", "-e", staged);
  await run("test", "!", "-e", source);
  assert.equal((await run("ls", "/sys/class/net")).stdout.trim(), "lo");
  await run("test", "-f", prefix + "/system.reg");
  await assert.rejects(wine.remove(box, record, () => { throw Error("provider unavailable"); }), /provider unavailable/);
  assert.equal((await run("ls", "/sys/class/net")).stdout.trim(), "lo");
  await run("test", "-f", prefix + "/system.reg");
  services.AppCenterService.writeState = state => { selected = state.windowsApps[id]; };
  await assert.rejects(wine.configureApp(box, installationId, "win9"), /Unsupported/);
  const changed = await wine.configureApp(box, installationId, "win7");
  assert.notEqual(changed.installationId, installationId);
  assert.equal(selected.installationId, changed.installationId);
  assert.equal(selected.windowsVersion, "win7");
  assert.match(selected.runner, /^wine-/);
  assert.ok(selected.prefixBytes > 0);
  await assert.rejects(wine.configureApp(box, installationId, "win10"), /changed/);
  await run("test", "!", "-e", prefix);
  const replacement = winePrefix(selected.installationId);
  await run("test", "-f", replacement + "/system.reg");
  await wine.remove(box, selected, () => { selected = undefined; });
  await run("test", "!", "-e", replacement);
  await run("test", "!", "-e", prefix);
  assert.equal(intent.box.appChange, undefined);
});

for (const profile of ["ubuntu", "arch"]) {
  test(profile + " folder access is read-only, scoped and revocable", { skip: !store, timeout: 120000 }, async t => {
    const runtime = testStore(store);
    const home = await mkdtemp(path.join(store, "share-test-"));
    t.after(() => rm(home, { recursive: true, force: true }));
    const downloads = path.join(home, "Downloads");
    await mkdir(downloads);
    await writeFile(path.join(downloads, "sample"), "readable");
    await writeFile(path.join(home, "secret"), "private");
    const server = { getService: () => ({ refreshUserDirectories: () => ({ home, desktop: path.join(home, "Desktop"), downloads }) }) };
    const box = { id: randomUUID(), profile, shares: await folderGrants(server, [{ id: "Downloads", mode: "ro" }]) };
    t.after(() => runtime.stop(box, true));
    await runtime.create(box);
    let id = await runtime.start(box);
    const run = (...args) => runtime.run(["exec", id, ...args]);
    assert.equal((await run("cat", "/files/Downloads/sample")).stdout, "readable");
    await assert.rejects(run("touch", "/files/Downloads/sample"), /Read-only file system/);
    await assert.rejects(run("test", "-e", "/files/secret"));
    await runtime.stop(box);
    box.shares[0].mode = "rw";
    await runtime.replaceStopped(box, runtime);
    id = await runtime.start(box);
    await run("touch", "/files/Downloads/new");
    assert.equal(await readFile(path.join(downloads, "new"), "utf8"), "");
    await runtime.stop(box);
    box.shares = [];
    await runtime.replaceStopped(box, runtime);
    id = await runtime.start(box);
    await assert.rejects(run("test", "-e", "/files/Downloads/sample"));
    assert.equal(await readFile(path.join(downloads, "sample"), "utf8"), "readable");
  });
}
