import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, readFile, mkdir, rm, symlink } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { publishEntry } from "../src/server/helpers/file-entry-publication.js";

const helperPath = fileURLToPath(new URL("../../../../../mkosi.extra/usr/lib/appmage/appmage-file-entry.py", import.meta.url));
test("publication wrapper returns confirmed rename and structured conflict without replacing user bytes", async () => {
  const directory = await mkdtemp("/tmp/appmage-publication-");
  try {
    const source = `${directory}/source`; const target = `${directory}/target`;
    await writeFile(source, "owned"); await writeFile(target, "preserve");
    await assert.rejects(publishEntry(source, target, { helperPath }), { code: "TARGET_EXISTS" });
    assert.equal(await readFile(target, "utf8"), "preserve");
    assert.deepEqual(await publishEntry(source, target, { onConflict: "replace", helperPath }), { published: true, atomic: true });
    assert.equal(await readFile(target, "utf8"), "owned");
  } finally { await rm(directory, { recursive: true, force: true }); }
});
test("publication wrapper refuses relative paths and unsupported policies before invoking a helper", async () => {
  await assert.rejects(publishEntry("relative", "/unused", { helperPath: "/not-installed" }), { code: "INVALID_ARGUMENT" });
  await assert.rejects(publishEntry("/one", "/two", { onConflict: "unknown" }), { code: "INVALID_CONFLICT_POLICY" });
  await assert.rejects(publishEntry("/same", "/same"), { code: "SAME_PATH" });
});
test("a missing helper or malformed reply is not reported as successful publication", async () => {
  const directory = await mkdtemp("/tmp/appmage-publication-");
  try {
    await assert.rejects(publishEntry(`${directory}/source`, `${directory}/target`, { helperPath: `${directory}/absent.py` }), { code: "PUBLICATION_UNAVAILABLE" });
    const bad = `${directory}/bad.py`; await writeFile(bad, 'import sys\nsys.stdout.write("invalid response")\n');
    await assert.rejects(publishEntry(`${directory}/source`, `${directory}/target`, { helperPath: bad }), { code: "OUTCOME_UNKNOWN" });
  } finally { await rm(directory, { recursive: true, force: true }); }
});
