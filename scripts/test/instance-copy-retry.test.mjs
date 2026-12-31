// One dropped connection during `just write` ended a whole live run with 26 failures. A copy is tried once more; any other
// failure is told at once.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, copyFile, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

test("a dropped connection is tried once more, any other failure isn't", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "appmage-copy-"));
  try {
    for (const folder of ["scripts/just", "scripts/lib", "bin"]) await mkdir(path.join(root, folder), { recursive: true });
    for (const file of ["scripts/just/write.sh", "scripts/lib/instance-args.sh"]) await copyFile(file, path.join(root, file));
    await writeFile(path.join(root, "scripts/lib/instance-store.sh"), `#!/bin/sh\necho '{"type":"vm","pid":${process.pid},"sshPort":2222}'\n`, { mode: 0o755 });
    await writeFile(path.join(root, "scripts/lib/ssh-control.sh"), "ssh_control_connect() { :; }\nssh_control_options() { :; }\nssh_control_target() { echo root@fixture; }\n");
    await writeFile(path.join(root, "bin/scp"), '#!/bin/bash\necho copy >> "$COUNTER"\ncodes=($CODES); exit "${codes[$(($(wc -l < "$COUNTER") - 1))]}"\n', { mode: 0o755 });
    await writeFile(path.join(root, "file"), "text");
    for (const [codes, status, copies] of [["0", 0, 1], ["255 0", 0, 2], ["255 255", 255, 2], ["1", 1, 1]]) {
      const counter = path.join(root, `copies-${codes.replace(" ", "-")}`);
      const result = spawnSync("bash", [path.join(root, "scripts/just/write.sh"), "--instance", "fixture", "/tmp/file", path.join(root, "file")],
        { env: { ...process.env, APPMAGE_RUN_VIA: "", PATH: `${root}/bin:${process.env.PATH}`, COUNTER: counter, CODES: codes }, encoding: "utf8" });
      assert.equal(result.status, status, `${codes}: ${result.stderr}`);
      assert.equal((await readFile(counter, "utf8")).split("copy").length - 1, copies, codes);
    }
  } finally { await rm(root, { recursive: true, force: true }); }
});
