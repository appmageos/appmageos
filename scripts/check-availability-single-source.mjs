#!/usr/bin/env node
// One connectivity signal (TASK-890; First-Run Experience and Connectivity spec §2 and §5a): there
// is exactly one answer to "can this machine reach the internet?". Root1's probe owns it
// (appmage_dbus_server/connectivity.py, leaf network.internet); the session relays it as
// PlatformCapabilityService.getConnectivity() and "connectivity-changed"; clients read it through
// DesktopComponentBase.connectivity()/onConnectivity() or the app SDK's appmage.on("network").
//
// This fails the build (and `just sync`) on a new ad hoc check outside the signal's own files:
//   - navigator.onLine, or the page's "online"/"offline" events;
//   - NetworkManager's Connectivity property (the image has no NetworkManager);
//   - a DNS lookup module in JavaScript (dns, node:dns, dns/promises), the usual "online?" guess;
//   - socket.gethostbyname in Python;
//   - the retired Wi-Fi-only event name (network-connectivity-changed).
//
// And one availability resolver (TASK-904, §5a): "live or installed?" is environment.media, read only by
// helpers/availability.js (available(), environmentMedia()). This fails on a new direct read of the
// installed marker (provisioning/installed.json) or of environment.media outside it. The marker's
// writer, the boot fact's source and the pre-session, privileged consumers (initrd, greetd's live
// session, Root1, the installer daemon) are listed in MEDIA_SOURCES with why each needs the file.
//
// A use that is not an online check (an SSRF guard resolving a host, a server list lookup) or not an
// availability decision says so on the same line or the line above:
//   // availability-single-source: <why this is not an online check / availability decision>
// Run: node scripts/check-availability-single-source.mjs
import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ANNOTATION = /availability-single-source:\s*(\S.{9,})/u;

// The signal's own files: the probe, its relay and its two client faces.
export const SIGNAL_FILES = new Set([
  "mkosi.extra/usr/lib/appmage/appmage_dbus_server/connectivity.py",
  "mkosi.extra/usr/lib/appmage/appmage_dbus_server/platform.py",
  "subsystems/web-runtime/apps/system-ui-server/src/server/services/PlatformCapabilityService.js",
  "subsystems/web-runtime/apps/system-ui-server/src/client/core/Connectivity.js",
  "subsystems/web-runtime/packages/app-sdk/src/client/app.js",
  "scripts/check-availability-single-source.mjs",
]);

// TASK-904: files that may read the installed marker or environment.media directly, and why.
export const MEDIA_SOURCES = new Map([
  ["subsystems/web-runtime/apps/system-ui-server/src/server/helpers/availability.js", "the resolver: the session's one reader of environment.media"],
  ["subsystems/platform-capabilities/src/main.rs", "writes environment.media at boot from the marker (the rule's one definition)"],
  ["mkosi.extra/usr/lib/appmage/appmage-mark-installed", "writes the marker"],
  ["mkosi.extra/usr/lib/appmage/appmage-container-init", "a container's first program: writes the marker when it is missing, before systemd starts"],
  ["mkosi.initrd.include/mkosi.extra/usr/lib/appmage/appmage-initrd-etc-setup", "initrd: decides RAM or disk /var before anything else runs"],
  ["mkosi.extra/usr/local/bin/appmage-live-session", "greetd's live session, before any session server exists"],
  ["mkosi.extra/usr/lib/appmage/ensure-default-homed-user", "boot-time account setup, before any session"],
  ["mkosi.extra/usr/lib/appmage/appmage-efi-boot-reconcile", "boot-time, root, before any session"],
  ["mkosi.extra/usr/lib/appmage/appmage-installerd.py", "the installer daemon's own refusal; the marker changes mid-boot when a USB drive is made persistent"],
  ["mkosi.extra/usr/lib/appmage/appmage_dbus_server/system_mode.py", "Root1: notices the live-to-persistent change within a boot (SystemModeChanged)"],
  ["mkosi.extra/usr/lib/appmage/appmage_dbus_server/system_update.py", "Root1's update engine refuses on a medium it cannot update (privileged boundary)"],
  ["subsystems/web-runtime/etc-sync/src/main.rs", "/etc reconciliation at boot, before any session"],
]);

