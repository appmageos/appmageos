// Each rule of the deny-list finds what it names, and leaves ordinary code alone.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { RULES, SHARED_FOLDERS, violations } from "../check-security-denylist.mjs";

const app = "subsystems/web-runtime/apps/x/src/server/a.js", shell = "subsystems/web-runtime/shell/src/a.rs";
const FOUND = {
  "tls-verification-off": [[app, "tls.connect({ rejectUnauthorized: false })"], ["mkosi.extra/usr/bin/a", "curl -fsSk https://x"], ["mkosi.extra/usr/bin/a", "wget --no-check-certificate x"],
    ["mkosi.extra/a.py", "requests.get(u, verify=False)"], ["subsystems/a/src/a.rs", ".danger_accept_invalid_certs(true)"]],
  "tls-verification-choice": [[app, '{ name: "tlsVerify", type: "checkbox" }']],
  "ssh-host-key-off": [["mkosi.extra/usr/bin/a", "ssh -o StrictHostKeyChecking=no h"]],
  "development-address": [[app, 'const base = "ws://10.0.2.2:4036";']],
  "open-to-everybody": [["mkosi.extra/usr/bin/a", "find . -exec chmod 0666 {} +"], ["mkosi.extra/usr/bin/a", 'chmod 777 "$x"'], ["mkosi.extra/a.py", "os.chmod(path, 0o666)"],
    ["mkosi.extra/a.socket", "SocketMode=0666"], ["mkosi.extra/usr/lib/tmpfiles.d/a.conf", "d /var/lib/x 0777 root root -"],
    ["mkosi.postinst", "chmod 777 /var/log/x"], ["mkosi.postinst.chroot", "install -d -m 0777 /var/lib/x"], ["mkosi.extra/usr/bin/a", "mkdir -p -m 777 /var/lib/x"]],
  "shared-folder": [["mkosi.extra/usr/lib/tmpfiles.d/a.conf", "d /var/lib/new 1777 root root -"], ["mkosi.extra/usr/lib/tmpfiles.d/a.conf", "d /var/lib/appmage/wallpaper 1777 root root -"]],
  "yes-by-default": [[app, 'if (answer !== "deny") open();'], [app, 'return answer === "deny" ? { ok: false } : { ok: true };'], [app, 'action: action === "deny" ? "deny" : "allow",'],
    [app, 'if (result.decision === "deny") {\n  send({ approved: false });\n} else {\n  send({ approved: true });\n}']],
  "address-in-log": [["subsystems/web-runtime/apps/x/src/client/a.js", "this.log.warn(`Could not open ${url}:`, error);"], ["subsystems/web-runtime/apps/x/src/client/a.js", "this.log.info(`src=${item.streamUrl}`);"],
    ["subsystems/web-runtime/apps/x/src/client/a.js", 'this.log?.warn?.("not loaded", { url, error });'], ["subsystems/web-runtime/apps/system-ui-server/src/server/services/DesktopAppRegistryService.js", "this.log.info(`Opening ${url}`);"]],
  "code-from-temp": [["mkosi.extra/usr/local/bin/a", "  export LD_LIBRARY_PATH=/tmp/x/usr/lib:$LD_LIBRARY_PATH"], ["mkosi.extra/usr/local/bin/a", "export GST_PLUGIN_PATH=/var/tmp/x"], ["mkosi.extra/a.service", "Environment=PATH=/usr/bin:/tmp/bin"],
    ["mkosi.extra/a.py", 'env["LD_PRELOAD"] = "/tmp/a.so"'], [app, 'spawn(a, { env: { NODE_PATH: "/tmp/x" } })'],
    ["mkosi.extra/usr/local/bin/a", "export LD_PRELOAD=/dev/shm/a.so"], ["mkosi.extra/usr/local/bin/a", "  . /tmp/x"], ["mkosi.extra/usr/local/bin/a", 'source "/var/tmp/x"'], ["mkosi.extra/a.service", "ExecStart=/tmp/x"]],
  "fixed-temp-name": [[shell, '        .open("/tmp/shell.log")'], [shell, 'PathBuf::from(format!("/tmp/appmage-{}.sock", uid))'], [shell, 'std::env::temp_dir().join("a")'], [app, 'const dir = path.join(root || os.tmpdir(), "artifacts", "store");'],
    [app, '  "/tmp/image-cache"'], [app, 'path.join("/tmp", `state-${process.pid}.json`)'], ["mkosi.extra/a.py", 'open("/dev/shm/x")'], ["mkosi.extra/usr/bin/a", "echo x >/tmp/state"], ["mkosi.extra/usr/bin/a", "dir=/tmp/x; LD_LIBRARY_PATH=$dir y"]],
  "shell-listener": [[shell, "    let l = TcpListener::bind(address).await?;"]],
  "shared-store-reader": [[app, 'const MODELS = "/var/lib/appmage/ai-models";'], [app, "await fs.access(`/var/lib/appmage/assets/objects/sha256/${hash}`);"],
    ["mkosi.extra/usr/lib/appmage/a.py", 'pathlib.Path("/var/lib/appmage") / "ai-models"'], [app, 'path.join("/var/lib/appmage", "assets")'], [shell, 'fs::read("/var/lib/appmage/assets/x")']],
  "printer-change": [[app, 'await this._execFile("lpadmin", ["-x", name]);'], ["mkosi.extra/usr/bin/a", "cupsdisable office"], ["mkosi.extra/a.py", 'run(["/usr/bin/lpadmin", "-d", name])']],
  "portal-address": [[app, "const url = process.env.APPMAGE_PORTAL_URL;"], [app, 'fetch(given || "https://os.appmage.online")'], ["mkosi.extra/a.py", 'PORTAL = "https://os.appmage.online"'],
    ["mkosi.extra/a.py", 'os.environ.get("APPMAGE_SUBSYSTEM_UPDATE_URL")'], [app, 'const u = dev ? "x" : "https://osportal-dev.appmage.online";']],
};
const FINE = [
  ["mkosi.extra/usr/bin/a", "export PATH=/usr/bin; cp x y"], ["mkosi.extra/usr/bin/a", "# LD_LIBRARY_PATH=/tmp/x is not read"], [app, 'await mkdtemp(path.join(os.tmpdir(), "studio-"));'], [app, "const f = `/tmp/voice-${crypto.randomUUID()}.wav`;"],
  ["mkosi.extra/usr/bin/a", "d=$(mktemp -d /tmp/a.XXXXXX)"], ["mkosi.extra/a.py", 'tempfile.TemporaryDirectory(prefix="x.")'], ["scripts/a.sh", "x > /tmp/log"],
  [app, 'await this._execFile("lpoptions", ["-d", name]);'], [app, "// lpadmin is Root1's"],
  [app, '// below /var/lib/appmage/ai-models'], ["subsystems/web-runtime/apps/user-session-server/src/runtime-kit/SharedStores.js", 'x = "/var/lib/appmage/assets"'], [app, 'x = "/var/lib/appmage/wallpaper"'],
  [app, 'if (answer !== "allow") refuse();'], [app, 'return { ok: false, reason: answer === "not-asked" ? "COULD_NOT_ASK" : "DECLINED" };'], [app, 'if (base.decision !== "deny" && removes(args)) return stricter(base);'],
  [app, 'this.log.info("Opened an address", { appId });'], [app, "const text = `Open ${url}`; this.log.info(text.length);"],
  [app, '// APPMAGE_PORTAL_URL is the image\'s'], [app, '{ title: "AppMage OS", url: "https://os.appmage.online" },'], [app, 'if (host === "https://os.appmage.online") mark();'],
  [app, "tls.connect({ rejectUnauthorized: true })"], ["mkosi.extra/usr/bin/a", "curl -fsSL https://x -o k"], ["scripts/a.sh", "ssh -o StrictHostKeyChecking=no h"],
  ["mkosi.extra/usr/bin/a", "chmod 1777 /tmp/x; chmod 0755 y; chmod 0660 z"], ["mkosi.postinst", "install -d -m 1777 /tmp/x; install -d -m 0750 /var/log/x; install -m 0644 a b"], ["mkosi.extra/a.py", "os.chmod(tmp, st.st_mode & 0o777)"], ["mkosi.extra/a.py", "os.chmod(tmp, 0o1777)"],
  [shell, "// `TcpListener::bind` sets it\n#[cfg(test)]\nmod t { fn a() { TcpListener::bind(x); } }"],
];

