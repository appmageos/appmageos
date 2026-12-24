// The shell's window list and window actions reach the session server over a socket of this account only, and no
// part of either side opens a network port for them.
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { askWindowBridge, openWindowStream, windowBridgePath } from "../src/server/desktop/WindowBridge.js";

const read = (file) => readFile(new URL(file, import.meta.url), "utf8");

test("the bridge is in the session's runtime folder, never on a network port", async () => {
  assert.equal(windowBridgePath({ XDG_RUNTIME_DIR: "/run/user/1005" }), "/run/user/1005/appmage-windows.sock");
  assert.equal(windowBridgePath({}, 1006), "/run/user/1006/appmage-windows.sock");
  const shell = await read("../../../shell/src/toplevel.rs");
  assert.match(shell, /const BRIDGE_SOCKET: &str = "appmage-windows\.sock";/);
  assert.match(shell, /from_mode\(0o600\)/);
  for (const source of [shell, await read("../src/server/services/DesktopWindowService.js")]) assert.doesNotMatch(source, /7081|TcpListener|Access-Control-Allow-Origin/);
});

test("lists, actions with their refusals, and a shell that does not answer", async (t) => {
  const folder = await mkdtemp(path.join(os.tmpdir(), "bridge-"));
  const socketPath = path.join(folder, "windows.sock");
  const seen = [];
  const server = http.createServer(async (request, response) => {
    let text = "";
    for await (const part of request) text += part;
    seen.push([request.method, request.url, text && JSON.parse(text)]);
    if (request.url === "/hangs") return;
    response.writeHead(request.url === "/action" ? 409 : 200, { "content-type": "application/json" });
    response.end(JSON.stringify(request.url === "/action" ? { ok: false, code: "STALE_TARGET" } : [{ id: "w1", title: "Über" }]));
  });
  await new Promise((done) => server.listen(socketPath, done));
  t.after(async () => { server.closeAllConnections(); server.close(); await rm(folder, { recursive: true }); });
  assert.deepEqual(await askWindowBridge("/toplevels", { socketPath }), { ok: true, status: 200, value: [{ id: "w1", title: "Über" }] });
  assert.deepEqual(await askWindowBridge("/action", { socketPath, body: { id: "w1", action: "close" } }), { ok: false, status: 409, value: { ok: false, code: "STALE_TARGET" } });
  assert.deepEqual(seen, [["GET", "/toplevels", ""], ["POST", "/action", { id: "w1", action: "close" }]]);
  await assert.rejects(askWindowBridge("/hangs", { socketPath, timeoutMs: 100 }));
  await assert.rejects(askWindowBridge("/toplevels", { socketPath: path.join(folder, "none.sock") }));
  const stream = openWindowStream(path.join(folder, "none.sock"));
  await new Promise((done) => stream.once("error", done));
});
