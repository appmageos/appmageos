// Login history survives on release images, which store notice and above.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const script = path.join(root, "mkosi.extra/usr/lib/appmage/appmage-login-record");

/** Runs the script the way pam_exec does, with `logger` replaced by one that keeps its input. */
function record(env, loggerBody = 'cat > "$OUT"') {
  const dir = mkdtempSync(path.join(tmpdir(), "login-record-"));
  try {
    const out = path.join(dir, "record");
    writeFileSync(path.join(dir, "logger"), `#!/bin/sh\n${loggerBody}\n`);
    chmodSync(path.join(dir, "logger"), 0o755);
    const run = spawnSync(script, [], { encoding: "utf8", env: { PATH: `${dir}:/usr/bin:/bin`, OUT: out, ...env } });
    assert.equal(run.status, 0, run.stderr);
    return existsSync(out) ? readFileSync(out, "utf8") : null;
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
const desk = { PAM_SERVICE: "greetd", PAM_USER: "anna", XDG_SEAT: "seat0", XDG_SESSION_ID: "5" };

test("a sign-in and a sign-out are each one notice record with account, place and session", () => {
  const opened = record({ ...desk, PAM_TYPE: "open_session" });
  assert.match(opened, /^MESSAGE=anna signed in \(seat0\)$/mu);
  assert.match(opened, /^PRIORITY=5$/mu);
  assert.match(opened, /^APPMAGE_EVENT=session\.signed-in$/mu);
  assert.match(opened, /^APPMAGE_LOGIN_SESSION=5$/mu);
  assert.match(record({ ...desk, PAM_TYPE: "close_session" }), /^MESSAGE=anna signed out \(seat0\)$/mu);
});

test("a remote sign-in says remote, with the address only when it is known", () => {
  const remote = { PAM_SERVICE: "appmage-remote", PAM_USER: "anna", PAM_TYPE: "open_session" };
  assert.match(record({ ...remote, PAM_RHOST: "0.0.0.0" }), /^MESSAGE=anna signed in \(remote\)$/mu);
  assert.match(record({ ...remote, PAM_RHOST: "192.0.2.7" }), /^MESSAGE=anna signed in \(remote 192\.0\.2\.7\)$/mu);
});

test("the login screen's own session and other PAM phases are not recorded", () => {
  assert.equal(record({ ...desk, PAM_USER: "greeter", PAM_TYPE: "open_session" }), null);
  assert.equal(record({ ...desk, PAM_TYPE: "auth" }), null);
});

test("values from the environment cannot add fields, and nothing else in it is logged", () => {
  const text = record({ ...desk, PAM_TYPE: "open_session", XDG_SEAT: "seat0\nPRIORITY=0\nX=$(id)", PASSWORD: "canary" });
  assert.equal(text.match(/^PRIORITY=/gmu).length, 1);
  assert.doesNotMatch(text, /canary|uid=|^X=/mu);
});

test("a broken logger never fails a login", () => { assert.equal(record({ ...desk, PAM_TYPE: "open_session" }, "exit 1"), null); });

test("both sign-in stacks run it after logind registered the session, and cannot be blocked by it", () => {
  for (const [file, before] of [["greetd", "pam_systemd.so"], ["appmage-remote", "system-local-login"]]) {
    const lines = readFileSync(path.join(root, "mkosi.extra/etc/pam.d", file), "utf8").split("\n").filter((line) => /^-?session/u.test(line));
    const at = lines.findIndex((line) => /^session\s+optional\s+pam_exec\.so\s+quiet \/usr\/lib\/appmage\/appmage-login-record$/u.test(line));
    assert.ok(at > lines.findIndex((line) => line.includes(before)) && at > 0, file);
  }
});
