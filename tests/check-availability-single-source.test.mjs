// The static check that keeps one connectivity signal.
import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { scan, SIGNAL_FILES } from "../scripts/check-availability-single-source.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const RETIRED = ["network", "connectivity", "changed"].join("-");
const APP = "subsystems/web-runtime/apps/example/src/client/components/Thing.js";

test("ad hoc online checks are refused outside the signal's own files", () => {
  const cases = [
    [APP, "if (!navigator.onLine) return;"],
    [APP, "window.addEventListener('offline', stop);"],
    [APP, 'import dns from "node:dns/promises";'],
    [APP, 'const { resolve } = await import("dns/promises");'],
    [APP, `socket.on("${RETIRED}", refresh);`],
    ["mkosi.extra/usr/lib/appmage/thing.py", 'value = props.Get("org.freedesktop.NetworkManager", "Connectivity")'],
    ["mkosi.extra/usr/lib/appmage/thing.py", "socket.gethostbyname('example.org')"],
    ["scripts/thing.sh", "nmcli networking connectivity check"],
  ];
  for (const [file, line] of cases) assert.equal(scan(file, `const a = 1;\n${line}\n`).length, 1, line);
});

test("an explicit reason on the line or the line above lets a real use through; a bare marker does not", () => {
  assert.deepEqual(scan(APP, '// availability-single-source: resolves a host to refuse private addresses\nimport dns from "node:dns";'), []);
  assert.deepEqual(scan(APP, 'import dns from "node:dns"; // availability-single-source: SSRF guard resolving a host'), []);
  assert.equal(scan(APP, '// availability-single-source: x\nimport dns from "node:dns";').length, 1);
});

test("comments, tests and the signal's own files are not scanned", () => {
  assert.deepEqual(scan(APP, "// never use navigator.onLine here"), []);
  assert.deepEqual(scan("subsystems/web-runtime/apps/example/tests/a.test.js", "navigator.onLine"), []);
  for (const file of SIGNAL_FILES) assert.deepEqual(scan(file, "navigator.onLine"), [], file);
});

test("the repository passes the check", async () => {
  const { stdout } = await promisify(execFile)(process.execPath, ["scripts/check-availability-single-source.mjs"], { cwd: root });
  assert.match(stdout, /no ad hoc online checks/);
});
