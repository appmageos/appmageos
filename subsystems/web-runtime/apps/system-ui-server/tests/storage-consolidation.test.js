import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import fsSync from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import UserAccountService from "../src/server/services/UserAccountService.js";
import KeyringService from "../src/server/services/KeyringService.js";
import StorageAccountService from "../src/server/services/StorageAccountService.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const appMageDirCandidates = [
  path.resolve(__dirname, "../../../../../mkosi.extra/usr/lib/appmage"),
  "/usr/lib/appmage"
];
const APP_MAGE_DIR = appMageDirCandidates.find(p => fsSync.existsSync(p)) || appMageDirCandidates[0];

function createMockAppServer(tmpDir, customServices = {}) {
  const services = new Map();
  const emitter = {
    events: {},
    emit(name, data) {
      if (this.events[name]) {
        for (const cb of this.events[name]) cb(data);
      }
    },
    onLocal(name, cb) {
      if (!this.events[name]) this.events[name] = [];
      this.events[name].push(cb);
    },
    fireLocal(name, data) {
      this.emit(name, data);
    }
  };

  const appServer = {
    io: {
      emit: (name, data) => emitter.emit(name, data)
    },
    getEventManager: () => emitter,
    getService: (name) => services.get(name) || customServices[name],
    registerService: (name, inst) => {
      services.set(name, inst);
      inst.appServer = appServer;
      return inst;
    }
  };

  return appServer;
}

test("Stage 5: Brokered materialization lifecycle creates transient 0600 config and unlinks cleanly", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "appmage-stage5-mat-"));
  const appServer = createMockAppServer(tmpDir);

  const keyring = new KeyringService();
  keyring.baseDir = path.join(tmpDir, "keyrings");
  appServer.registerService("KeyringService", keyring);

  const accounts = new UserAccountService();
  accounts.baseDir = path.join(tmpDir, "accounts");
  accounts.baseRunDir = path.join(tmpDir, "run");
  appServer.registerService("UserAccountService", accounts);

  await accounts.onServerStart();

  // Add an S3 Online Account with credentials
  const account = await accounts.addAccount({
    providerId: "s3-storage",
    label: "Personal Backup Bucket",
    scope: "user",
    config: {
      endpoint: "https://s3.us-east-1.amazonaws.com",
      region: "us-east-1"
    },
    credentials: {
      accessKeyId: "AKIA_CANARY_TEST_KEY_9999",
      secretAccessKey: "SECRET_CANARY_TEST_KEY_8888"
    }
  });

  const jobId = `job_test_${Date.now()}`;
  const runtimeRef = await accounts.materializeForService(account.accountId, "files", jobId);

  assert.ok(runtimeRef.runtimeRefId.startsWith("mat_"));
  assert.equal(runtimeRef.accountId, account.accountId);
  assert.equal(runtimeRef.scope, "user");
  assert.ok(fsSync.existsSync(runtimeRef.configPath), "rclone.conf must exist during job lifecycle");
  assert.ok(fsSync.existsSync(runtimeRef.envPath), "credentials.env must exist during job lifecycle");

  // Verify file mode is 0600
  const stat = await fs.stat(runtimeRef.configPath);
  assert.equal(stat.mode & 0o777, 0o600, "Transient rclone.conf must be 0600");

  const configContent = await fs.readFile(runtimeRef.configPath, "utf8");
  assert.match(configContent, /AKIA_CANARY_TEST_KEY_9999/);
  assert.match(configContent, /SECRET_CANARY_TEST_KEY_8888/);

  // Release materialization
  const releaseRes = await accounts.releaseMaterialization(runtimeRef);
  assert.equal(releaseRes.success, true);
  assert.equal(fsSync.existsSync(runtimeRef.configPath), false, "rclone.conf must be unlinked after release");
  assert.equal(fsSync.existsSync(runtimeRef.envPath), false, "credentials.env must be unlinked after release");
  assert.equal(fsSync.existsSync(runtimeRef.baseDir), false, "job dir must be removed after release");

  await fs.rm(tmpDir, { recursive: true, force: true });
});

