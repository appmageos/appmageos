// `just instance auth-prompt` (scripts/just/instance-login.sh): refusals, and the stored secret never appears in
// any process's arguments, the tool's output or the runner's log; it only reaches the guest command's stdin.
// Runs against a fake instance store and a fake `run.sh` with a dummy secret in a temp dir.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const TOOL = path.join(ROOT, "scripts/just/instance.sh");
const SECRET = "dummy-secret ;$(touch /tmp/never) 'x\"";
const sha = text => createHash("sha256").update(text).digest("hex");

async function sandbox({ instances = ["default", "relcheck"], users = { default: ["alex"] } } = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "auth-prompt-host-"));
  const secrets = path.join(dir, "dev-login");
  for (const [instance, names] of Object.entries(users)) {
    await mkdir(path.join(secrets, instance), { recursive: true, mode: 0o700 });
    for (const name of names) await writeFile(path.join(secrets, instance, name), SECRET, { mode: 0o600 });
  }
  const store = path.join(dir, "store.sh");
  await writeFile(store, `#!/usr/bin/env bash\n[[ "$1" == show ]] || exit 1\nfor n in ${instances.join(" ")}; do [[ "$3" == "$n" ]] && exit 0; done\nexit 1\n`);
  // The fake runner logs its argv, its parent's argv, and a hash of its stdin; FAKE_DEV/FAKE_EXIT shape the guest.
  const run = path.join(dir, "run.sh");
  const log = path.join(dir, "run.log");
  await writeFile(run, `#!/usr/bin/env bash
{ printf 'ARGV:'; printf ' %q' "$@"; echo; printf 'PARENT:'; tr '\\0' ' ' </proc/$PPID/cmdline; echo; } >>"${log}"
input=$(cat | sha256sum | cut -d' ' -f1); echo "STDIN:$input" >>"${log}"
case "$*" in
  *"test -f /usr/lib/appmage/development-mode"*) [[ "\${FAKE_DEV:-1}" == 1 ]]; exit $? ;;
  *"os-cfg ui auth-prompt"*) echo '{"result":"authorized","actionIds":["settings.system"],"app":"Settings"}'; exit "\${FAKE_EXIT:-0}" ;;
esac
exit 99
`);
  await chmod(store, 0o755);
  await chmod(run, 0o755);
  const allowed = path.join(dir, "agent-login-instances.txt");
  await writeFile(allowed, "# test list\ndefault\n");
  return { dir, log, env: { APPMAGE_INSTANCE_STORE: store, APPMAGE_INSTANCE_RUN: run, APPMAGE_DEV_LOGIN_DIR: secrets, APPMAGE_AGENT_LOGIN_INSTANCES_FILE: allowed } };
}

function tool(box, args, env = {}) {
  return new Promise(resolve => {
    const child = spawn(TOOL, ["auth-prompt", ...args], { env: { ...process.env, ...box.env, ...env }, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    child.stdout.on("data", c => { stdout += c; });
    child.stderr.on("data", c => { stderr += c; });
    child.on("close", code => resolve({ code, stdout, stderr, argv: child.spawnargs.join(" ") }));
  });
}
const runLog = async box => readFile(box.log, "utf8").catch(() => "");

test("answers through the runner: the secret only reaches the guest command's stdin", async () => {
  const box = await sandbox();
  try {
    const r = await tool(box, ["--instance", "default", "--wait", "45", "--expect", "settings.system"]);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /"authorized"/);
    const log = await runLog(box);
    assert.match(log, /os-cfg\\? ui\\? auth-prompt\\? --user\\? alex\\? --password-stdin\\? --wait\\? 45\\? --expect\\? settings.system/);
    assert.ok(log.includes(`STDIN:${sha(SECRET)}`), "the guest command got the stored secret on stdin");
    assert.equal(log.split("\n").filter(l => l.startsWith("STDIN:")).at(0), `STDIN:${sha("")}`, "the dev-image check is sent no secret");
    for (const [where, text] of [["stdout", r.stdout], ["stderr", r.stderr], ["argv", r.argv], ["runner argv and logs", log]]) {
      assert.ok(!text.includes(SECRET) && !text.includes("dummy-secret"), `the secret is absent from ${where}`);
    }
  } finally { await rm(box.dir, { recursive: true, force: true }); }
});

test("passes the guest's outcome through: failed 1, refused 2, nothing pending 3", async () => {
  const box = await sandbox();
  try {
    for (const code of [1, 2, 3]) assert.equal((await tool(box, ["--instance", "default"], { FAKE_EXIT: String(code) })).code, code);
  } finally { await rm(box.dir, { recursive: true, force: true }); }
});

test("refuses before sending the secret anywhere", async () => {
  const box = await sandbox({ users: { default: ["alex"], relcheck: ["alex"] } });
  try {
    const cases = [
      [["--instance", "relcheck"], {}, /not an authorized dev instance/],
      [["--instance", "nosuch"], {}, /not found/],
      [["--instance", "default"], { FAKE_DEV: "0" }, /not running a development image/],
      [["--instance", "default", "--user", "guest"], {}, /no stored secret for guest.*set-login-secret/],
      [["--instance", "default", "--expect", "a;reboot"], {}, /--expect/],
      [["--instance", "default", "--wait", "9999"], {}, /--wait/],
      [["--instance", "default", "--user", "Bad User"], {}, /invalid user name/],
      [[], {}, /--instance <name> is required/],
    ];
    for (const [args, env, message] of cases) {
      const r = await tool(box, args, env);
      assert.equal(r.code, 2, `${args.join(" ")}: ${r.stderr}`);
      assert.match(r.stderr, message);
      assert.ok(!r.stderr.includes(SECRET) && !r.stdout.includes(SECRET));
    }
    assert.ok(!(await runLog(box)).includes(`STDIN:${sha(SECRET)}`), "no refused run ever streamed the secret");
  } finally { await rm(box.dir, { recursive: true, force: true }); }
});

test("no secret stored at all tells the owner to run set-login-secret", async () => {
  const box = await sandbox({ users: {} });
  try {
    const r = await tool(box, ["--instance", "default"]);
    assert.equal(r.code, 2);
    assert.match(r.stderr, /set-login-secret/);
  } finally { await rm(box.dir, { recursive: true, force: true }); }
});
