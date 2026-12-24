#!/usr/bin/env node
// Fails on code that turns off a protection every connection must have. AGENTS.md §4 "TLS always".
// A Rust client built without TLS is found by check-rust-tls.py.
// An exception is one file and one rule in ALLOWED, with its reason; an unused one fails too.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { modelListProblem } from "./generate-ai-model-list.mjs";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const IMAGE_SCRIPT = /^mkosi\.(?:postinst|finalize|prepare|build|sync|postoutput|clean)(?:\.\w+)*$/; // they make folders of the image
const SHIPPED = /^(?:mkosi\.extra|subsystems|mkosi\.profiles|mkosi\.initrd)/;
const DEV_TOOLS = /^scripts\/|^mkosi\.profiles\/dev\//;
const TEST = /(?:^|\/)tests?\/|\.test\.|_test\.|^subsystems\/mesh-spike\/|^scripts\/test/;
const CODE = /\.(?:js|mjs|cjs|ts|py|rs|sh|service|socket|conf|container|json|toml)$|\/[^./]+$/;

const NO = `["'](?:deny|denied|declined|refused|not-asked|not-shown)["']`;
export const RULES = {
  "tls-verification-off": {
    why: "a certificate that isn't verified protects nothing",
    pattern: /rejectUnauthorized["']?\s*[:=]\s*(?:false|0|!1)\b|NODE_TLS_REJECT_UNAUTHORIZED|\bcurl\b[^|;&\n]*\s(?:-[a-zA-Z]*k[a-zA-Z]*|--insecure)(?:\s|$)|--no-check-certificate|\bverify\s*=\s*False\b|\bCERT_NONE\b|_create_unverified_context|danger_accept_invalid|InsecureSkipVerify\s*:\s*true|\bstrictSSL\s*:\s*false|sslVerify[ =]+false|sip_verify_server\s+no/u,
  },
  "tls-verification-choice": {
    why: "there is no switch to turn verification off",
    pattern: /name:\s*["'](?:tlsVerify|verifyTls|verifySsl|allowInsecure|ignoreCertificate\w*)["']/iu,
  },
  "ssh-host-key-off": {
    why: "the host's key is what says which computer answered",
    pattern: /StrictHostKeyChecking[= ]+no\b/u,
    skip: DEV_TOOLS, // throwaway test machines with a new key at every build
  },
  "development-address": {
    why: "10.0.2.2 is the host of a development VM and somebody else's computer anywhere else",
    pattern: /\b10\.0\.2\.2\b/u,
    skip: DEV_TOOLS,
  },
  "open-to-everybody": {
    why: "a file, folder or socket every account can write; use an owner, a group or a broker",
    skip: /^scripts\//,
    pattern: /\b(?:install|mkdir)\b[^|;&\n]*\s(?:-m\s*|--mode[= ])0?[0246]?[0-7]{2}[2367]\b|\bchmod\b[^|;&\n]*[ "']0?[0246]?[0-7]{2}[2367]\b|chmod\([^)\n]*,\s*0o0?[0246]?[0-7]{2}[2367]\b|\bSocketMode=0?[0-7]{2}[2367]\b|^[a-zA-Z]+[!+=~^-]*\s+\/\S+\s+0?[0-7]{2}[2367]\s/mu,
  },
  "shared-folder": {
    why: "a folder every account may add to (the sticky bit keeps each entry with its owner); name the folder in SHARED_FOLDERS with its reason",
    skip: /^scripts\//,
    pattern: /^[a-zA-Z]+[!+=~^-]*\s+(\/\S+)\s+[1357][0-7]{2}[2367]\s/mu,
    allows: (match) => Object.hasOwn(SHARED_FOLDERS, match[1]),
  },
  "yes-by-default": {
    why: "an answer about permission is a yes only when it says so: compare with the answers that allow, so that every other one (not asked, timed out, a new one) refuses",
    skip: /^scripts\//,
    pattern: new RegExp([
      `\\b\\w*(?:answer|consent|verdict|reply)\\w*(?:\\??\\.\\w+)?\\s*!==?\\s*${NO}`, // answer !== "deny"
      `===?\\s*${NO}\\s*\\?[^;]{0,120}?:\\s*(?:["']allow["']|true\\b|\\{\\s*ok:\\s*true)`, // answer === "deny" ? ... : "allow"
      `===?\\s*${NO}\\s*\\)\\s*\\{[^]{0,800}?\\}\\s*else\\s*\\{[^]{0,400}?(?:approved:\\s*true|decision:\\s*["']allow["'])`, // if (deny) {...} else { approve }
    ].join("|"), "iu"),
  },
  "code-from-temp": {
    why: "every account can make a folder under /tmp, so a program or library is never taken from there",
    skip: /^scripts\//,
    pattern: /^(?!\s*(?:\/\/|\/?\*|#)).*\b(?:LD_LIBRARY_PATH|LD_PRELOAD|LD_AUDIT|GST_PLUGIN(?:_SYSTEM)?_PATH\w*|GIO_MODULE_DIR|GTK_PATH|PYTHONPATH|NODE_PATH|NODE_OPTIONS|(?<![A-Z_])PATH)["']?\]?\s*[=:,][^;&|\n]*(?<![\w.])\/(?:(?:var\/)?tmp|dev\/shm)\/|^\s*(?:source|\.|Exec\w+=[-+!:@]*)\s*["']?\/(?:(?:var\/)?tmp|dev\/shm)\//mu,
  },
  "fixed-temp-name": {
    why: "every account can make this name first, so what is read there may be theirs, and writing there may fail; use a new random name (mkdtemp), or the account's own XDG_RUNTIME_DIR",
    skip: /^scripts\//,
    pattern: /^(?!\s*(?:\/\/|\/?\*|#)).*(?:(?:["'`(]|\w=|>\s*|\s-o\s+)\/(?:(?:var\/)?tmp|dev\/shm)\/[\w.-]+(?![\w.-]|\$?\{[^}\n]*(?:uuid|UUID|random))(?<!XXX)|(?<!mkdtemp\([^\n]*)\btmpdir\(\)\s*,\s*["'][\w.-]+["']|["'`]\/(?:(?:var\/)?tmp|dev\/shm)["'`]\s*,\s*["'`][\w.-]|\btemp_dir\(\)\.join\("|gettempdir\(\)\s*[,+/]\s*["'])/mu,
  },
  "address-in-log": {
    why: "an address says where a person has been, or holds a token; log what happened and which app, never the address",
    // The apps and the service that opens addresses for them; the other services log the system's own (portal, downloads).
    files: /^subsystems\/web-runtime\/apps\/(?!system-ui-server\/|user-session-server\/|studio\/)[\w-]+\/src\/.*\.js$|\/DesktopAppRegistryService\.js$/,
    pattern: /\blog\??\.(?:debug|info|warn|error)\??\.?\((?:[^;\n]*?)(?:\$\{[^}\n]*\b(?:url|uri|href|\w+Ur[li])\b[^}\n]*\}|[{,]\s*(?:url|uri|href)\s*[,:}])/u,
  },
  "shell-listener": {
    why: "the desktop shell is never a server on the network",
    files: /^subsystems\/web-runtime\/shell\/src\//,
    pattern: /^(?!\s*\/\/).*TcpListener::bind/mu,
  },
  "shared-store-reader": {
    why: "what every account uses counts only when root has proven it: ask SharedStores (runtime-kit), or shared_store.py as root",
    files: /\.(?:js|mjs|cjs|ts|py|rs|sh)$|^mkosi\.extra\/usr\/(?:s?bin|lib\/appmage)\/[^.]+$/,
    skip: /^scripts\/|\/runtime-kit\/SharedStores\.js$|\/appmage_storage_server\/shared_store\.py$/,
    pattern: /^(?!\s*(?:\/\/|\/?\*|#)).*\/var\/lib\/appmage(?:\/|["'`][\s,/)]*["'`])(?:ai-models|assets)\b/mu,
  },
  "printer-change": {
    why: "the printers of a computer are everyone's: Root1's PrinterManage changes one, for an administrator",
    files: /\.(?:js|mjs|cjs|ts|py|rs|sh)$|^mkosi\.extra\/usr\/(?:s?bin|lib\/appmage)\/[^.]+$/,
    skip: /\/appmage_dbus_server\/printers\.py$|\/setup-print-to-pdf$/,
    pattern: /^(?!\s*(?:\/\/|\/?\*|#)).*(?<![\w-])(?:lpadmin|cupsdisable|cupsenable|cupsaccept|cupsreject|cupsctl|lpinfo)(?![\w-])/mu,
  },
  "portal-address": {
    why: "one place says which portal this computer uses: OSSupernet.getPortalUrl(), or the address it was given",
    skip: /^scripts\//,
    pattern: /^(?!\s*(?:\/\/|\/?\*|#)).*(?:\bAPPMAGE_(?:PORTAL|SUBSYSTEM_UPDATE)_URL\b|(?:\|\||\?\?|(?<![=!<>]|placeholder)=|\?[^?:\n]*:)\s*["'`]https?:\/\/os(?:portal)?(?:-dev)?\.appmage\.online)/mu,
  },
};

/** The folders every account may add to, each with its reason. All are sticky. */
export const SHARED_FOLDERS = {
  "/var/lib/appmage/linked-logins": "each account's own <uid>.json; the agent believes a file only when its owner is that uid",
  "/var/lib/appmage/machines": "each account makes its own folder for its machines",
  "/var/lib/appmage/machines/users": "each account makes its own folder for its machines",
  "/var/lib/appmage/cache/mesa": "the graphics driver makes each account's own folder at first use",
};

const S = "subsystems/web-runtime/";
export const ALLOWED = {
  [`${S}apps/system-ui-server/src/server/services/portalUrlDefaults.js`]: { "development-address": "the default of development builds only; release builds use https://os.appmage.online", "portal-address": "the default that OSSupernet.getPortalUrl() starts from" },
  [`${S}apps/system-ui-server/src/server/rpc/SupernetRpc.js`]: { "development-address": "a comment about development addresses" },
  "mkosi.extra/usr/lib/appmage/appmage_dbus_server/system_config.py": { "portal-address": "Root's own resolver: the saved address, then the image's" },
  [`${S}apps/user-session-server/src/runtime-kit/ChildEnvironment.js`]: { "portal-address": "the variable is passed on, not read" },
  "mkosi.extra/usr/lib/appmage/box_audio.py": { "open-to-everybody": "Android's audio service runs as another account; the Box's private folder guards the socket" },
  [`${S}apps/system-ui-server/src/server/services/TaskRunnerService.js`]: { "fixed-temp-name": "used under the test runner only" },
  "mkosi.extra/usr/bin/appmage-clipboard-sync": { "fixed-temp-name": "where X puts its sockets; only one owned by this account is used" },
  "mkosi.extra/usr/lib/appmage/appmage-download-worker": { "fixed-temp-name": "its unit has a /tmp of its own (PrivateTmp)" },
  "mkosi.extra/usr/lib/appmage/appmage_storage_server/worker_handlers.py": { "fixed-temp-name": "the tool's unit has a /tmp of its own (PrivateTmp)" },
  ...Object.fromEntries(["BoxTools", "LinuxBox", "WineBox"].map(name => [`${S}apps/machines/src/server/services/machines/boxes/${name}.js`, { "fixed-temp-name": "a path inside the Box, which has a /tmp of its own" }])),
  ...Object.fromEntries(["AgentSandbox.js", "bridge.mjs"].map(name => [`${S}apps/system-ui-server/src/server/ai/sandbox/${name}`, { "fixed-temp-name": "a path inside the sandbox, which has an empty /tmp of its own" }])),
  [`${S}apps/system-ui-server/src/server/helpers/machine-agent-control.js`]: { "open-to-everybody": "every account may ask the machine agent to try its connection again, and nothing else" },
};

export function violations(file, text) {
  if (file.endsWith(".rs")) text = text.split("#[cfg(test)]")[0]; // the tests of a Rust file come last
  const out = [];
  for (const [rule, { pattern, files, skip, allows }] of Object.entries(RULES)) {
    if (files ? !files.test(file) : !(CODE.test(file) || IMAGE_SCRIPT.test(file))) continue;
    if (skip?.test(file)) continue;
    for (const match of text.matchAll(new RegExp(pattern.source, [...new Set(`${pattern.flags}g`)].join("")))) {
      if (allows?.(match)) continue;
      out.push({ rule, line: text.slice(0, match.index).split("\n").length });
    }
  }
  return out;
}

function main() {
  const files = execFileSync("git", ["ls-files", "-z"], { cwd: ROOT, encoding: "utf8", maxBuffer: 1 << 28 }).split("\0")
    .filter(f => (SHIPPED.test(f) || IMAGE_SCRIPT.test(f) || f.startsWith("scripts/")) && !TEST.test(f) && !/node_modules\/|\/vendor\/|\.min\.js$/.test(f) && f !== "scripts/check-security-denylist.mjs");
  const bad = [], used = new Set();
  for (const file of files) {
    let text;
    try { text = readFileSync(path.join(ROOT, file), "utf8"); } catch { continue; }
    for (const { rule, line } of violations(file, text)) {
      if (ALLOWED[file]?.[rule]) used.add(`${file} ${rule}`);
      else bad.push(`${file}:${line}: ${rule}: ${RULES[rule].why}`);
    }
  }
  const stale = modelListProblem();
  if (stale) bad.push(stale);
  for (const [file, rules] of Object.entries(ALLOWED)) for (const rule of Object.keys(rules)) {
    if (!used.has(`${file} ${rule}`)) bad.push(`${file}: ALLOWED has ${rule}, which it no longer needs; remove the entry`);
  }
  if (bad.length) {
    process.stderr.write(`Security deny-list:\n  ${bad.join("\n  ")}\n`);
    process.exitCode = 1;
  } else process.stdout.write(`Security deny-list: ${files.length} files, nothing turns a protection off.\n`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) main();
