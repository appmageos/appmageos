import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";
import { LinuxBox } from "../../src/server/services/machines/boxes/LinuxBox.js";

const exec = promisify(execFile);

export function testStore(store) {
  assert.ok(path.isAbsolute(store) && process.getuid() >= 1000);
  const podmanArgs = ["--root", path.join(store, "store"), "--runroot", path.join(store, "run"), "--storage-driver", "overlay"];
  return new LinuxBox({ networkBackend: process.env.APPMAGE_BOX_TEST_NETWORK || "pasta", podmanArgs, scratch: store, bun: process.execPath, run: (args, maxBuffer = 4 * 1024 ** 2) => {
    assert.notEqual(args[0], "build");
    return exec("/usr/bin/podman", ["--remote=false", ...podmanArgs, ...args], { timeout: 180000, maxBuffer });
  } });
}
