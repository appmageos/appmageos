// An installed app must not reach the session bus, nor run our capture program: a process of ours that asks for the
// screen is not asked about (appmage-streamd, src/capture_portal.rs). This reads the sandbox an app really gets, with
// every permission it can hold, and the reviewed policy, so that neither can bring the bus back.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { sandboxArgs } from "../src/server/app-runtime/AppSandbox.js";
import { POLICY_PATH, sampleApps } from "../../../../../scripts/check-sandbox-reach.mjs";

const PLACES = { socketPath: "/run/user/1000/appmage-app-backends/a.sock", sdkRoot: "/usr/share/appmage/sdk", runtime: "/usr/lib/appmage/runtime/bun", description: "d" };
/** Folders with the sockets of the session and the system, and what starts a capture of ours. */
const KEPT_OUT = ["/run", "/var/run", "/tmp", "/proc", "/dev", "/home", "/root", "/usr/bin/appmage-streamd", "/usr/local/bin/appmage-streamd"];
/** Settings that would bring in files, sockets, another root or the session's environment past the lists below. */
const NEVER = /^(?:RootDirectory|RootImage|RootEphemeral|MountImages|ExtensionImages|ExtensionDirectories|MountAPIVFS|OpenFile|JoinsNamespaceOf|NetworkNamespacePath|IPCNamespacePath|BindLogSockets|PassEnvironment|Environment|EnvironmentFile|ImportCredential|LoadCredential|StandardInput|ProtectSystem|ProtectHome|RuntimeDirectory|Sockets)\b/u;
const NEEDED = ["PrivateTmp=yes", "PrivatePIDs=yes", "PrivateNetwork=yes", "PrivateDevices=yes", "NoNewPrivileges=yes", "RestrictNamespaces=yes"];

const covers = (outer, inner) => outer === inner || inner.startsWith(outer === "/" ? "/" : `${outer}/`);

/** Every way back to the session bus or to our capture program in `Name=value` settings and environment names. */
function waysBack(settings, environment, own = []) {
  const found = [];
  const list = (name) => settings.filter((s) => s.startsWith(`${name}=`)).flatMap((s) => s.slice(name.length + 1).split(" ")).filter(Boolean);
  const empty = list("TemporaryFileSystem").map((entry) => entry.split(":")[0]);
  for (const root of ["/", "/run"]) if (!empty.includes(root)) found.push(`${root} is not empty`);
  for (const entry of [...list("BindReadOnlyPaths"), ...list("BindPaths")]) {
    const [source, target = source] = entry.replace(/^-/u, "").split(":");
    if (own.includes(source)) continue; // the app's own package and data
    for (const place of KEPT_OUT) if (covers(source, place) || covers(place, source) || covers(place, target)) found.push(`${entry} shows ${place}`);
  }
  for (const setting of settings) if (NEVER.test(setting)) found.push(setting);
  for (const setting of NEEDED) if (!settings.includes(setting)) found.push(`no ${setting}`);
  for (const name of environment) if (/DBUS|XDG_|WAYLAND|PIPEWIRE|DISPLAY|SOCK/u.test(name)) found.push(`environment ${name}`);
  return found;
}

function reach(app) {
  const args = sandboxArgs(app, PLACES);
  const command = args.slice(args.indexOf("--") + 1);
  assert.deepEqual(command.slice(0, 2), ["/usr/bin/env", "-i"], "not the session's environment");
  const settings = args.slice(0, args.indexOf("--")).filter((arg) => arg.startsWith("--property=")).map((arg) => arg.slice(11));
  return { settings, environment: command.slice(2).filter((entry) => /^[A-Za-z_]+=/u.test(entry)).map((entry) => entry.split("=")[0]), own: [app.root, app.dataFolder], args };
}

test("an installed app has no session bus and no capture program, whatever it is allowed", () => {
  const apps = sampleApps();
  assert.ok(apps.some((app) => app.grants.length > 10), "one of them holds every permission");
  for (const app of apps) {
    const { settings, environment, own, args } = reach(app);
    assert.deepEqual(waysBack(settings, environment, own), [], app.id);
    // The only socket it is given is its own, already open.
    assert.deepEqual(args.filter((arg) => arg.startsWith("--socket-property=Listen")), [`--socket-property=ListenStream=${PLACES.socketPath}`]);
  }
});

test("the reviewed policy allows no way back either", async () => {
  const policy = JSON.parse(await readFile(new URL(`../../../../../${POLICY_PATH}`, import.meta.url), "utf8"));
  assert.deepEqual(waysBack(Object.keys(policy.unit), Object.keys(policy.environment)), []);
});

test("each change that would bring the bus or the capture program back is found", () => {
  const { settings, environment, own } = reach(sampleApps()[1]);
  for (const added of ["BindPaths=/run/user/1000", "BindReadOnlyPaths=-/run/user/1000/bus", "BindReadOnlyPaths=/run", "BindReadOnlyPaths=/:/host", "BindPaths=/tmp",
    "BindReadOnlyPaths=/var", "BindReadOnlyPaths=/usr", "BindReadOnlyPaths=/usr/bin", "BindReadOnlyPaths=/usr/bin/appmage-streamd:/srv/x", "BindPaths=/opt/x:/run/user/1000",
    "PassEnvironment=DBUS_SESSION_BUS_ADDRESS", "OpenFile=/run/user/1000/bus", "RootDirectory=/", "ProtectSystem=strict", "JoinsNamespaceOf=dbus.service"]) {
    assert.notDeepEqual(waysBack([...settings, added], environment, own), [], added);
  }
  for (const [at, setting] of settings.entries()) {
    if (setting.startsWith("TemporaryFileSystem=") || NEEDED.includes(setting)) assert.notDeepEqual(waysBack(settings.toSpliced(at, 1), environment, own), [], `without ${setting}`);
  }
  for (const name of ["DBUS_SESSION_BUS_ADDRESS", "XDG_RUNTIME_DIR", "PIPEWIRE_REMOTE"]) assert.notDeepEqual(waysBack(settings, [...environment, name], own), [], name);
});
