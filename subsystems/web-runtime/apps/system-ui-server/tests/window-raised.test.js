// The shell learns that a window was brought forward, or a menu that closes gives the keys to the desktop (desktop_keys.rs).
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { mkdtemp, rm } from "node:fs/promises";
import AppMageCompositorService from "../src/server/services/AppMageCompositorService.js";

test("after focus-view the shell is told, and only then", async () => {
  const folder = await mkdtemp(path.join(os.tmpdir(), "raised-")), before = process.env.XDG_RUNTIME_DIR;
  process.env.XDG_RUNTIME_DIR = folder;
  const told = [];
  const shell = http.createServer((request, response) => { told.push(`${request.method} ${request.url}`); response.end("{}"); });
  let focused = true;
  const compositor = net.createServer((socket) => socket.on("error", () => {}).once("data", () => {
    const body = Buffer.from(JSON.stringify({ focused })), size = Buffer.alloc(4);
    size.writeUInt32LE(body.length);
    socket.write(Buffer.concat([size, body]));
  }));
  try {
    await new Promise((resolve) => shell.listen(path.join(folder, "appmage-windows.sock"), resolve));
    await new Promise((resolve) => compositor.listen(path.join(folder, "wayfire.socket"), resolve));
    const service = new AppMageCompositorService({}, { socketPath: path.join(folder, "wayfire.socket") });
    assert.deepEqual(await service.call("appmage/focus-view", { id: 5 }), { focused: true });
    assert.deepEqual(told, ["POST /raised"]);
    await service.call("appmage/get-state");
    focused = false;
    await service.call("appmage/focus-view", { id: 6 });
    assert.equal(told.length, 1);
    await new Promise((resolve) => shell.close(resolve));
    focused = true;
    assert.equal((await service.call("appmage/focus-view", { id: 5 })).focused, true, "without the shell the window still comes forward");
  } finally {
    shell.close(); compositor.close();
    if (before === undefined) delete process.env.XDG_RUNTIME_DIR; else process.env.XDG_RUNTIME_DIR = before;
    await rm(folder, { recursive: true, force: true });
  }
});
