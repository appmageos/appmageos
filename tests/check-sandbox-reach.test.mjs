// The gate on what an installed app can reach (scripts/check-sandbox-reach.mjs, TASK-1005).
import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { POLICY_PATH, listProblems, manifestProblems, problemsOf, scanSource, unitStarts, userUnitsIn } from "../scripts/check-sandbox-reach.mjs";
import { sandboxArgs } from "../subsystems/web-runtime/apps/system-ui-server/src/server/app-runtime/AppSandbox.js";
import { APP_PERMISSIONS } from "../subsystems/web-runtime/apps/system-ui-server/src/server/permissions/AppPermissions.js";
import { readAgentSources } from "../scripts/lib/agent-catalogue-sources.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const policy = JSON.parse(await readFile(path.join(root, POLICY_PATH), "utf8"));
const { methods } = await readAgentSources(root, "rpc");
const SERVER = "subsystems/web-runtime/apps/system-ui-server/src/server";

test("this repository passes, and the build, sync and test runs call the gate", async () => {
  const { stdout } = await promisify(execFile)(process.execPath, [path.join(root, "scripts/check-sandbox-reach.mjs")]);
  assert.match(stdout, /all as reviewed/u);
  for (const script of ["scripts/build-os.sh", "scripts/sync-all.sh", "scripts/test-all.sh"]) {
    assert.match(await readFile(path.join(root, script), "utf8"), /^\s*scripts\/check-source-rules\.sh/mu, script);
  }
  const { stdout: rules } = await promisify(execFile)("bash", [path.join(root, "scripts/check-source-rules.sh"), "--list"]);
  assert.match(rules, /^check-sandbox-reach\.mjs/mu);
});

test("a setting added, dropped or loosened in the unit fails", () => {
  const changed = (edit) => problemsOf(policy, { methods, render: (app, places) => edit(sandboxArgs(app, places), app) }).join("\n");
  assert.match(changed((args) => args.map((a) => a.replace("BindPaths=", "BindPaths=/run/example:/run/example "))), /BindPaths=\/run\/example:\/run\/example", which is not in the policy/u);
  assert.match(changed((args) => args.filter((a) => a !== "--property=PrivateNetwork=yes")), /lacks "PrivateNetwork=yes"/u);
  assert.match(changed((args) => args.filter((a) => a !== "-i")), /lacks "command=\/usr\/bin\/env -i/u);
  assert.match(changed((args) => args.toSpliced(args.indexOf("-i") + 1, 0, "EXTRA=1")), /EXTRA=1, which is not in the policy/u);
});

test("an exception for one app fails", () => {
  const found = problemsOf(policy, { methods, render: (app, places) => sandboxArgs(app, places).filter((a) => app.id !== "com.example.Everything" || a !== "--property=PrivateDevices=yes") });
  assert.deepEqual(found, ['com.example.Everything: the unit lacks "PrivateDevices=yes", which the policy lists']);
});

test("a permission made silent, and a new method under a silent one, fail until reviewed", () => {
  const permissions = { ...APP_PERMISSIONS, camera: { ...APP_PERMISSIONS.camera, prompt: false } };
  assert.match(problemsOf(policy, { methods, permissions }).join("\n"), /permission "camera" is granted without asking/u);
  const more = [...methods, { id: "DemoRpc.everything", permission: "notifications" }];
  assert.match(problemsOf(policy, { methods: more }).join("\n"), /DemoRpc\.everything carries "notifications"/u);
  assert.match(problemsOf({ ...policy, unit: { ...policy.unit, "PrivateTmp=yes": "" } }, { methods }).join("\n"), /"PrivateTmp=yes": say why/u);
});

test("only the one definition writes an app's unit; manifests use the vocabulary", () => {
  assert.equal(scanSource("scripts/x.mjs", "const unit = `appmage-app-${id}`;").length, 1);
  assert.equal(scanSource("mkosi.extra/usr/lib/systemd/user/appmage-app-notes.service", "").length, 1);
  assert.equal(scanSource(`${SERVER}/app-runtime/AppBackendHost.js`, 'exec("systemd-run", [...sandboxArgs(app, x), "--property=PrivateNetwork=no"])').length, 1);
  assert.equal(scanSource(`${SERVER}/app-runtime/AppBackendHost.js`, 'exec("systemd-run", sandboxArgs(app, x))').length, 0);
  assert.equal(manifestProblems("app.json", ["network", "system-only", "notifications"]).length, 2);
});

test("a file that starts a unit, and a user unit, fail until they are listed; so does a stale entry", () => {
  const clean = { starters: Object.fromEntries(Object.entries(policy.unitStarters).map(([file, entry]) => [file, entry.calls])), units: Object.keys(policy.userUnits) };
  assert.deepEqual(listProblems(policy, clean), []);
  assert.match(listProblems(policy, { ...clean, starters: { ...clean.starters, "scripts/new.sh": 1 } }).join("\n"), /scripts\/new\.sh starts a transient unit/u);
  const [first] = Object.keys(clean.starters);
  assert.match(listProblems(policy, { ...clean, starters: { ...clean.starters, [first]: 9 } }).join("\n"), /names systemd-run 9 times/u);
  const { [first]: gone, ...rest } = clean.starters;
  assert.match(listProblems(policy, { ...clean, starters: rest }).join("\n"), /it starts no unit/u, String(gone));
  assert.match(listProblems(policy, { ...clean, units: [...clean.units, "x.service"] }).join("\n"), /x\.service is a unit of the person's service manager/u);
  assert.match(listProblems(policy, { ...clean, units: clean.units.slice(1) }).join("\n"), /no such unit/u);
  assert.equal(unitStarts('# systemd-run is a tool\nrun(["/usr/bin/systemd-run", "--user"])\n// systemd-run\nbus.call("StartTransientUnit")'), 2);
  assert.deepEqual(userUnitsIn(["a/systemd/user/x.service", "a/systemd/user/y.service.d/z.conf", "a/systemd/system/w.service"],
    'install -m 0644 "$source_dir/systemd/q.service" "$root/usr/lib/systemd/user/"'),
  ["a/systemd/user/x.service", "a/systemd/user/y.service.d/z.conf", "subsystems/web-runtime/apps/user-session-server/systemd/q.service"]);
});
