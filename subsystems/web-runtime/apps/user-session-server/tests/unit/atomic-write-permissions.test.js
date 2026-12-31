import test from "node:test";
import assert from "node:assert/strict";
import { chmod, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { writeAtomic, writeAtomicSync } from "../../src/runtime-kit/AtomicPersistence.js";

// A session runs with a strict umask: a shared file must not become private because it was saved.
test("a saved file keeps the permissions it had, a new one stays private", async t => {
  const folder = await mkdtemp(path.join(os.tmpdir(), "appmage-mode-"));
  const before = process.umask(0o077);
  t.after(() => { process.umask(before); return rm(folder, { recursive: true, force: true }); });
  for (const [name, write] of [["async", writeAtomic], ["sync", writeAtomicSync]]) {
    const file = path.join(folder, name);
    await writeFile(file, "old");
    await chmod(file, 0o664);
    await write(file, "new");
    assert.equal((await stat(file)).mode & 0o777, 0o664, name);
    await write(`${file}-new`, "new");
    assert.equal((await stat(`${file}-new`)).mode & 0o777, 0o600, name);
  }
});