test("every rule finds what it is for", () => {
  assert.deepEqual(Object.keys(FOUND).sort(), Object.keys(RULES).sort());
  for (const [rule, cases] of Object.entries(FOUND)) for (const [file, text] of cases) assert.ok(violations(file, text).some(v => v.rule === rule), `${rule}: ${text}`);
});
test("a folder every account may add to is named, sticky, and used", () => {
  const conf = ["subsystems/web-runtime/apps/user-session-server/systemd/user-session-runtime.tmpfiles.conf",
    ...["machine-agent", "machines", "storage-subvolumes"].map(name => `mkosi.extra/usr/lib/tmpfiles.d/appmage-${name}.conf`)]
    .map(file => readFileSync(new URL(`../../${file}`, import.meta.url), "utf8")).join("\n");
  for (const [folder, reason] of Object.entries(SHARED_FOLDERS)) {
    assert.ok(reason, folder);
    const [, mode] = new RegExp(`^[dv] ${folder} (\\d+) `, "m").exec(conf) ?? [];
    assert.equal(mode, "1777", folder);
    assert.deepEqual(violations("mkosi.extra/usr/lib/tmpfiles.d/a.conf", `d ${folder} 1777 root root -`), []);
    assert.equal(violations("mkosi.extra/usr/lib/tmpfiles.d/a.conf", `d ${folder} 0777 root root -`)[0].rule, "open-to-everybody");
  }
});
test("ordinary code passes", () => { for (const [file, text] of FINE) assert.deepEqual(violations(file, text), [], text); });