const RETIRED_EVENT = ["network", "connectivity", "changed"].join("-");
const JS = /\.(m?js|cjs)$/u;
export const RULES = [
  { id: "navigator-online", files: JS, pattern: /\bnavigator\.onLine\b/u, why: "navigator.onLine is not the connectivity signal; use this.connectivity()/onConnectivity() or appmage.on(\"network\")" },
  { id: "online-event", files: JS, pattern: /addEventListener\(\s*["'](?:online|offline)["']/u, why: "the page's online/offline events are not the connectivity signal; use onConnectivity() or appmage.on(\"network\")" },
  { id: "dns-module", files: JS, pattern: /(?:from\s+|require\(\s*|import\(\s*)["'](?:node:)?dns(?:\/promises)?["']/u, why: "a DNS lookup is not an online check; read the connectivity signal (annotate a real name-resolution use)" },
  { id: "networkmanager-connectivity", files: /\.(py|m?js|cjs|sh|rs)$/u, pattern: /NetworkManager[^\n]*\bConnectivity\b|\bCheckConnectivity\b|nmcli\s+(?:networking\s+)?connectivity/u, why: "NetworkManager connectivity is not shipped; network.internet comes from Root1's probe" },
  { id: "gethostbyname", files: /\.py$/u, pattern: /\bsocket\.gethostbyname\(/u, why: "a DNS lookup is not an online check; read network.internet" },
  { id: "installed-marker", media: true, files: /\.(m?js|cjs|py|rs|sh)$|(^|\/)(appmage-[^/.]+|ensure-[^/.]+)$/u, pattern: /provisioning\/installed\.json/u, why: "the installed marker is not read to decide live or installed: ask the availability resolver (available(\"media:live\"), environmentMedia(), helpers/availability.js)" },
  { id: "environment-media", media: true, files: /\.(m?js|cjs|py)$/u, pattern: /\benvironment\??\.media\b|\[\s*["']environment["']\s*\]\s*(?:\.get\(|\[)\s*["']media["']/u, why: "environment.media is read only by the availability resolver: use available()/environmentMedia() (helpers/availability.js)" },
  { id: "retired-event", files: /\.(m?js|cjs|py|rs|sh)$/u, pattern: new RegExp(`["'\`]${RETIRED_EVENT}["'\`]`, "u"), why: `"${RETIRED_EVENT}" is retired: subscribe to "connectivity-changed" (Wi-Fi link facts ride system-controls-changed)` },
];

const SKIP = /(^|\/)(node_modules|vendor|dist|target|\.runtime|tests?)\/|\.transpiled\.|\.generated\.|\.min\.js$|\.test\.(m?js|py)$|(^|\/)test_[^/]*\.py$/u;
const isComment = (line) => /^\s*(\/\/|\/?\*|#)/u.test(line);

/** Problems in one file's text (exported for the test). */
export function scan(file, text) {
  if (SKIP.test(file)) return [];
  // The media rules cover what runs on the OS; host-side tooling under scripts/ reads guests freely.
  const rules = RULES.filter((rule) => rule.files.test(file) && (rule.media ? !MEDIA_SOURCES.has(file) && !file.startsWith("scripts/") : !SIGNAL_FILES.has(file)));
  if (!rules.length) return [];
  const lines = text.split("\n");
  const problems = [];
  lines.forEach((line, index) => {
    if (isComment(line)) return;
    for (const rule of rules) {
      if (!rule.pattern.test(line)) continue;
      if (ANNOTATION.test(line) || ANNOTATION.test(lines[index - 1] || "")) continue;
      problems.push(`${file}:${index + 1}: ${rule.why}`);
    }
  });
  return problems;
}

async function trackedFiles() {
  const { stdout } = await promisify(execFile)("git", ["ls-files", "-co", "--exclude-standard", "--", "subsystems", "mkosi.extra", "scripts"], { cwd: root, maxBuffer: 1 << 28 });
  return stdout.split("\n").filter(Boolean);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const problems = [];
  let scanned = 0;
  for (const file of await trackedFiles()) {
    if (SKIP.test(file) || !RULES.some((rule) => rule.files.test(file))) continue;
    let text;
    try { text = await readFile(path.join(root, file), "utf8"); } catch { continue; }
    scanned += 1;
    problems.push(...scan(file, text));
  }
  if (problems.length) {
    process.stderr.write(`One connectivity signal and one availability resolver (scripts/check-availability-single-source.mjs):\n${problems.map((p) => `  ${p}`).join("\n")}\n`);
    process.exit(1);
  }
  process.stdout.write(`One connectivity signal and one availability resolver: ${scanned} files, no ad hoc online checks, no ad hoc live/installed checks.\n`);
}
