// Boot splash handoff (appmage-plymouth-handoff): Plymouth is quit only by the
// root-owned handoff, after the first painted login/desktop frame or at its
// deadline, never by unprivileged session code (plymouthd refuses it).
// Run: node --test tests/plymouth-splash-handoff.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const handoff = path.join(root, "mkosi.extra/usr/lib/appmage/appmage-plymouth-handoff");
const read = (relative) => fs.readFileSync(path.join(root, relative), "utf8");

function fixture({ running = true } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "plymouth-handoff-"));
  const log = path.join(dir, "plymouth.log");
  const marks = path.join(dir, "marks.log");
  if (!running) fs.writeFileSync(path.join(dir, "gone"), "");
  const plymouth = path.join(dir, "plymouth");
  fs.writeFileSync(plymouth, `#!/bin/bash
if [[ "$1" == "--ping" ]]; then [[ ! -e "${dir}/gone" ]]; exit; fi
echo "$*" >> "${log}"
if [[ "$1" == "quit" ]]; then : > "${dir}/gone"; fi
exit 0
`, { mode: 0o755 });
  const mark = path.join(dir, "boot-mark");
  fs.writeFileSync(mark, `#!/bin/bash\necho "$1" >> "${marks}"\n`, { mode: 0o755 });
  const lines = (file) => (fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim().split("\n").filter(Boolean) : []);
  return {
    dir,
    calls: () => lines(log),
    marks: () => lines(marks),
    source(script) {
      const file = path.join(dir, "markers");
      fs.writeFileSync(file, `#!/bin/bash\n${script}\n`, { mode: 0o755 });
      return file;
    },
    run(args, env = {}) {
      return execFileSync("bash", [handoff, ...args], {
        env: {
          PATH: process.env.PATH,
          APPMAGE_PLYMOUTH_BIN: plymouth,
          APPMAGE_BOOT_MARK_BIN: mark,
          APPMAGE_PLYMOUTH_HANDOFF_STATE: path.join(dir, "state"),
          ...env,
        },
        encoding: "utf8",
        timeout: 20_000,
      });
    },
  };
}

test("the splash is quit only after the desktop's first painted frame", () => {
  const f = fixture();
  // Earlier markers, then a pause during which no quit may happen yet.
  const source = f.source(`
echo live-session-start
echo live-compositor-socket
sleep 1
if [[ -s "${f.dir}/plymouth.log" ]]; then echo early >> "${f.dir}/violations"; fi
echo desktop-first-paint
exec sleep 5`);
  f.run(["watch"], { APPMAGE_PLYMOUTH_HANDOFF_MARKER_SOURCE: source, APPMAGE_PLYMOUTH_HANDOFF_DEADLINE: "10" });
  assert.equal(fs.existsSync(path.join(f.dir, "violations")), false, "quit before the first painted frame");
  assert.deepEqual(f.calls(), ["quit --retain-splash"]);
  assert.deepEqual(f.marks(), ["plymouth-quit-first-paint"]);
});

test("the login screen's first frame also ends the splash", () => {
  const f = fixture();
  const source = f.source("echo greeter-compositor-socket; echo greeter-first-paint-login-page-ready; exec sleep 5");
  f.run(["watch"], { APPMAGE_PLYMOUTH_HANDOFF_MARKER_SOURCE: source, APPMAGE_PLYMOUTH_HANDOFF_DEADLINE: "10" });
  assert.deepEqual(f.calls(), ["quit --retain-splash"]);
});

test("a marker that only contains the words does not count", () => {
  const f = fixture();
  const source = f.source("echo not-desktop-first-paint; exec sleep 5");
  f.run(["watch"], { APPMAGE_PLYMOUTH_HANDOFF_MARKER_SOURCE: source, APPMAGE_PLYMOUTH_HANDOFF_DEADLINE: "1" });
  assert.deepEqual(f.marks(), ["plymouth-quit-deadline"]);
});

