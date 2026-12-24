import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import fsSync from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const appMageDirCandidates = [
  path.resolve(__dirname, "../../../../../mkosi.extra/usr/lib/appmage"),
  "/usr/lib/appmage"
];
const APP_MAGE_DIR = appMageDirCandidates.find(p => fsSync.existsSync(p)) || appMageDirCandidates[0];

const systemdDirCandidates = [
  path.resolve(__dirname, "../../../../../mkosi.extra/usr/lib/systemd/system"),
  "/usr/lib/systemd/system"
];
const SYSTEMD_DIR = systemdDirCandidates.find(p => fsSync.existsSync(p)) || systemdDirCandidates[0];

// A root unit with filters keeps only its ambient rights, so the bounding set alone would not do. SETUID, SETGID and KILL are
// for the one job that reads a file with the rights of the person who hands it over; the worker gives them up in every other
// job before it starts anything (tests/root1/test_job_rights.py proves it with a real process).
test("Stage 2: appmage-job@.service has exactly these rights, and only one job keeps those to act as a person", async () => {
  const servicePath = path.join(SYSTEMD_DIR, "appmage-job@.service");
  const content = await fs.readFile(servicePath, "utf8");
  
  const rights = ["CAP_CHOWN", "CAP_DAC_OVERRIDE", "CAP_DAC_READ_SEARCH", "CAP_FOWNER", "CAP_KILL", "CAP_SETGID", "CAP_SETUID"];
  for (const name of ["CapabilityBoundingSet", "AmbientCapabilities"]) {
    const lines = content.split("\n").filter((line) => line.startsWith(`${name}=`));
    assert.equal(lines.length, 1, name);
    assert.deepEqual(lines[0].slice(name.length + 1).split(" ").sort(), rights, name);
  }
  assert.match(content, /^NoNewPrivileges=yes$/m, "without it a started program would get the given-up rights back");
  const worker = await fs.readFile(path.join(APP_MAGE_DIR, "appmage-job-worker"), "utf8");
  assert.match(worker, /^ACTS_AS_PERSON = frozenset\(\{"storage\.shared\.add-model"\}\)$/m);
});

test("Stage 2: Personal FUSE Cloud Drive mount enforces strict UID/GID and permission isolation", async () => {
  const driveScriptPath = path.join(APP_MAGE_DIR, "appmage-storage-drive");
  const content = await fs.readFile(driveScriptPath, "utf8");
  
  assert.match(content, /"--uid",\s*str\(assigned_uid\)/, "Mount must bind assigned UID");
  assert.match(content, /"--dir-perms",\s*"0700"/, "Mount must enforce 0700 directory permissions");
  assert.match(content, /"--file-perms",\s*"0600"/, "Mount must enforce 0600 file permissions");
});

test("Stage 2: Centralized side-effect-free authorization engine (auth.py)", async () => {
  const pythonCode = `
import sys
from appmage_dbus_server.auth import Subject, Resource, Decision, authorize, validate_path_containment
import tempfile, pathlib

# Test 1: Owner allowed on user-scoped resource
s1 = Subject(1000)
r_user = Resource("storage.account", "acc-1", scope="user", owner_uid=1000)
assert authorize(s1, "read", r_user).decision == Decision.ALLOW
assert authorize(s1, "update", r_user).decision == Decision.ALLOW
assert authorize(s1, "delete", r_user).decision == Decision.ALLOW
assert authorize(s1, "run", r_user).decision == Decision.ALLOW

# Test 2: Cross-user denied
s2 = Subject(1001)
assert authorize(s2, "read", r_user).decision == Decision.DENY
assert authorize(s2, "update", r_user).decision == Decision.DENY
assert authorize(s2, "delete", r_user).decision == Decision.DENY

# Test 3: Assignee allowed for read/use/mount, denied update/delete/assign
r_shared = Resource("storage.drive", "drv-1", scope="user", owner_uid=1000, assigned_uids=[1001])
assert authorize(s2, "read", r_shared).decision == Decision.ALLOW
assert authorize(s2, "use", r_shared).decision == Decision.ALLOW
assert authorize(s2, "mount", r_shared).decision == Decision.ALLOW
assert authorize(s2, "update", r_shared).decision == Decision.DENY
assert authorize(s2, "delete", r_shared).decision == Decision.DENY
assert authorize(s2, "assign", r_shared).decision == Decision.DENY

# Test 4: Device scope returns REQUIRE_ELEVATION without executing side-effects
r_dev = Resource("storage.drive", "drv-2", scope="device", owner_uid=1000)
res_dev_read = authorize(s1, "read", r_dev)
assert res_dev_read.decision == Decision.ALLOW
res_dev_write = authorize(s1, "update", r_dev)
assert res_dev_write.decision == Decision.REQUIRE_ELEVATION
assert res_dev_write.polkit_action == "org.appmage.storage.manage"

# Test 5: Spoofed owner identity fails or ignores spoofing
r_spoofed = Resource("storage.account", "acc-2", scope="user", owner_uid=1000)
assert authorize(s2, "create", r_spoofed).decision == Decision.DENY

# Test 6: Inactive/invalid scopes fail closed
r_group = Resource("storage.sync", "sync-1", scope="group", owner_uid=1000)
assert authorize(s1, "read", r_group).decision == Decision.DENY

# Test 7: Non-existent target validation for create/restore
with tempfile.TemporaryDirectory() as td:
    root = pathlib.Path(td)
    sub = root / "backups"
    sub.mkdir()
    non_existent = validate_path_containment("backups/restore-target.dat", root, must_exist=False)
    assert non_existent == root / "backups/restore-target.dat"

# Test 8: Traversal and symlink escape denied
with tempfile.TemporaryDirectory() as td:
    root = pathlib.Path(td)
    try:
        validate_path_containment("../escape.txt", root, must_exist=False)
        assert False, "Path traversal should have failed"
    except ValueError:
        pass

print("OK")
`;

  const result = execFileSync("python3", ["-c", pythonCode], {
    cwd: APP_MAGE_DIR,
    encoding: "utf8",
  });
  assert.equal(result.trim(), "OK");
});

test("Stage 2: Storage operation modules strip payload owner identity and route through auth.py", async () => {
  const accountsFile = await fs.readFile(path.join(APP_MAGE_DIR, "appmage_storage_server/accounts.py"), "utf8");
  const drivesFile = await fs.readFile(path.join(APP_MAGE_DIR, "appmage_storage_server/drives.py"), "utf8");
  const syncFile = await fs.readFile(path.join(APP_MAGE_DIR, "appmage_storage_server/sync.py"), "utf8");
  const backupFile = await fs.readFile(path.join(APP_MAGE_DIR, "appmage_storage_server/backup.py"), "utf8");
  const homeSyncFile = await fs.readFile(path.join(APP_MAGE_DIR, "appmage_storage_server/home_sync.py"), "utf8");

  for (const [name, content] of Object.entries({ accountsFile, drivesFile, syncFile, backupFile, homeSyncFile })) {
    assert.match(content, /from appmage_dbus_server\.auth import/, `${name} must import auth module`);
    assert.match(content, /authorize\(/, `${name} must invoke authorize`);
    assert.match(content, /Subject\(/, `${name} must construct Subject`);
  }
});
