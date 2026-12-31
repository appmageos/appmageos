#!/usr/bin/env node
// Server code opens a supplied address only through helpers/vetted-fetch.js: that connects to the address
// it checked and never to this machine or, unless asked, its network. A plain fetch(), http(s) request,
// WebSocket, handed-in fetch or curl of anything but a literal https address needs its file listed here with where the address comes from.
import fs from "node:fs/promises";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

const SUS = "subsystems/web-runtime/apps/system-ui-server/src/server";
const PORTAL = "the OSPortal the machine belongs to (OSSupernet.getPortalUrl)";
const PROVIDER = "the AI provider account the person set up";
const LOCAL = "a fixed service on this machine";
/** Files whose plain fetches go to an address nobody outside the OS or its owner chose. */
export const KNOWN = Object.freeze({
  [`${SUS}/helpers/vetted-fetch.js`]: "the vetted fetcher itself",
  [`${SUS}/creations/AppScope.js`]: "the page of a web app being installed, every hop through vetted-fetch.js",
  [`${SUS}/app-runtime/NetworkScope.js`]: "every hop checked and pinned through vetted-fetch.js; the unscoped mode is an app with the whole network permission",
  [`${SUS}/ai/web/AgentWebTools.js`]: "the configured search instance; pages go through vetted-fetch.js",
  [`${SUS}/ai/LocalAiOrchestrator.js`]: LOCAL,
  [`${SUS}/ai/LocalSpeech.js`]: "the sockets of the speech programs this session started; redirects refused",
  [`${SUS}/desktop/WindowBridge.js`]: "a socket of the desktop shell",
  [`${SUS}/ai/LocalAIProvider.js`]: "the model server this session started",
  [`${SUS}/helpers/own-password.js`]: LOCAL,
  [`${SUS}/helpers/print-jobs.js`]: "the socket of the print system",
  [`${SUS}/helpers/tray-control.js`]: "a socket of the desktop shell",
  [`${SUS}/services/machines/providers/IncusProvider.js`]: "the socket of the machine service",
  "subsystems/web-runtime/apps/machines/src/server/services/machines/providers/PodmanProvider.js": "the socket of the person's container service",
  "subsystems/web-runtime/apps/machines/src/server/services/machines/managers/ConsoleManager.js": LOCAL,
  [`${SUS}/ai/sandbox/AgentNetworkProxy.js`]: "the sandbox's own gate: it looks each host up, judges it and connects to that answer",
  [`${SUS}/ai/remote/DeviceChannelRouter.js`]: "the socket of another session on this machine",
  [`${SUS}/accounts/MailConnection.js`]: "the mail server of an account the person added, which may be on their own network; verified TLS",
  [`${SUS}/services/AccountSyncService.js`]: PORTAL,
  [`${SUS}/services/AgentConnectionService.js`]: PORTAL,
  [`${SUS}/assets/OSPortalPublicClient.js`]: PORTAL,
  [`${SUS}/helpers/geoip-location.js`]: "the location service of the OS settings",
  [`${SUS}/ai/notify/DeviceChannel.js`]: PORTAL,
  [`${SUS}/services/DeviceTrustService.js`]: PORTAL,
  [`${SUS}/services/AppMageAccountService.js`]: PORTAL,
  [`${SUS}/services/OSSupernet.js`]: `${PORTAL}, or the one the person is setting`,
  [`${SUS}/services/provisioning/MachineProvisioning.js`]: PORTAL,
  [`${SUS}/services/SubsystemService.js`]: PORTAL,
  [`${SUS}/creations/StorePortal.js`]: PORTAL,
  [`${SUS}/services/UserAccountService.js`]: "the sign-in provider's endpoints (AccountProviderRegistry)",
  [`${SUS}/services/WallpaperService.js`]: "the picture services it searches",
  [`${SUS}/helpers/WallpaperLibrary.js`]: "the picture services WallpaperService searches",
  [`${SUS}/rpc/WeatherRpc.js`]: "hands fetch to weather-source.js",
  [`${SUS}/rpc/AuthRpc.js`]: LOCAL,
  "subsystems/web-runtime/apps/user-session-server/src/gateway/GatewayServer.js": "its own request handler of that name",
  [`${SUS}/helpers/weather-source.js`]: "the weather service",
  [`${SUS}/services/CommandExecutionService.js`]: "the update source of the OS",
  [`${SUS}/services/AppCenterService.js`]: "catalogues of the repositories the person added",
  [`${SUS}/services/app-center/CliSource.js`]: "the npm registry",
  [`${SUS}/services/app-center/FlatpakSource.js`]: "Flathub",
  [`${SUS}/services/TaskRunnerService.js`]: "a download the person started; it may be on their own network",
  [`${SUS}/services/IconService.js`]: "an app's icon (its own check is a separate change)",
  "subsystems/web-runtime/apps/media/src/server/services/media/providers/RadioBrowserProvider.js": "the radio directory's servers",
  "subsystems/web-runtime/apps/machines/src/server/services/machines/boxes/BoxTools.js": "runs inside a Box, not in the session",
  "subsystems/web-runtime/apps/user-session-server/src/gateway/Proxy.js": "the session's own upstream",
});
const KNOWN_FOLDERS = { [`${SUS}/ai/providers/`]: PROVIDER };