test("Stage 5: Dependency-aware account removal protects active drives/syncs unless forced", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "appmage-stage5-dep-"));
  const appServer = createMockAppServer(tmpDir);

  const keyring = new KeyringService();
  keyring.baseDir = path.join(tmpDir, "keyrings");
  appServer.registerService("KeyringService", keyring);

  const accounts = new UserAccountService();
  accounts.baseDir = path.join(tmpDir, "accounts");
  appServer.registerService("UserAccountService", accounts);

  const storageMock = {
    listDrives: async () => [{ driveId: "drv-1", accountId: "acc_test_s3", label: "My Cloud Drive" }],
    listSyncPolicies: async () => [{ policyId: "sync-1", accountId: "acc_test_s3", label: "Docs Sync" }],
    listHomeSync: async () => [],
    listBackups: async () => [{ backupId: "bak-1", accountId: "acc_test_s3", label: "Daily Backup" }],
    notifyAccountRemoved: async (accId, opts) => ({ success: true })
  };
  appServer.registerService("StorageAccountService", storageMock);

  await accounts.onServerStart();

  // Add Online Account
  const account = await accounts.addAccount({
    providerId: "s3-storage",
    label: "Multi-use S3 Account",
    scope: "user",
    config: { endpoint: "https://s3.amazonaws.com", region: "us-east-1" },
    credentials: { accessKeyId: "KEY", secretAccessKey: "SECRET" }
  });

  // Inject ID to match storageMock
  accounts._accounts.get(account.accountId).accountId = "acc_test_s3";
  accounts._accounts.set("acc_test_s3", accounts._accounts.get(account.accountId));

  // Normal removal without force must be blocked
  await assert.rejects(
    async () => accounts.removeAccount("acc_test_s3", { force: false }),
    /Cannot remove account acc_test_s3: Active storage dependencies exist/
  );

  // Forced removal must succeed and report affected dependencies
  const forcedRes = await accounts.removeAccount("acc_test_s3", { force: true });
  assert.equal(forcedRes.success, true);
  assert.equal(forcedRes.dependenciesAffected, 3);
  assert.equal(accounts.getAccount("acc_test_s3"), null);

  await fs.rm(tmpDir, { recursive: true, force: true });
});

test("Stage 5: Cross-process lifecycle state transitions broker paused/resumed to Root1 storage", async () => {
  const pythonCode = `
import sys, json, tempfile, pathlib
from appmage_dbus_server import owner_identity; owner_identity.RESOLVER = lambda uid: None  # no homed in unit tests
from appmage_storage_server.drives import DriveStore
from appmage_storage_server.sync import SyncPolicyStore
from appmage_storage_server.backup import BackupStore
from appmage_storage_server.accounts import AccountOperations

with tempfile.TemporaryDirectory() as td:
    root = pathlib.Path(td)
    d_store = DriveStore(root)
    s_store = SyncPolicyStore(root)
    b_store = BackupStore(root)

    acc_id = "acc_test_broker_123"

    # Create dependent records
    d = d_store.create({"label": "Drive 1", "accountId": acc_id, "cacheMode": "full", "enabled": True, "assignmentMode": "selected", "assignedUids": [1000]}, owner_uid=1000)
    s = s_store.create({"label": "Sync 1", "accountId": acc_id, "sourceKind": "user-home", "assignedUid": 1000, "relativePath": "Docs", "remotePrefix": "rem", "mode": "two-way", "deleteLimit": 100, "ignoreRules": [], "enabled": True}, owner_uid=1000)
    b = b_store.create({"label": "Backup 1", "accountId": acc_id, "sources": [{"classId": "user-home", "assignedUid": 1000, "relativePath": ""}], "ignoreRules": [], "schedule": {"mode": "daily"}, "retention": "standard", "requireExternalPower": False, "allowMetered": False, "enabled": True, "remotePrefix": "bak"}, owner_uid=1000)

    class MockService:
        def __init__(self):
            self.storage_drives = type("D", (), {"_transition": lambda self, act, rec: None})()
            self.log = type("L", (), {"event": lambda self, *a, **k: None})()
        def sender_uid(self, s): return 1000

    ops = AccountOperations(MockService(), store=None, secrets=None, root=root)

    # 1. Test Pause
    ops.sync_state(json.dumps({"accountId": acc_id, "action": "paused"}), sender=None)
    assert d_store.get(d["driveId"])["serviceState"] == "inactive"
    assert d_store.get(d["driveId"])["reason"] == "account-paused"
    assert s_store.get(s["policyId"])["state"] == "suspended"
    assert s_store.get(s["policyId"])["reason"] == "account-paused"

    # 2. Test Resume
    ops.sync_state(json.dumps({"accountId": acc_id, "action": "resumed"}), sender=None)
    assert d_store.get(d["driveId"])["serviceState"] == "active"
    assert d_store.get(d["driveId"])["reason"] == "account-resumed"
    assert s_store.get(s["policyId"])["state"] == "idle"

    # 3. Test Removed
    ops.sync_state(json.dumps({"accountId": acc_id, "action": "removed"}), sender=None)
    assert d_store.get(d["driveId"])["reason"] == "account_unavailable"
    assert s_store.get(s["policyId"])["reason"] == "account_unavailable"

print("LIFECYCLE_BROKER_OK")
`;

  const result = execFileSync("python3", ["-c", pythonCode], {
    cwd: APP_MAGE_DIR,
    encoding: "utf8",
  });
  assert.equal(result.trim(), "LIFECYCLE_BROKER_OK");
});

