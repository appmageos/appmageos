import { expect, test } from "bun:test";
import { readFile, readlink } from "node:fs/promises";
import path from "node:path";

const repo = path.resolve(import.meta.dir, "../../../../../..");

test("root's login starts no session server", async () => {
  expect(await readlink(path.join(repo, "mkosi.extra/usr/lib/systemd/system/user-session-server@0.service"))).toBe("/dev/null");
  expect(await readFile(path.join(repo, "scripts/sync-all.sh"), "utf8")).toContain("ln -sfn /dev/null /usr/lib/systemd/system/user-session-server@0.service");
});
