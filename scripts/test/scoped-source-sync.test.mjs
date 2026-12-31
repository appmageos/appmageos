import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readFile, chmod, rm } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import path from "node:path";
const exec = promisify(execFile);
const helper = path.resolve("scripts/lib/scoped-source-sync.sh");
test("retired desktop migration scopes refuse before lock/transport and point to manifest sync", async () => {
  const source = await readFile("scripts/sync-all.sh", "utf8");
  assert.ok(source.indexOf("--desktop-audio-only|--desktop-popovers-only|--desktop-widgets-only)") < source.indexOf("exec 9>"));
  for (const flag of ["--desktop-audio-only", "--desktop-popovers-only", "--desktop-widgets-only"]) {
    for (const extra of [[], ["-a"], ["--no-restart"], ["--instance", "nonexistent-test-instance"]]) {
      await assert.rejects(exec("bash", ["scripts/sync-all.sh", flag, ...extra]), error => {
        assert.equal(error.code, 2); assert.match(error.stderr, /Retired desktop migration scope/);
        assert.match(error.stderr, /--app org.appmage.DesktopShell --shared-component-api/);
        return true;
      });
    }
  }
});
test("sync help exposes fixed scopes without acquiring deployment lock or contacting an instance", async () => {
  const source = await readFile("scripts/sync-all.sh", "utf8");
  const prefix = source.slice(0, source.indexOf('# Different machines'));
  for (const flag of ["--help", "-h"]) {
    const { stdout } = await exec("bash", ["-c", `${prefix}\nprintf 'LOCK_REACHED\\n'`, "help", flag]);
    assert.equal(stdout.includes("--desktop-widgets-only"), false); assert.ok(stdout.includes("--app <app-id>"));
    assert.equal(stdout.includes("--terminal-native"), false);
    assert.equal(stdout.includes("LOCK_REACHED"), false);
  }
});
test("packaged Terminal/Text Editor reject removed fixed/native flags before transport", async () => {
  const source = await readFile("scripts/sync-all.sh", "utf8");
  const parse = source.slice(source.indexOf("SKIP_COMPILE=0"), source.indexOf("# Resolve target instance"));
  for (const args of [["--terminal-native"], ["--app-contract-only", "terminal"], ["--app-contract-only", "text-editor"]]) {
    await assert.rejects(exec("bash", ["-c", `set -euo pipefail\nsync_usage() { :; }\n${parse}\nprintf 'TRANSPORT_REACHED\\n'`, "scope", ...args]), error => [1, 2].includes(error.code) && /Unknown option|is packaged/u.test(error.stderr) && !error.stdout.includes("TRANSPORT_REACHED"));
  }
});
test("retired shared-tabs rejects before transport and directs shared changes to package sync", async () => {
  const source = await readFile("scripts/sync-all.sh", "utf8");
  const parse = source.slice(source.indexOf("SKIP_COMPILE=0"), source.indexOf("# Resolve target instance"));
  for (const args of [["--shared-tabs"], ["--shared-tabs", "--agent-control-only"], ["--shared-tabs", "--app-contract-only", "files"]]) {
    await assert.rejects(exec("bash", ["-c", `set -euo pipefail\n${parse}\nprintf 'TRANSPORT_REACHED\\n'`, "scope", ...args]), error => error.code === 2 && /shared-tabs is retired/u.test(error.stderr) && !error.stdout.includes("TRANSPORT_REACHED"));
  }
});
test("native Files tool preparation remains pinned, not a rolling guest package upgrade", async () => {
  const prepare = await readFile("scripts/lib/prepare-native-file-search.sh", "utf8");
  assert.ok(prepare.includes("ensure-shell-builder.sh"));
  assert.ok(prepare.includes("pacman -Sw --noconfirm --cachedir /out/packages fd ripgrep"));
  assert.equal(/pacman -Sy|pacman -Syu|curl|wget/u.test(prepare), false);
});
test("app contract scope rejects unknown, repeated and mixed deployment requests before transport", async () => {
  const source = await readFile("scripts/sync-all.sh", "utf8");
  const parse = source.slice(source.indexOf("SKIP_COMPILE=0"), source.indexOf("# Resolve target instance"));
  for (const extra of [["-a"], ["--desktop-popovers-only"], ["--screenshot-only"], ["--machines-only"], ["--agent-control-only"], ["--streaming-only"], ["--no-restart"], ["--restart-session"], ["--app-contract-only", "terminal"]]) {
    await assert.rejects(exec("bash", ["-c", `set -euo pipefail\n${parse}\nprintf 'TRANSPORT_REACHED\\n'`, "scope", "--app-contract-only", "files", ...extra]), error => {
      assert.equal(error.code, 2); assert.equal(error.stdout.includes("TRANSPORT_REACHED"), false); return true;
    });
  }
  for (const args of [["--app-contract-only"], ["--app-contract-only", "browser"]]) {
    await assert.rejects(exec("bash", ["-c", `set -euo pipefail\n${parse}`, "scope", ...args]), error => error.code === 2);
  }
});
test("Files fixed scope refuses before transport and cannot deploy removed flat source", async () => {
  const source = await readFile("scripts/sync-all.sh", "utf8");
  const parse = source.slice(source.indexOf("SKIP_COMPILE=0"), source.indexOf("# Resolve target instance"));
  await assert.rejects(exec("bash", ["-c", `set -euo pipefail\n${parse}\nprintf 'TRANSPORT_REACHED\\n'`, "scope", "--app-contract-only", "files"]), error => error.code === 2 && /Files is packaged; use --app org.appmage.Files/u.test(error.stderr) && !error.stdout.includes("TRANSPORT_REACHED"));
  assert.equal(/APP_CONTRACT_SCOPE|FilesFeature\.js|FilesCommandRegistry\.js|components\/OsFileManagerApp\.js/u.test(source), false);
});
test("shell ownership removes fixed copy lists rather than leaving removed flat-source deployment branches", async () => {
  const source = await readFile("scripts/sync-all.sh", "utf8");
  assert.doesNotMatch(source, /DESKTOP_(?:AUDIO|POPOVERS|WIDGETS)_ONLY/);
  assert.doesNotMatch(source, /src\/client\/components\/(?:OsDesktopRoot|OsDesktopCanvas|OsSystemOverlay|panel-applets\/CloudSyncOverlay)\.js/);
});
test("Screenshot retired scope rejects before transport and directs callers to its package", async () => {
  const source = await readFile("scripts/sync-all.sh", "utf8");
  const parse = source.slice(source.indexOf("SKIP_COMPILE=0"), source.indexOf("# Resolve target instance"));
  assert.ok(parse.includes("--screenshot-only)"));
  for (const option of ["-a", "--app-only", "--machines-only", "--machines-native", "--agent-control-only", "--streaming-only", "--no-restart", "--restart-session"]) {
    await assert.rejects(exec("bash", ["-c", `set -euo pipefail\n${parse}\nprintf 'TRANSPORT_REACHED\\n'`, "scope", "--screenshot-only", option]), error => {
      assert.equal(error.code, 2);
      assert.match(error.stderr, /Screenshot is packaged; use --app org.appmage.Screenshot/u);
      assert.equal(error.stdout.includes("TRANSPORT_REACHED"), false);
      return true;
    });
  }
  await assert.rejects(exec("bash", ["-c", `set -euo pipefail\n${parse}\nprintf 'TRANSPORT_REACHED\\n'`, "scope", "--screenshot-only", "--instance", "laptop"]),
    error => error.code === 2 && /Screenshot is packaged/u.test(error.stderr) && !error.stdout.includes("TRANSPORT_REACHED"));
  await assert.rejects(exec("bash", ["-c", `set -euo pipefail\n${parse}\nprintf 'TRANSPORT_REACHED\\n'`, "scope", "--agent-control-only"]),
    error => error.code === 2 && /retired flat app paths/u.test(error.stderr) && !error.stdout.includes("TRANSPORT_REACHED"));
});
test("Retired Screenshot/agent-control branches cannot copy removed flat components", async () => {
  const source = await readFile("scripts/sync-all.sh", "utf8");
  assert.equal(source.includes('if [[ "$SCREENSHOT_ONLY" -eq 1 ]]; then'), false);
  assert.equal(source.includes('if [[ "$AGENT_CONTROL_ONLY" -eq 1 ]]; then'), false);
});
test("manifest preflight stops before deployment and is ordered before unmerge", async () => {
  const root = await mkdtemp("/tmp/appmage-preflight-test-");
  try {
    const source = await readFile("scripts/sync-all.sh", "utf8");
    const definition = source.match(/validate_agent_platform_assets\(\) \{\n([\s\S]*?)\n\}/u)?.[1];
    assert.ok(definition);
    assert.ok(source.indexOf("\nvalidate_agent_platform_assets\n") < source.indexOf('"test -f /usr/lib/appmage/development-mode && systemd-sysext unmerge"'));
    const { stdout: rules } = await exec("bash", ["scripts/check-source-rules.sh", "--list"]);
    assert.match(rules, /^generate-agent-catalogue\.mjs/mu);
    const checks = path.join(root, "scripts/check-source-rules.sh"); await mkdir(path.dirname(checks));
    await writeFile(checks, '#!/bin/bash\necho "fixture manifest stale" >&2; exit 23\n');
    await chmod(checks, 0o755);
    const script = path.join(root, "preflight.sh");
    await writeFile(script, `set -euo pipefail\nsource_rules_passed=""\nvalidate_agent_platform_assets() {\n${definition}\n}\nvalidate_agent_platform_assets\nprintf 'DEPLOYMENT_REACHED\\n'\n`);
    await assert.rejects(exec("bash", [script], { cwd: root }), error => {
      assert.equal(error.code, 23); assert.match(error.stderr, /fixture manifest stale/u); assert.equal(error.stdout.includes("DEPLOYMENT_REACHED"), false); return true;
    });
  } finally { await rm(root, { recursive: true, force: true }); }
});
test("runtime refresh failure reports the exact step and preserves its exit status", async () => {
  const root = await mkdtemp("/tmp/appmage-refresh-test-");
  try {
    const source = await readFile("scripts/sync-all.sh", "utf8");
    const body = source.match(/refresh_guest_runtime_namespaces\(\) \{[\s\S]*?<<'EOF'\n([\s\S]*?)\nEOF/u)?.[1];
    assert.ok(body, "Production refresh block must be tested");
    const bin = path.join(root, "bin"); await mkdir(bin);
    for (const [name, content] of [["id", "exit 1"], ["systemctl", "exit 23"]]) {
      await writeFile(path.join(bin, name), `#!/bin/bash\n${content}\n`); await chmod(path.join(bin, name), 0o755);
    }
    const script = path.join(root, "refresh.sh"); await writeFile(script, body);
    await assert.rejects(exec("bash", [script], { env: { ...process.env, PATH: `${bin}:/usr/bin:/bin` } }), error => {
      assert.equal(error.code, 23);
      assert.match(error.stderr, /runtime refresh failed at line \d+ with status 23: systemctl restart user-session-gateway.service/u);
      return true;
    });
  } finally { await rm(root, { recursive: true, force: true }); }
});
test("runtime refresh ends a retired (masked) session server and restarts the others", async () => {
  const root = await mkdtemp("/tmp/appmage-refresh-masked-test-");
  try {
    const source = await readFile("scripts/sync-all.sh", "utf8");
    const body = source.match(/refresh_guest_runtime_namespaces\(\) \{[\s\S]*?<<'EOF'\n([\s\S]*?)\nEOF/u)?.[1];
    assert.ok(body, "Production refresh block must be tested");
    const bin = path.join(root, "bin"), log = path.join(root, "calls.log"); await mkdir(bin);
    const systemctl = `printf '%s\\n' "$*" >> "${log}"
case "$*" in
  "list-units "*) printf '%s\\n' "user-session-server@0.service loaded active running" "user-session-server@947.service loaded active running";;
  "is-enabled user-session-server@0.service") echo masked; exit 1;;
  "is-enabled "*) echo static;;
  "restart user-session-server@0.service") exit 1;;
esac`;
    for (const [name, content] of [["id", "exit 1"], ["getent", "exit 0"], ["pgrep", "exit 1"], ["systemctl", systemctl]]) {
      await writeFile(path.join(bin, name), `#!/bin/bash\n${content}\n`); await chmod(path.join(bin, name), 0o755);
    }
    const script = path.join(root, "refresh.sh"); await writeFile(script, body);
    await exec("bash", [script], { env: { ...process.env, PATH: `${bin}:/usr/bin:/bin` } });
    const calls = (await readFile(log, "utf8")).split("\n");
    assert.ok(calls.includes("stop user-session-server@0.service"));
    assert.equal(calls.includes("restart user-session-server@0.service"), false);
    assert.ok(calls.includes("restart user-session-server@947.service"));
  } finally { await rm(root, { recursive: true, force: true }); }
});
test("scoped sync copies every file even when transport drains stdin and rg is unavailable", async () => {
  const root = await mkdtemp("/tmp/appmage-sync-test-");
  try {
    const bin = path.join(root, "bin"); await mkdir(bin);
    await writeFile(path.join(bin, "just"), '#!/bin/bash\nwhile IFS= read -r line; do :; done\nprintf "%s\\n" "$1:$5"\n');
    await chmod(path.join(bin, "just"), 0o755);
    await writeFile(path.join(bin, "rg"), '#!/bin/bash\necho "rg unavailable" >&2\nexit 127\n');
    await chmod(path.join(bin, "rg"), 0o755);
    const base = path.join(root, "source"); await mkdir(path.join(base, "scope/nested"), { recursive: true });
    for (const name of ["a.js", "b space.js", "nested/c.js"]) await writeFile(path.join(base, "scope", name), "fixture");
    const { stdout } = await exec("bash", ["-c", 'source "$1"; sync_source_directory "$2" scope /guest test', "test", helper, base], { env: { ...process.env, PATH: `${bin}:/usr/bin:/bin` } });
    const writes = stdout.trim().split("\n").filter(line => line.startsWith("write:"));
    assert.equal(writes.length, 3);
    assert.ok(writes.some(line => line.endsWith("b space.js")));
    assert.ok(writes.some(line => line.endsWith("nested/c.js")));
    await assert.rejects(exec("bash", ["-c", 'source "$1"; sync_source_directory "$2" missing /guest test', "test", helper, base], { env: { ...process.env, PATH: `${bin}:/usr/bin:/bin` } }), /Missing scoped source directory/);
  } finally { await rm(root, { recursive: true, force: true }); }
});
