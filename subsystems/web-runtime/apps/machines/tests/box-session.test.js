import { randomUUID } from "node:crypto";
import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { folderGrants } from "../src/server/services/machines/boxes/BoxProject.js";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { testKeyring } from "./fixtures/boxSessionServices.js";
import { testStore } from "./fixtures/boxTestStore.js";
import { LinuxBox } from "../src/server/services/machines/boxes/LinuxBox.js";

test("reject a missing or unexpected desktop bus before starting a Box", async () => {
  const box = { id: randomUUID(), profile: "ubuntu", display: true, network: false };
  const mounts = [];
  const engine = new LinuxBox({ run: async () => ({ stdout: JSON.stringify([{
    Id: "c".repeat(64), Config: { Labels: { "io.appmage.box": box.id } },
    State: { Running: true }, HostConfig: { NetworkMode: "none" }, Mounts: mounts
  }]) }) });
  await assert.rejects(engine.start(box), /Desktop access changed/);
  mounts.push({ Destination: "/tmp/appmage-session", Source: "/run/user/1000", RW: false });
  await assert.rejects(engine.start(box), /Desktop access changed/);
  box.display = false;
  await assert.rejects(engine.start(box), /Desktop access changed/);
});

const store = process.env.APPMAGE_BOX_TEST_STORE;
for (const profile of ["ubuntu", "arch"]) test(profile + " handles notification, tray, menu and portal requests through the isolated desktop", { skip: !store, timeout: 60000 }, async t => {
  const engine = testStore(store);
  const id = randomUUID();
  const socket = path.join(store, "display-" + id);
  const box = { id, profile, display: true, network: profile === "arch", socket };
  const display = createServer(c => c.destroy());
  display.listen(socket);
  await once(display, "listening");
  const directory = "/run/user/" + process.getuid() + "/appmage-box-" + id;
  const outdir = await mkdtemp(path.join(store, "probe-"));
  const keyring = testKeyring(outdir);
  const rpc = path.join(outdir, "session.sock");
  const server = Bun.serve({ unix: rpc, async fetch(req) {
    const payload = await req.json();
    assert.equal(new URL(req.url).pathname, "/api/keyring/dbus");
    assert.equal(payload.boxId, id);
    return Response.json(await keyring.boxSecrets(payload.boxId, payload));
  } });
  let host;
  const close = async () => {
    if (!host || host.exitCode !== null) return;
    const done = once(host, "exit");
    host.stdin.end();
    await done;
  };
  t.after(async () => {
    display.close();
    await close();
    await server.stop(true);
    await rm(directory, { recursive: true, force: true });
    await rm(outdir, { recursive: true, force: true });
  });
  const chosen = path.join(outdir, "Documents", "hello world.txt");
  await mkdir(path.dirname(chosen));
  await writeFile(chosen, "fixture text");
  box.shares = await folderGrants({ getService: () => ({ refreshUserDirectories: () => ({ home: outdir, desktop: path.join(outdir, "Desktop") }) }) },
    [{ id: "Documents", mode: "ro" }]);
  engine.desktopService = async (_, action) => {
    if (action === "stop") return close();
    host = spawn("dbus-run-session", ["--", "/usr/bin/python3", "-B",
      path.resolve(import.meta.dirname, "../../../../../tests/box_session_host.py"), id, chosen, rpc], { stdio: ["pipe", "pipe", "inherit"] });
    const status = await Promise.race([once(host.stdout, "data"), once(host, "exit")]);
    assert.equal(String(status[0]).trim(), "ready");
  };
  const built = await Bun.build({ entrypoints: [path.join(import.meta.dirname, "fixtures/boxNotification.js")], target: "bun", outdir });
  assert.ok(built.success, String(built.logs));
  t.after(async () => engine.stop(box, true));
  await engine.create(box);
  const container = await engine.start(box);
  await engine.run(["cp", built.outputs[0].path, container + ":/tmp/test.js"]);
  const { stdout } = await engine.run(["exec", container, "timeout", "10", "/usr/local/bin/bun", "/tmp/test.js", String(box.network)]);
  assert.equal(stdout, "actions verified");
});

test("a folder grant is refused when the folder resolver names no Desktop, instead of guessing one", async () => {
  const home = await mkdtemp(path.join(process.env.TMPDIR || "/tmp", "box-grant-nodesk-"));
  try {
    await mkdir(path.join(home, "Documents"));
    const server = (dirs) => ({ getService: () => ({ refreshUserDirectories: () => dirs }) });
    await assert.rejects(folderGrants(server({ home }), [{ id: "Documents", mode: "ro" }]), /User folders unavailable/);
    await assert.rejects(folderGrants(server({ home, desktop: "Desktop" }), [{ id: "Documents", mode: "ro" }]), /User folders unavailable/);
    // A renamed Desktop from the resolver is what the overlap check guards.
    await assert.rejects(folderGrants(server({ home, desktop: path.join(home, "Documents") }), [{ id: "Documents", mode: "ro" }]), /Unsupported shared folder/);
    const [grant] = await folderGrants(server({ home, desktop: path.join(home, "Desktop") }), [{ id: "Documents", mode: "ro" }]);
    assert.equal(grant.mode, "ro");
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("a slow computer has time to start a Box's desktop services, and systemd gives up before we do", async () => {
  const { readFile } = await import("node:fs/promises");
  const read = file => readFile(new URL(file, import.meta.url), "utf8");
  const unit = Number(/^TimeoutStartSec=(\d+)$/m.exec(await read("../../../../../mkosi.extra/usr/lib/systemd/user/appmage-box-session@.service"))[1]);
  const wait = Number(/SESSION_START_MS = ([\d_]+)/.exec(await read("../src/server/services/machines/boxes/LinuxBox.js"))?.[1].replaceAll("_", "")) / 1000;
  assert.ok(unit >= 30, "10 s were too few");
  assert.ok(wait > unit && wait < 60, "the launcher's own request ends after 60 s");
});
