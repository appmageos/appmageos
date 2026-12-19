import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { CliSource } from "../../system-ui-server/src/server/services/app-center/CliSource.js";
import { testMachines } from "./fixtures/boxSessionServices.js";
import { shellArgs } from "../src/server/services/machines/boxes/BoxTools.js";
import { testStore } from "./fixtures/boxTestStore.js";

// Opt in with a trusted snapshot of the managed feed. Each tool receives a
// fresh offline home. Only the separate ungranted installation worker downloads.
const { APPMAGE_BOX_TEST_STORE: store, APPMAGE_BOX_TEST_CATALOG: catalog, APPMAGE_BOX_TEST_BUN: bun } = process.env;
async function runStatus(runtime, argv, args) {
  try { await runtime.run([...argv, ...args]); return 0; }
  catch (error) {
    if (error.code !== 1) throw error;
    return error.code;
  }
}

test("curated CLI installation, offline startup and removal", { skip: !catalog, timeout: 420000 * 32 }, async t => {
  assert.ok(store && bun);
  const feed = JSON.parse(await readFile(catalog, "utf8"));
  assert.equal(feed.schemaVersion, 1);
  assert.ok(feed.tools.length);
  assert.equal(new Set(feed.tools.map(tool => tool.id)).size, feed.tools.length);
  const source = new CliSource({});
  for (const record of feed.tools) {
    await t.test(record.package + "@" + record.version, { timeout: 420000 }, async sub => {
      const reason = source.cliBlockReason(record);
      if (reason) {
        assert.throws(() => source.validateCliRecord(record), error => error.message === reason);
        sub.skip(reason);
        return;
      }
      source.validateCliRecord(record);
      const online = source.requiresFirstRunNetwork(record);
      if (online) {
        assert.throws(() => source.checkDestination(record, false), /Network on/);
        if (process.env.APPMAGE_BOX_TEST_ONLINE !== "1") return sub.skip("Online first launch requires explicit opt-in");
      }
      const baseDir = await mkdtemp(store + "/catalog-test-");
      let active;
      const center = { nativePreferences: () => ({}), boxApps: () => [], readState: () => ({ boxTools: active ? { [active.id]: active } : {} }) };
      const manager = testMachines({ getService: () => center }, { baseDir }).boxManager;
      const runtime = manager.runtime = testStore(store);
      runtime.bun = bun;
      const name = "recipe-check";
      sub.after(async () => {
        const intent = await manager.find(name);
        if (intent) await manager.action("delete", { name: intent.id });
        await rm(baseDir, { recursive: true, force: true });
      });
      const { url, ...transfer } = await source.archive(record, manager);
      const box = await manager.action("create", { profile: "ubuntu", name, network: online ? "on" : "off", folders: [] });
      const downloads = [];
      await manager.installTool(record, url, box.id, target => { active = { ...record, ...target }; },
        { ...transfer, report: (phase, bytes, total) => { if (phase === "download") downloads.push([bytes, total]); } });
      if (transfer.platform) {
        const total = transfer.primaryBytes + transfer.platform.bytes;
        assert.equal(transfer.downloadBytes, total);
        assert.deepEqual(downloads.at(-1), [total, total]);
        assert.ok(downloads.every(([bytes], i) => !i || bytes >= downloads[i - 1][0]));
      }
      const command = shellArgs(box, [active]).at(-1) + "/" + record.command;
      const run = args => manager.withRunning(box.id, target => runtime.run(["exec", target.container, ...args]));
      if (online) {
        const first = await run(["timeout", "90", command, "--version"]);
        assert.ok((first.stdout + first.stderr).includes(record.version));
        sub.diagnostic("Online version verified");
        await manager.action("stop", { name: box.id });
        await manager.action("configure", { name: box.id, network: "off" });
      }
      const result = await run(["timeout", "25", command, "--version"]);
      assert.ok((result.stdout + result.stderr).includes(record.version), (result.stdout + result.stderr).slice(0, 200));
      const { accountProviderRegistry } = await import("../../system-ui-server/src/server/accounts/AccountProviderRegistry.js");
      const account = accountProviderRegistry.listProviders({ authMode: "cli_session" })
        .find(item => item.authSpec.catalogAppId === record.id);
      if (account) {
        const { CliRuntimeManager } = await import("../../system-ui-server/src/server/ai/runtimes/CliRuntimeManager.js");
        const { profilePath } = await import("../src/server/services/machines/boxes/BoxTools.js");
        const accounts = new CliRuntimeManager(null);
        const provider = new CliSource({ ...center, boxes: async () => manager });
        accounts.appCenter = { providers: new Map([["cli", provider]]) };
        for (const id of ["personal", "work"]) {
          const adapter = await accounts.getOrCreateAdapter(account.id, id);
          const argv = await adapter.boxArguments();
          assert.equal(argv.shift(), "--remote=false");
          const status = await runStatus(runtime, argv, adapter.constructor.statusArgs);
          assert.equal(status, 1, "expected signed-out status in a fresh profile");
          await run(["test", "-d", profilePath(box, active, id)]);
        }
        await accounts.removeProfile(account.id, "work");
        await run(["test", "!", "-e", profilePath(box, active, "work")]);
        await run(["test", "-d", profilePath(box, active, "personal")]);
        await accounts.removeProfile(account.id, "personal");
      }
      await manager.removeTool(active, () => { active = undefined; });
      await run(["test", "!", "-e", command]);
    });
  }
});

