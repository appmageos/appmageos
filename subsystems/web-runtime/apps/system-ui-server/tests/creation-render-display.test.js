// The creation run check's private display must never appear as
// $XDG_RUNTIME_DIR/wayland-N, where appmage-remote-sessionctl discovers the person's compositor
// and imports it into the user manager (that pointed the screencast portal at Studio's invisible
// display before 669b64d0). The socket lives in a private 0700 directory, as an absolute path.
import test from "node:test";
import assert from "node:assert/strict";
import { chmod, mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { startDisplay } from "../src/server/creations/CreationRender.js";

// A stand-in compositor on PATH: binds wayland-7 in whatever XDG_RUNTIME_DIR it is given, like wayfire.
const FAKE_WAYFIRE = `#!/usr/bin/env node
const net = require("node:net");
const path = require("node:path");
const sock = path.join(process.env.XDG_RUNTIME_DIR, "wayland-7");
net.createServer().listen(sock, () => console.log("Using socket name wayland-7"));
process.on("SIGTERM", () => process.exit(0));
`;

test("the run check's headless display binds its socket in a private directory, not beside the person's compositor", async () => {
  const runtimeDir = await mkdtemp(path.join(os.tmpdir(), "creation-runtime-"));
  const bin = await mkdtemp(path.join(os.tmpdir(), "creation-fake-wayfire-"));
  await writeFile(path.join(bin, "wayfire"), FAKE_WAYFIRE);
  await chmod(path.join(bin, "wayfire"), 0o755);
  const savedPath = process.env.PATH;
  process.env.PATH = `${bin}:${savedPath}`;
  let display;
  try {
    display = await startDisplay({ width: 64, height: 64, runtimeDir, startTimeoutMs: 10000 });
    const top = await readdir(runtimeDir);
    assert.deepEqual(top.filter((name) => /^wayland-\d+$/u.test(name)), []);   // invisible to `find $XDG_RUNTIME_DIR -maxdepth 1 -name 'wayland-*'`
    assert.ok(path.isAbsolute(display.socket), `socket is an absolute path: ${display.socket}`);
    assert.equal(path.dirname(path.dirname(display.socket)), runtimeDir);
    assert.equal((await stat(path.dirname(display.socket))).mode & 0o777, 0o700);
    assert.equal(display.runtimeDir, runtimeDir);                               // clients keep the person's runtime dir
  } finally {
    process.env.PATH = savedPath;
    await display?.stop();
    assert.deepEqual(await readdir(runtimeDir).catch(() => []), []);              // private directory removed on stop
    await rm(runtimeDir, { recursive: true, force: true });
    await rm(bin, { recursive: true, force: true });
  }
});