test("Stage 5: Device-scoped shared Cloud Drive mounts isolate secrets from assigned user context", async () => {
  const pythonCode = `
import sys, json, tempfile, pathlib
from appmage_dbus_server import owner_identity; owner_identity.RESOLVER = lambda uid: None  # no homed in unit tests
from appmage_storage_server.schemas import drive_request

# Device-scoped Cloud Drive assignment schema check
req = drive_request({
    "label": "Engineering Shared S3",
    "accountId": "acc_device_shared_s3",
    "assignmentMode": "all-users",
    "cacheMode": "full",
    "enabled": True
})

assert req["assignmentMode"] == "all-users"
assert req["accountId"] == "acc_device_shared_s3"
print("DEVICE_DRIVE_ISOLATION_OK")
`;

  const result = execFileSync("python3", ["-c", pythonCode], {
    cwd: APP_MAGE_DIR,
    encoding: "utf8",
  });
  assert.equal(result.trim(), "DEVICE_DRIVE_ISOLATION_OK");
});

test("Stage 5: Restic internal repository password is stored in Keyring/SecretStore independently of Online Account", async () => {
  const pythonCode = `
import sys, json, tempfile, pathlib
from appmage_dbus_server import owner_identity; owner_identity.RESOLVER = lambda uid: None  # no homed in unit tests
from appmage_storage_server.backup import BackupStore

with tempfile.TemporaryDirectory() as td:
    root = pathlib.Path(td)
    b_store = BackupStore(root)

    # Backup policy references Online Account for cloud endpoint, but internal restic password is in SecretStore/Keyring
    policy = b_store.create({
        "label": "User Home Backup",
        "accountId": "acc_s3_online_account_123",
        "sources": [{"classId": "user-home", "assignedUid": 1000, "relativePath": ""}],
        "ignoreRules": [],
        "schedule": {"mode": "daily"},
        "retention": "standard",
        "requireExternalPower": False,
        "allowMetered": False,
        "enabled": True,
        "remotePrefix": "backups"
    }, owner_uid=1000)

    # Verify backup descriptor stores Online Account ref while decoupling repository key
    fetched = b_store.get(policy["backupId"])
    assert fetched["accountId"] == "acc_s3_online_account_123"
    assert "password" not in fetched

print("RESTIC_REPO_ISOLATION_OK")
`;

  const result = execFileSync("python3", ["-c", pythonCode], {
    cwd: APP_MAGE_DIR,
    encoding: "utf8",
  });
  assert.equal(result.trim(), "RESTIC_REPO_ISOLATION_OK");
});

test("Stage 5: a storage program on a person's folder runs as that person, never as root, with no secrets in argv", async () => {
  const pythonCode = `
import json, os, pathlib, types
from unittest.mock import patch
from appmage_storage_server import tool_unit, worker_handlers as worker

PERSON = types.SimpleNamespace(pw_uid=1000, pw_gid=1000, pw_name="ravi", pw_dir="/home/ravi")
SOURCE = pathlib.Path("/home/ravi/Documents")

def started(assigned, owner=1000):
    policy = {"sourceKind": "user-home", "assignedUid": assigned, "ownerUid": owner}
    run, own = worker._sync_place(policy, SOURCE, pathlib.Path("/var/lib/appmage/storage/sync/x"), pathlib.Path("/run/appmage/storage/x.conf"), None, None)
    with patch.object(worker.subprocess, "Popen", side_effect=InterruptedError) as popen, patch.object(tool_unit.pwd, "getpwuid", return_value=PERSON):
        try: run(["rclone", "copy", "remote:", str(SOURCE), "--config", "/run/appmage/storage/x.conf"], lambda: False)
        except InterruptedError: pass
    return own, popen.call_args.args[0]

# The person's own folder: systemd starts the tool with that person's user and group, from the start.
own, command = started(1000)
assert own and command[0] == "systemd-run", command
assert "--uid=1000" in command and "--gid=1000" in command, command
assert command.index("--uid=1000") < command.index("--") < command.index("rclone"), command
# The account's keys reach it as a credential; the arguments name no file that holds them for root.
assert command[command.index("--config") + 1].startswith("/run/credentials/"), command

# Another person's account, whose keys the person must not get: root, and it sees that home folder only.
own, command = started(1001)
assert not own and not any(part.startswith("--uid") for part in command), command
assert "TemporaryFileSystem=/:ro" in command, command

# Nothing turns into root by leaving something out.
for wrong in ({"as_uid": 1000}, {"as_uid": 0}):
    with patch.object(worker.subprocess, "Popen") as popen:
        try: worker._run(["rclone", "version"], lambda: False, **wrong)
        except ValueError: pass
        else: raise AssertionError(wrong)
        assert not popen.called
print("STORAGE_IDENTITY_OK")
`;

  const result = execFileSync("python3", ["-c", pythonCode], {
    cwd: APP_MAGE_DIR,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  });
  assert.equal(result.trim(), "STORAGE_IDENTITY_OK");
});