test("guest command preserves argv, status, signal handling and scoped project paths", {
  skip: !store || !bun, timeout: 90000
}, async t => {
  const { mkdir, symlink, writeFile } = await import("node:fs/promises");
  const { randomUUID } = await import("node:crypto");
  const { profilePath, toolCommand } = await import("../src/server/services/machines/boxes/BoxTools.js");
  const baseDir = await mkdtemp(store + "/launch-test-");
  const projectRoot = baseDir + "/example";
  const cwd = projectRoot + "/space here";
  const service = {
    nativePreferences: () => ({}), boxApps: () => [],
    store: { dataRoot: baseDir }, listWorkspaces: () => ({ projects: [{ kind: "managed", id: "example", projectRoot }] })
  };
  const manager = testMachines({ getService: () => service }, { baseDir }).boxManager;
  const runtime = manager.runtime = testStore(store);
  runtime.bun = bun;
  const name = "launch-check";
  t.after(async () => {
    const intent = await manager.find(name);
    if (intent) await manager.action("delete", { name: intent.id });
    await rm(baseDir, { recursive: true, force: true });
  });
  await mkdir(cwd, { recursive: true });
  await writeFile(cwd + "/sample", "fixture");
  await symlink(baseDir, projectRoot + "/outside");
  const box = await manager.action("create", { name, profile: "ubuntu", project: "example", network: "off" });
  const record = { id: "fixture", generation: randomUUID(), boxId: box.id, command: "probe" };
  const account = "fixture-account";
  const command = await manager.toolArgs(record, false, account, cwd);
  assert.equal(command.shift(), "--remote=false"); // testStore supplies this option.
  const home = profilePath(box, record, account);
  const probe = `
    const { cwd, env, argv } = process;
    if (argv[2] === "terminate") {
      process.on("SIGTERM", () => process.exit(37));
      setTimeout(() => process.exit(99), 10000);
      await Bun.write("/tmp/probe-ready", String(process.pid));
    } else {
      const file = await Bun.file("sample").text();
      process.stdout.write(JSON.stringify([cwd(), env.HOME, file, argv.slice(2)]));
    }
  `;
  await manager.withRunning(box.id, async target => {
    const { entry } = toolCommand(target, record);
    await runtime.run(["exec", target.container, "sh", "-ec",
      'mkdir -p "$(dirname "$1")"; printf "%s" "$2" > "$1"', "fixture", entry, probe]);
    await assert.rejects(runtime.run(["exec", target.container, "touch", "/project/space here/sample"]), /Read-only file system/);
    await assert.rejects(runtime.run(["exec", target.container, "test", "-e", baseDir]));
  });
  const args = ["space here", "$(id)", "--help", "a'b", "", "λ", "one\ntwo"];
  const result = await runtime.run([...command, ...args]);
  assert.deepEqual(JSON.parse(result.stdout), ["/project/space here", home, "fixture", args]);
  // Signal the original guest launcher PID, just as a supervising shell would.
  // A wrapper that forks without exec leaves the child running and fails this check.
  const entry = command.indexOf("/bin/sh");
  assert.ok(entry > 0);
  const supervisor = `
    "$@" &
    child=$!
    for attempt in $(seq 1 100); do
      if test -s /tmp/probe-ready; then
        test "$(cat /tmp/probe-ready)" = "$child" || exit 96
        kill -TERM "$child"
        wait "$child"
        exit $?
      fi
      sleep 0.05
    done
    exit 98
  `;
  await assert.rejects(runtime.run([...command.slice(0, entry), "/bin/sh", "-c", supervisor,
    "supervisor", ...command.slice(entry), "terminate"]), error => error.code === 37);
  await assert.rejects(manager.toolArgs(record, false, account, projectRoot + "/outside"), /outside the granted project/);
});
