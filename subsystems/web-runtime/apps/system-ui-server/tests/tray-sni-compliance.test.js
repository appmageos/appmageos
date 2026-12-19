// The tray's StatusNotifierItem / dbusmenu compliance suite (tests/test_tray_sni_compliance.py) runs with
// this package's tests. Spec: project/docs/architecture/design/ui/desktop-shell-integration-architecture.md,
// "System tray (StatusNotifierItem)".
import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { spawnSync } from "node:child_process";

const repositoryRoot = path.join(import.meta.dirname, "../../../../..");
const probe = spawnSync("python3", ["-c", "import dbus, gi; from gi.repository import GLib; import shutil, sys; sys.exit(0 if shutil.which('dbus-daemon') else 1)"]);

test("the tray watcher and host pass the StatusNotifierItem and dbusmenu compliance suite", { skip: probe.status !== 0 && "python-dbus, PyGObject or dbus-daemon missing" }, () => {
  const run = spawnSync("python3", ["-m", "unittest", "tests.test_tray_sni_compliance"], { cwd: repositoryRoot, encoding: "utf8", timeout: 180000 });
  assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`);
});
