import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { readAgentSystemFacts, rootMountFromMountInfo } from "../src/server/system/AgentSystemFacts.js";
import { agentSource } from "../../../../../scripts/lib/agent-catalogue-sources.mjs";

test("root mount parser observes actual filesystem and per-mount writability", () => {
  assert.deepEqual(rootMountFromMountInfo("12 1 8:1 / / ro,relatime - erofs /dev/root ro\n"), { filesystem: "erofs", readOnly: true });
  assert.deepEqual(rootMountFromMountInfo("12 1 8:1 / / rw,relatime - ext4 /dev/root rw\n"), { filesystem: "ext4", readOnly: false });
  assert.deepEqual(rootMountFromMountInfo("12 1 8:1 / / rw - tmpfs tmpfs rw\n"), { filesystem: "tmpfs", readOnly: false });
  assert.deepEqual(rootMountFromMountInfo("12 1 8:1 / / ro - erofs /dev/root ro\n13 12 0:42 / / rw - overlay overlay rw\n"), { filesystem: "overlay", readOnly: false }, "the visible stacked root wins");
  assert.deepEqual(rootMountFromMountInfo("12 1 8:1 / / ro - erofs /dev/root ro\n13 1 0:42 / / rw - overlay overlay rw\n"), { filesystem: "unknown", readOnly: null }, "unrelated competing root entries are ambiguous");
  assert.deepEqual(rootMountFromMountInfo(""), { filesystem: "unknown", readOnly: null });
});

test("agent facts distinguish immutable and development roots without inferring package-manager support", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "agent-system-facts-"));
  const releasePath = path.join(root, "os-release");
  const mountInfoPath = path.join(root, "mountinfo");
  const snapshotPath = path.join(root, "platform-capabilities.json");
  await writeFile(releasePath, 'NAME="AppMageOS"\nID=appmageos\nID_LIKE=arch\nVERSION_ID="0.2.0"\nBUILD_ID="test"\n');
  await writeFile(mountInfoPath, "12 1 8:1 / / ro,relatime - erofs /dev/root ro\n");
  await writeFile(snapshotPath, JSON.stringify({ schemaVersion: 1, environment: { kind: "vm", technology: "qemu", media: "installed" } }));
  const options = { releasePath, mountInfoPath, snapshotPath, home: path.join(root, "user"), environment: {} };
  const immutable = await readAgentSystemFacts(options);
  assert.equal(immutable.identity.appMageOS, true);
  assert.equal(immutable.observed.root.profile, "immutable-erofs");
  assert.equal(immutable.observed.provisioning, "installed");
  assert.equal(immutable.observed.provisioningMarkers, undefined, "the retired marker list is gone: one environment fact");
  assert.equal(immutable.platform.hostPackageManager, "unsupported", "ID_LIKE=arch must not suggest pacman on the host");
  assert.equal(immutable.observed.userDataRoot, path.join(root, "user", ".local", "share"));
  assert.equal(immutable.discovery.appContract, "os-cfg contracts app <appId> --json");
  assert.equal(immutable.discovery.operationalAvailability, "os-cfg rpc call PlatformRpc.getState '{}'");
  assert.match(immutable.discovery.experience, /ExperienceRuntimeRpc/);

  const live = await readAgentSystemFacts({ ...options, media: "live" });
  assert.equal(live.observed.provisioning, "live");
  assert.equal(live.discovery.availability, "os-cfg rpc call AvailabilityRpc.list '{}'");

  await writeFile(mountInfoPath, "12 1 8:1 / / rw,relatime - ext4 /dev/root rw\n");
  const development = await readAgentSystemFacts(options);
  assert.equal(development.observed.root.profile, "writable-development");
  assert.equal(development.platform.hostPackageManager, "unsupported");
});

test("non-AppMage identity cannot inherit AppMage-only platform claims", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "agent-system-other-"));
  const releasePath = path.join(root, "os-release");
  const mountInfoPath = path.join(root, "mountinfo");
  await writeFile(releasePath, "ID=other\n");
  await writeFile(mountInfoPath, "12 1 8:1 / / rw - ext4 /dev/root rw\n");
  const facts = await readAgentSystemFacts({ releasePath, mountInfoPath, snapshotPath: path.join(root, "missing.json"), environment: {} });
  assert.equal(facts.identity.appMageOS, false);
  assert.equal(facts.platform, null);
});

test("observed system facts RPC is discoverable as a global OS capability", async () => {
    const contracts = (await agentSource("rpc"));
  const facts = contracts.methods.find(method => method.id === "AgentSystemFactsRpc.getFacts");
  assert.equal(facts?.agentScope, "global");
  assert.deepEqual(facts.ownerApps, []);
  const platform = contracts.methods.find(method => method.id === "PlatformRpc.getState");
  assert.equal(platform?.agentScope, "global");
  assert.deepEqual(platform.ownerApps, []);
});
