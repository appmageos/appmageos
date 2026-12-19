import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readFile, rm, chmod } from "node:fs/promises";
import { spawn } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const WRAPPER = process.env.MACHINES_WRAPPER_UNDER_TEST || fileURLToPath(new URL("../just/test-machines-live.sh", import.meta.url));
const REPORT = "QUALIFICATION-EVIDENCE-JSON";

// A fake `just` that models only the guest commands the wrapper issues and records every call in order.
const FAKE_JUST = `#!/usr/bin/env bash
set -u
state="$FAKE_DIR/state"; log="$FAKE_DIR/calls.log"
echo "$*" >> "$log"
cmd=("$@")
[[ "\${cmd[0]}" == write ]] && exit 0
# run --instance <name> -- <args...>
args=("\${cmd[@]:4}")
case "\${args[0]}" in
  id) echo alex ;;
  systemctl)
    verb="\${args[3]}"; unit="\${args[4]}"
    case "$verb" in
      show)
        if [[ -f "$state/$unit.missing" ]]; then printf 'LoadState=not-found\\nActiveState=inactive\\n'; exit 0; fi
        if [[ -f "$state/$unit.unsettled" ]]; then printf 'LoadState=loaded\\nActiveState=activating\\n'; exit 0; fi
        printf 'LoadState=loaded\\nActiveState=%s\\n' "$(cat "$state/$unit")" ;;
      start) echo "STARTED $unit" >> "$log"; [[ -f "$state/$unit.nostart" ]] || echo active > "$state/$unit" ;;
      stop)
        [[ -f "$state/$unit.failstop" ]] && { echo "STOPFAILED $unit" >> "$log"; exit 1; }
        echo "STOPPED $unit" >> "$log"; echo inactive > "$state/$unit" ;;
    esac ;;
  bun)
    echo "LIVE-RUN" >> "$log"
    # the evidence is only legitimate while the prerequisite is still active
    echo "$(cat "$state/podman.socket")" > "$FAKE_DIR/socket-during-run"
    echo ${REPORT}
    exit "\${LIVE_EXIT:-0}" ;;
esac
`;

async function run({ socket = "inactive", service = "inactive", liveExit = 0, flags = [], setup = async () => {} } = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "machines-wrapper-"));
  try {
    await mkdir(path.join(dir, "bin")); await mkdir(path.join(dir, "state"));
    await writeFile(path.join(dir, "bin/just"), FAKE_JUST); await chmod(path.join(dir, "bin/just"), 0o755);
    await writeFile(path.join(dir, "state/podman.socket"), socket);
    await writeFile(path.join(dir, "state/podman.service"), service);
    await setup(path.join(dir, "state"));
    const child = spawn("bash", [WRAPPER, "laptop", "1000", ...flags], { env: { ...process.env, PATH: `${path.join(dir, "bin")}:${process.env.PATH}`, FAKE_DIR: dir, LIVE_EXIT: String(liveExit) }, cwd: path.dirname(path.dirname(WRAPPER)) });
    let stdout = "", stderr = "";
    child.stdout.on("data", chunk => { stdout += chunk; }); child.stderr.on("data", chunk => { stderr += chunk; });
    const code = await new Promise(resolve => child.on("close", resolve));
    const calls = (await readFile(path.join(dir, "calls.log"), "utf8").catch(() => "")).split("\n").filter(Boolean);
    const final = { socket: (await readFile(path.join(dir, "state/podman.socket"), "utf8")).trim(), service: (await readFile(path.join(dir, "state/podman.service"), "utf8")).trim() };
    const during = await readFile(path.join(dir, "socket-during-run"), "utf8").then(v => v.trim(), () => null);
    return { code, stdout, stderr, calls, final, during };
  } finally { await rm(dir, { recursive: true, force: true }); }
}
const events = result => result.calls.filter(line => /^(STARTED|STOPPED|STOPFAILED|LIVE-RUN)/u.test(line));

test("inactive prerequisites are started for the run and restored afterwards, report released last", async () => {
  const result = await run();
  assert.equal(result.code, 0);
  assert.deepEqual(events(result), ["STARTED podman.socket", "STARTED podman.service", "LIVE-RUN", "STOPPED podman.socket", "STOPPED podman.service"]);
  assert.equal(result.during, "active");
  assert.deepEqual(result.final, { socket: "inactive", service: "inactive" });
  assert.match(result.stdout, new RegExp(REPORT, "u"));
});

test("pre-existing active units are neither started nor stopped", async () => {
  const result = await run({ socket: "active", service: "active" });
  assert.equal(result.code, 0);
  assert.deepEqual(events(result), ["LIVE-RUN"]);
  assert.deepEqual(result.final, { socket: "active", service: "active" });
});

test("only the inactive half is started and restored", async () => {
  const result = await run({ socket: "active", service: "inactive" });
  assert.equal(result.code, 0);
  assert.deepEqual(events(result), ["STARTED podman.service", "LIVE-RUN", "STOPPED podman.service"]);
  assert.deepEqual(result.final, { socket: "active", service: "inactive" });
});

test("a failed live run still restores prerequisites and keeps its exit code", async () => {
  const result = await run({ liveExit: 3 });
  assert.equal(result.code, 3);
  assert.deepEqual(events(result).slice(-2), ["STOPPED podman.socket", "STOPPED podman.service"]);
  assert.deepEqual(result.final, { socket: "inactive", service: "inactive" });
});

test("failed restoration fails the run and never emits the report on stdout", async () => {
  const result = await run({ setup: dir => writeFile(path.join(dir, "podman.socket.failstop"), "") });
  assert.equal(result.code, 1);
  assert.ok(events(result).includes("STOPFAILED podman.socket"));
  assert.equal(result.stdout.includes(REPORT), false);
  assert.match(result.stderr, /restoration failed/u);
  assert.match(result.stderr, /NOT a passing report/u);
});

test("missing or unsettled prerequisite units refuse before touching anything", async () => {
  for (const marker of ["podman.socket.missing", "podman.service.unsettled"]) {
    const result = await run({ setup: dir => writeFile(path.join(dir, marker), "") });
    assert.notEqual(result.code, 0, marker);
    assert.deepEqual(events(result), [], marker);
    assert.equal(result.stdout.includes(REPORT), false);
  }
});

test("a prerequisite that fails to activate is restored and refuses to run the live script", async () => {
  const result = await run({ setup: dir => writeFile(path.join(dir, "podman.service.nostart"), "") });
  assert.equal(result.code, 1);
  assert.equal(events(result).includes("LIVE-RUN"), false);
  assert.deepEqual(events(result).slice(-2), ["STOPPED podman.socket", "STOPPED podman.service"]);
  assert.deepEqual(result.final, { socket: "inactive", service: "inactive" });
});

test("arguments are validated before the guest is touched", async () => {
  const result = await run({ flags: ["--bogus", "x"] });
  assert.equal(result.code, 2);
  assert.deepEqual(result.calls, []);
});

test("preset flag is forwarded to the live script", async () => {
  const result = await run({ socket: "active", service: "active", flags: ["--vm-preset", "alpine"] });
  assert.equal(result.code, 0);
  assert.ok(result.calls.some(line => /bun \/tmp\/appmage-machines-live\.mjs 1000 --vm-preset alpine$/u.test(line)));
});