const FIXED = /^["'`]https:\/\/[^$"'`]+(?:["'`]|\/)/u; // a literal https address, or one whose host is
/** Every way server code opens an address: the call, up to its opening bracket. */
const OPENERS = [
  /(?<![\w.])(?:globalThis\.|this\.|globalThis\.window\.)?fetch\(/gu,
  /\b(?:_?fetchImpl|_fetch|fetchFn|_doFetch)(?:\?\.)?\(/gu, // a fetch that was handed in; not a method of that name
  /\bhttps?\d?\.(?:get|request)\(/gu,
  /\bundici\.\w+\(/gu,
  /\bnew\s+(?:WebSocket|EventSource)\(/gu,
  /(?<![\w.$])(?:axios|got)(?:\.\w+)?\(/gu,
  /\bhttp2\.connect\(/gu,
  /\b(?:net|tls)\.(?:connect|createConnection)\((?!\s*(?:\{\s*path\b|["'`]\/|[\w.]*(?:[sS]ocket|SOCKET|[pP]ath)))/gu, // a socket file is no address
  /\([^()\n]*\bfetch\s*\)\(/gu, // (given || fetch)(url)
];
/** fetch under another name: `const get = fetch`, `{ load: fetch }`, `given ?? fetch`. The call that follows reads like any other. */
const ALIASED = /(?:(?<![=!<>])=(?!=|>)|\?\?=?|\|\|=?|:)\s*(?:globalThis\.)?fetch\b(?!\s*[(\w:.?]|["'`])/gu;
/** A program that fetches, started with its arguments. */
const FETCH_PROGRAM = /["'`](?:\/usr\/bin\/)?(?:curl|wget)["'`]\s*,|["'`](?:[^"'`]*[\s;&|(])?(?:\/usr\/bin\/)?(?:curl|wget)\s+(?:-|https?:|\$|["'\\])|\bgit["'`]\s*,\s*\[(?:[^\]]*,)?\s*["'`]clone["'`]|\bgit\s+(?:-\S+\s+)*clone\s/u;

/** Lines that open an address that is not a literal https one. */
export function plainFetches(source) {
  // Comments become spaces, so a call and its address may be on different lines and keep their place.
  const code = source.split("\n").map((line) => (/^\s*(?:\/\/|\*|\/\*)/u.test(line) ? "" : line.replace(/(?:^|\s)\/\/ .*$/u, ""))).join("\n");
  const at = (index) => code.slice(0, index).split("\n").length;
  const found = new Set();
  for (const opener of OPENERS) for (const call of code.matchAll(opener)) {
    const rest = code.slice(call.index + call[0].length).trimStart();
    if (!rest || rest.startsWith(")") || FIXED.test(rest)) continue;
    // A method of that name being defined, not called: "fetch(url, options) {".
    if (/^[^()]*\)\s*\{/u.test(rest) && /(?:^|\n)\s*(?:(?:static|async)\s+)*$/u.test(code.slice(0, call.index))) continue;
    const name = /_fetch(?=\()/u.exec(call[0])?.[0];
    if (name && new RegExp(`(?:^|\\n)\\s*(?:async\\s+)?${name}\\([^()]*\\)\\s*\\{`, "u").test(code)) continue;
    if (/\b(?:async|function)\s+$/u.test(code.slice(0, call.index))) continue;
    found.add(at(call.index));
  }
  for (const alias of code.matchAll(ALIASED)) found.add(at(alias.index + alias[0].length));
  code.split("\n").forEach((line, index) => { if (FETCH_PROGRAM.test(line) && !/--unix-socket\b/u.test(line)) found.add(index + 1); });
  return [...found].sort((a, b) => a - b);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const { stdout } = await promisify(execFile)("git", ["ls-files", "-co", "--exclude-standard", "subsystems/web-runtime/apps/*/src/server/*.js", "subsystems/web-runtime/apps/user-session-server/src/*.js"], { cwd: root, maxBuffer: 1 << 26 });
  const files = [...new Set(stdout.trim().split("\n"))].filter((file) => file && !/\.transpiled\.|\/tests\//u.test(file));
  if (files.length < 200) throw new Error(`Only ${files.length} server files were found; the check would prove nothing`);
  const found = new Map();
  for (const file of files) {
    const lines = plainFetches(await fs.readFile(path.join(root, file), "utf8"));
    if (lines.length) found.set(file, lines);
  }
  const problems = [...found].filter(([file]) => !KNOWN[file] && !Object.keys(KNOWN_FOLDERS).some((folder) => file.startsWith(folder))).map(([file, lines]) => `${file}:${lines.join(",")}: use vettedFetch() from helpers/vetted-fetch.js`);
  for (const file of Object.keys(KNOWN)) if (!files.includes(file)) problems.push(`${file}: listed in scripts/check-server-fetches.mjs, but gone`);
  if (problems.length) {
    process.stderr.write(`Server-side fetches of a supplied address (${problems.length}):\n  ${problems.join("\n  ")}\n`);
    process.exitCode = 1;
  } else process.stdout.write(`check-server-fetches: OK (${found.size} files with fetches of known origin)\n`);
}
