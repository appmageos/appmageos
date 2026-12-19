// disk-encryption-and-home-storage.md §10: the per-home encryption model is gone —
// LUKS homes with their own size, recovery keys and grow/recover flows. Encryption is the
// computer's (whole-var LUKS2 with one recovery key) and every home is a homed subvolume sharing
// the drive. This fails if one of the old model's identifiers comes back in product code or docs.
//
// Not scanned: tests (they name the old identifiers to assert they are gone), the spec that lists
// the removal itself, the changelog, and project history (tasks, handoffs, generated contracts).
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../../..");

export const OLD_MODEL = [
  "LUKS_RECORD_DEFAULTS", "home_sizing", "first_home_disk_size", "auto_disk_size", "grow_home", "recover_allowed_callers",
  "RECOVERY_KEY_RELATIVE", "_drop_plain_cache", "encrypted_home_account", "stagingUid", "USERCTL_NO_SPACE",
  "showMine", "MyRecoveryKeyCard", "my-recovery-key-card", "own-recovery-key", "writeOwnRecoveryKey", "OWN_RECOVERY_KEY",
  "growMyHome", "growHome", "getHomeSpace", "encryptedHomeSpace", "home-space.js", "encryptHome", "homeSizeGiB",
  "hasRecoveryKey", "homeEncrypted", "isEncryptedStorage", "withRecoveryReveal", "home-password",
  "--no-encrypt", "--home-size",
];

const EXCLUDE = [
  ":!*/tests/*", ":!tests/*", ":!scripts/test/*", ":!*.test.js", ":!*.test.mjs", ":!*_test.py", ":!test_*.py",
  ":!project/docs/architecture/specs/disk-encryption-and-home-storage.md",
  ":!CHANGELOG.md", ":!project/tasks/*", ":!project/agent-handoffs/*", ":!project/agent-contracts/generated/*",
  ":!*.transpiled.mjs",
];

test("no identifier of the old per-home encryption model is back", () => {
  let out = "";
  try {
    out = execFileSync("git", ["grep", "--untracked", "-nIF", ...OLD_MODEL.flatMap((name) => ["-e", name]), "--", ".", ...EXCLUDE],
      { cwd: REPO, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
  } catch (error) {
    if (error.status === 1) out = ""; // git grep: nothing found
    else throw error;
  }
  const hits = out.split("\n").filter(Boolean).map((line) => line.slice(0, 200));
  assert.deepEqual(hits, [], `the per-home encryption model came back:\n${hits.join("\n")}`);
});
