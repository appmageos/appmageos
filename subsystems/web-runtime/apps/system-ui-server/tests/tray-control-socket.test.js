// Spec: project/docs/architecture/design/ui/desktop-shell-integration-architecture.md
// "Daemon-only session endpoints": tray clicks reach the D-Bus daemon only through a 0600 Unix socket
// in the user's own runtime directory that refuses other uids; never through a TCP port.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { trayControlRequest, trayControlSocketPath } from "../src/server/helpers/tray-control.js";

const repositoryRoot = path.join(import.meta.dirname, "../../../../..");
const daemonPath = path.join(repositoryRoot, "mkosi.extra/usr/share/appmage/web-runtime/runtime/src/appmage-dbus-daemon.py");
const rpcPath = path.join(import.meta.dirname, "../src/server/rpc/DesktopWindowRpc.js");

test("the tray control socket lives in the user's runtime directory", () => {
  assert.equal(trayControlSocketPath({ XDG_RUNTIME_DIR: "/run/user/1000" }, 1000), "/run/user/1000/appmage-tray-control.sock");
  assert.equal(trayControlSocketPath({}, 1001), "/run/user/1001/appmage-tray-control.sock");
});

test("tray RPCs post to the Unix socket, not a TCP port", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tray-ctl-"));
  const socketPath = path.join(dir, "appmage-tray-control.sock");
  const seen = [];
  const server = http.createServer((req, res) => {
    let body = ""; req.on("data", c => body += c);
    req.on("end", () => { seen.push({ url: req.url, body: JSON.parse(body) }); res.end(JSON.stringify({ success: true, menu: { id: 0 } })); });
  });
  await new Promise(resolve => server.listen(socketPath, resolve));
  try {
    const res = await trayControlRequest("/interact", { service: ":1.5", action: "activate" }, { socketPath });
    assert.equal(res.status, 200);
    assert.deepEqual(seen, [{ url: "/interact", body: { service: ":1.5", action: "activate" } }]);
  } finally { server.close(); fs.rmSync(dir, { recursive: true, force: true }); }
  const missing = await trayControlRequest("/menu", {}, { socketPath: path.join(dir, "gone.sock") });
  assert.equal(missing.status, 0);
  assert.ok(missing.error);
  const rpc = fs.readFileSync(rpcPath, "utf8");
  assert.doesNotMatch(rpc, /7072/);
});

test("the D-Bus daemon serves tray control on a 0600 per-user Unix socket only", () => {
  const source = fs.readFileSync(daemonPath, "utf8");
  assert.doesNotMatch(source, /HTTPServer\(\(['"]127\.0\.0\.1['"]/);
  assert.doesNotMatch(source, /7072/);
  assert.match(source, /SO_PEERCRED/);
  const probe = `
import ast, os, sys, socket, socketserver, struct, threading, tempfile, json, time, http.client
from http.server import BaseHTTPRequestHandler
tree = ast.parse(open(sys.argv[1]).read())
keep = [n for n in tree.body if isinstance(n, (ast.FunctionDef, ast.ClassDef)) and n.name in ("tray_control_socket_path", "TrayControlServer", "ControlHttpHandler", "TrayControlHandler", "start_http_server", "run_on_main_thread")]
ns = {"os": os, "socket": socket, "socketserver": socketserver, "struct": struct, "BaseHTTPRequestHandler": BaseHTTPRequestHandler, "json": json}
exec(compile(ast.Module(body=keep, type_ignores=[]), "daemon", "exec"), ns)
d = tempfile.mkdtemp(); os.environ["XDG_RUNTIME_DIR"] = d
path = ns["tray_control_socket_path"]()
threading.Thread(target=ns["start_http_server"], daemon=True).start()
for _ in range(100):
    if os.path.exists(path): break
    time.sleep(0.05)
class C(http.client.HTTPConnection):
    def connect(self):
        self.sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM); self.sock.connect(path)
c = C("localhost"); c.request("POST", "/unknown", body=b"{}", headers={"Content-Length": "2"})
print(json.dumps({"path": os.path.basename(path), "mode": oct(os.stat(path).st_mode & 0o777), "status": c.getresponse().status}))
`;
  const run = spawnSync("python3", ["-I", "-c", probe, daemonPath], { encoding: "utf8", timeout: 20000 });
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(JSON.parse(run.stdout.trim()), { path: "appmage-tray-control.sock", mode: "0o600", status: 404 });
});
