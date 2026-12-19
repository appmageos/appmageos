// appmage-remote-sessionctl picks the desktop compositor's socket (the lowest wayland-N) under
// `set -euo pipefail`. A `find` over the runtime dir exits 1 on the xdg-document-portal mount
// (<runtime>/doc is unreadable even for root), which ended every media worker silently with
// status 1: MageLink showed "waiting for remote worker" forever (2026-12-08). The stand-in `find`
// below behaves like that mount does.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT = path.resolve(here, "../../../../../mkosi.extra/usr/lib/appmage/appmage-remote-sessionctl");

function helperSource() {
  const text = fs.readFileSync(SCRIPT, "utf8");
  const match = text.match(/^session_wayland_socket\(\) \{[\s\S]*?^\}/mu);
  assert.ok(match, "session_wayland_socket is defined");
  return match[0];
}

const listen = (file) => new Promise((resolve) => { const s = net.createServer().listen(file, () => resolve(s)); });

test("sessionctl: the lowest wayland-N socket is found even when find would fail on the portal mount", async () => {
  const runtime = fs.mkdtempSync(path.join(os.tmpdir(), "sessionctl-runtime-"));
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), "sessionctl-bin-"));
  const servers = [];
  try {
    for (const name of ["wayland-10", "wayland-2", "wayland-1"]) servers.push(await listen(path.join(runtime, name)));
    fs.writeFileSync(path.join(runtime, "wayland-1.lock"), "");
    fs.writeFileSync(path.join(runtime, "wayland-0"), "not a socket");
    // find that lists what it can and then fails, like the unreadable <runtime>/doc mount
    fs.writeFileSync(path.join(bin, "find"), `#!/bin/sh\n/usr/bin/find "$@"\necho "find: '$1/doc': Permission denied" >&2\nexit 1\n`);
    fs.chmodSync(path.join(bin, "find"), 0o755);
    const script = `set -euo pipefail\n${helperSource()}\nsock="$(session_wayland_socket "$1")"\nprintf 'got:%s' "$sock"\n`;
    const out = execFileSync("bash", ["-c", script, "sessionctl-test", runtime], { env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } }).toString();
    assert.equal(out, `got:${path.join(runtime, "wayland-1")}`);
    const empty = fs.mkdtempSync(path.join(os.tmpdir(), "sessionctl-empty-"));
    const none = execFileSync("bash", ["-c", script, "sessionctl-test", empty], { env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } }).toString();
    assert.equal(none, "got:", "no socket is an empty answer, not a failure");
    fs.rmSync(empty, { recursive: true, force: true });
  } finally {
    for (const s of servers) s.close();
    fs.rmSync(runtime, { recursive: true, force: true });
    fs.rmSync(bin, { recursive: true, force: true });
  }
});
