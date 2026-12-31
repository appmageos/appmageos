import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { LinuxBox } from "../src/server/services/machines/boxes/LinuxBox.js";
import { testStore } from "./fixtures/boxTestStore.js";

test("a changed network namespace or published port blocks launch before start", async () => {
  const box = { id: randomUUID(), profile: "ubuntu", network: false };
  const config = { NetworkMode: "host" };
  const engine = new LinuxBox({ run: async args => {
    assert.equal(args[0], "container");
    return { stdout: JSON.stringify([{ Id: "b".repeat(64), Config: { Labels: { "io.appmage.box": box.id } },
      HostConfig: config, State: { Running: true } }]) };
  } });
  // What it looks at is in box-network-guard.test.js.
  const checked = [];
  engine.checkRunning = async (_id, online) => checked.push(online);
  await assert.rejects(engine.start(box), /network changed/);
  config.NetworkMode = "none";
  await engine.start(box);
  box.network = true;
  await assert.rejects(engine.start(box), /network changed/);
  config.NetworkMode = "pasta";
  config.PortBindings = { "80/tcp": [{ HostPort: "8080" }] };
  await assert.rejects(engine.start(box), /network changed/);
  config.PortBindings = {};
  config.PublishAllPorts = true;
  await assert.rejects(engine.start(box), /network changed/);
  config.PublishAllPorts = false;
  await engine.start(box);
  assert.deepEqual(checked, [false, true]);
});

const store = process.env.APPMAGE_BOX_TEST_STORE;
for (const profile of ["ubuntu", "arch"]) {
  test(profile + " network revocation removes external interfaces and DNS and keeps home", { skip: !store, timeout: 90000 }, async t => {
    const engine = testStore(store);
    const box = { id: randomUUID(), profile, network: false };
    t.after(() => engine.stop(box, true));
    await engine.create(box);
    for (const [i, online] of [false, true, false].entries()) {
      box.network = online;
      if (i) await engine.replaceStopped(box, engine);
      const id = await engine.start(box);
      const shell = async script => (await engine.run(["exec", id, "/bin/sh", "-ec", script])).stdout.trim();
      assert.equal((await engine.run(["port", id])).stdout.trim(), "");
      if (!i) await shell('echo persistent > "$HOME/probe"');
      assert.equal(await shell('cat "$HOME/probe"'), "persistent");
      const interfaces = await shell("ls /sys/class/net");
      const dns = await shell("if test -e /etc/resolv.conf; then cat /etc/resolv.conf; fi");
      if (online) {
        assert.notEqual(interfaces, "lo");
        assert.deepEqual(dns.split("\n").filter(line => /^(nameserver|search|domain) /.test(line)),
          ["nameserver " + (engine.networkBackend === "pasta" ? "169.254.1.1" : "10.0.2.3")]);
      } else {
        assert.equal(interfaces, "lo");
        assert.doesNotMatch(dns, /nameserver|search|domain/);
      }
      await engine.stop(box);
    }
  });
}