test("with no frame by the deadline the splash is quit and the console shown", () => {
  const f = fixture();
  const source = f.source("echo live-session-start; exec sleep 10");
  const started = Date.now();
  f.run(["watch"], { APPMAGE_PLYMOUTH_HANDOFF_MARKER_SOURCE: source, APPMAGE_PLYMOUTH_HANDOFF_DEADLINE: "1" });
  assert.ok(Date.now() - started < 5_000, "the deadline bounds the wait");
  assert.deepEqual(f.calls(), ["quit"], "nothing took the display: no retained frame");
  assert.deepEqual(f.marks(), ["plymouth-quit-deadline"]);
});

test("at the deadline after a compositor took the display the last frame is kept", () => {
  const f = fixture();
  f.run(["deactivate"], { PAM_TYPE: "open_session" });
  const source = f.source("exec sleep 10");
  f.run(["watch"], { APPMAGE_PLYMOUTH_HANDOFF_MARKER_SOURCE: source, APPMAGE_PLYMOUTH_HANDOFF_DEADLINE: "1" });
  assert.deepEqual(f.calls(), ["deactivate", "quit --retain-splash"]);
  assert.deepEqual(f.marks(), ["plymouth-deactivated", "plymouth-quit-deadline"]);
});

test("PAM deactivates only when a session opens, and never fails", () => {
  const f = fixture();
  f.run(["deactivate"], { PAM_TYPE: "close_session" });
  assert.deepEqual(f.calls(), []);
  f.run(["deactivate"], { PAM_TYPE: "open_session" });
  assert.deepEqual(f.calls(), ["deactivate"]);
  const gone = fixture({ running: false });
  gone.run(["deactivate"], { PAM_TYPE: "open_session" });
  assert.deepEqual(gone.calls(), []);
});

test("nothing is done when Plymouth is not running", () => {
  const f = fixture({ running: false });
  const source = f.source("echo desktop-first-paint");
  f.run(["watch"], { APPMAGE_PLYMOUTH_HANDOFF_MARKER_SOURCE: source });
  assert.deepEqual(f.calls(), []);
  assert.deepEqual(f.marks(), ["plymouth-handoff-not-running"]);
});

test("no unprivileged session entry point asks plymouthd to quit", () => {
  for (const file of [
    "mkosi.extra/usr/local/bin/appmage-live-session",
    "mkosi.extra/usr/lib/appmage/start-login-shell",
    "mkosi.extra/usr/local/bin/appmage-start-session",
    "subsystems/web-runtime/shell/src/login.rs",
    "subsystems/web-runtime/shell/src/desktop.rs",
  ]) {
    const code = read(file).split("\n").filter((line) => !/^\s*(#|\/\/)/.test(line)).join("\n");
    assert.doesNotMatch(code, /plymouth"?\)?[\s\S]{0,40}?\b(quit|deactivate)\b/, `${file} calls plymouth`);
  }
});

test("the stock early quit is switched off and the handoff is wired to greetd and PAM", () => {
  for (const unit of ["plymouth-quit", "plymouth-quit-wait"]) {
    assert.match(read(`mkosi.extra/usr/lib/systemd/system/${unit}.service.d/50-appmage-splash-handoff.conf`),
      /^ConditionKernelCommandLine=appmage\.plymouth-stock-quit$/m);
  }
  assert.match(read("mkosi.extra/usr/lib/systemd/system/greetd.service.d/appmage-plymouth-handoff.conf"),
    /^Wants=appmage-plymouth-handoff\.service$/m);
  assert.match(read("mkosi.extra/etc/pam.d/greetd"),
    /^session\s+optional\s+pam_exec\.so\s+quiet type=open_session \/usr\/lib\/appmage\/appmage-plymouth-handoff deactivate$/m);
});

test("both first-frame reports are written as boot-timing markers", () => {
  assert.match(read("subsystems/web-runtime/apps/system-ui-server/src/server/services/OSDesktopInitService.js"),
    /bootMark\("desktop-first-paint"\)/);
  assert.match(read("subsystems/web-runtime/shell/src/login.rs"), /format!\("greeter-first-paint-\{reason\}"\)/);
  assert.match(read("subsystems/web-runtime/shell/src/desktop.rs"), /boot_mark\("shell-desktop-first-frame"\)/);
});
