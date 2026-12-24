// The one definition of an installed app's backend sandbox, and the only code that writes its
// systemd unit (AppBackendHost starts it). App-spec §11.1.2 and §11.2 security 2-4.
//
// The unit starts from an empty root. What an app may see or use is the named list below, each
// entry with its reason; everything else (the person's files, the session's sockets, devices,
// the network, other processes, the session's environment) is simply not there. The list is the
// same for every app: only the app's own package, data folder, id, version and entry file differ.
//
// `scripts/check-sandbox-reach.mjs` renders these units and compares them with the reviewed
// policy project/agent-contracts/sandbox-reach.policy.json, so a change here needs an entry there.
import path from "node:path";
import { fileURLToPath } from "node:url";
import { declaredHosts } from "./NetworkScope.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const SANDBOX_SDK_ROOT = path.resolve(HERE, "../../../../../packages/app-sdk/sandbox");
export const UNIT_PREFIX = "appmage-app-";
export const unitName = (id) => `${UNIT_PREFIX}${id}`;

/**
 * The JavaScript runtime a backend runs on: the binary this session server itself runs on (already
 * the right build for this processor), so no launcher script or other program is needed inside.
 */
export const backendRuntime = () => (process.versions.bun ? process.execPath : "/usr/bin/bun");

/** Raise it when the sandbox changes, so units made before an OS update are made again. */
export const SANDBOX_REVISION = "sandbox-2";

const ENTRY = /^(?!\/)(?!.*\.\.)[A-Za-z0-9._/-]{1,200}\.(?:js|mjs|ts)$/u;
const PLAIN_PATH = /^\/[^\s:"'\\%$]*$/u;
const problem = (code, message) => Object.assign(new Error(message), { code });

/**
 * The empty root everything else is placed into. systemd keeps one setting per path, so no other
 * property may name "/" (ProtectSystem=strict and NoExecPaths=/ would bring the real root back).
 */
const EMPTY = Object.freeze(["/:ro", "/run:ro"]);

/** Read-only, the same for every app. "-" = skipped when this computer has no such file. */
const SYSTEM_FILES = Object.freeze(["/usr/lib", "/lib", "-/lib64", "-/usr/lib64", "-/usr/share/zoneinfo", "-/etc/ld.so.cache", "-/etc/localtime", "/usr/bin/env"]);

/** Where it can write or that holds no code: nothing there can be run or mapped as code. */
const NO_CODE = Object.freeze(["/srv/data", "/tmp", "/var/tmp", "/dev"]);

const FIXED = Object.freeze([
  // Files and devices: a private /tmp and only the harmless pseudo-devices (null, zero, random...).
  "PrivateTmp=yes", "PrivateDevices=yes", "DevicePolicy=closed", "WorkingDirectory=/srv/app", "UMask=0077",
  // Other processes: it sees and signals only its own, and shares no memory or keys with others.
  "PrivatePIDs=yes", "ProtectProc=invisible", "ProcSubset=pid", "PrivateIPC=yes", "KeyringMode=private",
  // Sockets: no network at all; its own socket to the host arrives already open (fd 3).
  "PrivateNetwork=yes", "RestrictAddressFamilies=AF_UNIX",
  // Privileges and system calls: none, and the usual service calls only.
  "NoNewPrivileges=yes", "CapabilityBoundingSet=", "AmbientCapabilities=", "RestrictNamespaces=yes", "RestrictSUIDSGID=yes", "LockPersonality=yes",
  "RestrictRealtime=yes", "SystemCallArchitectures=native", "SystemCallFilter=@system-service", "SystemCallFilter=~@privileged @resources",
  "ProtectKernelTunables=yes", "ProtectKernelModules=yes", "ProtectKernelLogs=yes", "ProtectControlGroups=yes", "ProtectClock=yes",
  "ProtectHostname=yes",
  // Resources: bounded, below the desktop under pressure, everything killed together.
  "MemoryMax=256M", "MemoryHigh=192M", "TasksMax=64", "CPUWeight=50", "IOWeight=50", "OOMScoreAdjust=700", "KillMode=control-group", "TimeoutStopSec=5",
]);

const plain = (value, what) => {
  if (typeof value !== "string" || !PLAIN_PATH.test(value)) throw problem("INVALID_PACKAGE", `${what} is not a usable path.`);
  return value;
};

/**
 * The systemd-run arguments that create the app's socket and sandboxed service. Pure, so the
 * profile is tested exactly as it is run. Nothing in it depends on what the person allowed:
 * permissions are checked by the host on every request, so a change needs no restart.
 */
export function sandboxArgs(app, { socketPath, sdkRoot = SANDBOX_SDK_ROOT, runtime = backendRuntime(), idleMs = 60_000, description }) {
  const entry = app.manifest?.backend?.entry;
  if (typeof entry !== "string" || !ENTRY.test(entry)) throw problem("INVALID_PACKAGE", "backend.entry: a .js file inside the package, e.g. src/server/main.js.");
  plain(runtime, "The runtime");
  const properties = [
    `TemporaryFileSystem=${EMPTY.join(" ")}`,
    `BindReadOnlyPaths=${[...SYSTEM_FILES, runtime, `${plain(app.root, "The package folder")}:/srv/app`,
      `${plain(sdkRoot, "The SDK folder")}:/srv/node_modules/@appmage/app-sdk`].join(" ")}`,
    `BindPaths=${plain(app.dataFolder, "The data folder")}:/srv/data`,
    "InaccessiblePaths=-/sys", `NoExecPaths=${NO_CODE.join(" ")}`,
    ...FIXED,
  ];
  // `env -i`: a user service inherits the session's environment; the app gets only these names.
  const environment = {
    HOME: "/srv/data", TMPDIR: "/tmp", LANG: "C.UTF-8", LISTEN_FDS: "1",
    APPMAGE_APP_DATA: "/srv/data", APPMAGE_APP_ID: app.id, APPMAGE_APP_VERSION: app.version, APPMAGE_IDLE_MS: String(idleMs),
    // broker = fetch() goes to the host, which fetches the sites the person allowed (NetworkScope.js).
    APPMAGE_NETWORK: declaredHosts(app).length ? "broker" : "none",
  };
  return [
    "--user", "--quiet", "--expand-environment=no", `--unit=${unitName(app.id)}`, `--description=${description}`,
    `--socket-property=ListenStream=${plain(socketPath, "The socket")}`, "--socket-property=SocketMode=0600", "--socket-property=RemoveOnStop=yes",
    ...properties.map((value) => `--property=${value}`),
    "--", "/usr/bin/env", "-i", ...Object.entries(environment).map(([name, value]) => `${name}=${value}`), runtime, `/srv/app/${entry}`,
  ];
}
