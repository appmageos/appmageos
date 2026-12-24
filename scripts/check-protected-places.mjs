#!/usr/bin/env node
// A file that holds a token, key, cookie or password, and every store that steers the Assistant, gets its
// path from the registry in system-ui-server/src/server/helpers/user-data-paths.js (`protectedStore`, or
// `appmageStateDir`, which is registered whole). The Assistant's sandbox, file tools and path gate are
// built from that registry, so a store that builds its own path would not be covered.
//
// A file name that only reads like a secret, or a place outside the person's home, says so on its line or
// the line above:  // protected-place: <why this needs no registration>
//
// Second rule: every store of ours in a person's data, settings, cache or state folder is classified there,
// as protected (registerProtected) or open with a reason (registerOpen). A new store in neither list fails,
// in the server code, the native programs and the system scripts alike.
import fs from "node:fs/promises";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { SETTINGS_FILES, openStores, protectedStores } from "../subsystems/web-runtime/apps/system-ui-server/src/server/helpers/user-data-paths.js";

const SECRET_FILE = /(["'`])([^"'`\s]*(?:token|secret|cookies?|credential|passwd|password|private)[^"'`\s]*\.(?:json|key|txt|db|sqlite|enc|pem|env|bin|dat)|[^"'`\s]*\.(?:key|pem|kdbx)|(?:[^"'`\s]*[/._-])?(?:keys?|memory)\.json|[^"'`\s]*(?:token|secret|cookies?|credential|password)[^"'`\s]*\.(?:db|sqlite)-(?:wal|shm|journal)|cookies|credentials\.json|(?:[^"'`\s]*\/)?(?:session|auth)\.json|(?:[^"'`\s]*[/-])?(?:(?:refresh|access|agent|session|auth|api)[-_]token|api[-_]?key))\1/giu;
const ASSISTANT_STORE = /(["'`])(?:[^"'`\s]*\/)?(?:desktop-config\/(?:ai|ai-agent|agent)|appmage\/ai-agent)(?:\/[^"'`\s]*)?\1/gu;
const REGISTERED = /\b(?:protectedStore|appmageStateDir|loadOrCreatePersistentSecret|keyringDir)\s*\(|\bkeyringDir\b/u;
const EXEMPT = /protected-place:\s*\S.{8,}/u;
const REGISTRY = "helpers/user-data-paths.js";

// The same stores written as separate parts: join(home, ".config", "desktop-config", "ai").
const JOINED_STORE = /["'`](?:[^"'`\s]*\/)?(?:desktop-config["'`]\s*,\s*["'`](?:ai|ai-agent|agent)|appmage["'`]\s*,\s*["'`]ai-agent)(?:\/[^"'`\s]*)?["'`]/gu;
// The Assistant's folder joined to one that was handed in: join(userConfigDir, "ai-agent", ...).
const JOINED_PART = /(?<=,\s*)["'`]ai-agent(?:\/[^"'`\s]*)?["'`]/gu;
const BARE_TOKEN = /(?:[-_]token|api[-_]?key)$/iu;
const JOIN_CALL = /\b(?:join|resolve)\(/u;

/** The lines of one source file that build such a path without the registry. */
export function unregisteredPlaces(source) {
  const lines = source.split("\n");
  return lines.flatMap((own, index) => {
    // A join whose parts go on over the next lines is read as one.
    let line = own;
    if (JOIN_CALL.test(own)) for (let next = index + 1; next < lines.length && next < index + 6 && (line.match(/\(/gu) || []).length > (line.match(/\)/gu) || []).length; next += 1) line += ` ${lines[next].trim()}`;
    if (/^\s*(?:\/\/|\*|\/\*|import\b)/u.test(line) || EXEMPT.test(line) || EXEMPT.test(lines[index - 1] || "") || REGISTERED.test(line)) return [];
    const names = [...line.matchAll(SECRET_FILE), ...line.matchAll(ASSISTANT_STORE), ...line.matchAll(JOINED_STORE), ...(JOIN_CALL.test(line) ? line.matchAll(JOINED_PART) : [])].map((match) => match[2] || match[0].replace(/["'`]\s*,\s*["'`]/gu, "/").slice(1, -1))
      .filter((name) => !BARE_TOKEN.test(name) || name.includes("/") || JOIN_CALL.test(line)) // "refresh_token" in a request is a field, not a file
      .filter((name) => !/^\/(?:usr|run)\/|^\w+:|\s/u.test(name)); // the OS image, the runtime folder and "setting:x.key" names are no stores
    return names.length ? [{ line: index + 1, text: line.trim().slice(0, 140) }] : [];
  });
}

// ---- every store is classified ------------------------------------------------------------------

/** The registry's entries as [base folder, place under it]; the state and settings folders are ours whole. */
const CLASSIFIED = [...protectedStores(), ...openStores(), ...Object.keys(SETTINGS_FILES).map((rel) => ({ base: "settings", rel }))]
  // The settings folder is registered whole; a file in it is classified by its own name.
  .filter(({ base, rel }) => base !== "settings" || rel).map(({ base, rel }) => base === "appState" ? ["state", path.posix.join("appmage", rel)]
  : base === "settings" ? ["config", path.posix.join("desktop-config", rel)] : [base, rel]);
const ROOTS = { ".local/share": "data", ".config": "config", ".cache": "cache", ".local/state": "state" };
// What a line calls the folder it starts from: dataHome, XDG_CACHE_HOME, user_config_dir(), ("data", "appmage/…").
const BASE_WORDS = [["data", /data_?(?:home|dir)|["'`]data["'`]?[/,]/iu], ["config", /config_?(?:home|dir)|["'`]config["'`]?[/,]/iu],
  ["cache", /cache_?(?:home|dir)|cacheRoot/iu], ["state", /state_?(?:home|dir)/iu]];
// The OS's own folders, the runtime folder and a machine's folders are no person's store.
const NO_PERSON = /(?:\/|["'`])(?:usr|run|etc|opt)\/|\.sock\b|\/?var\/(?:lib|cache)\/|["'`](?:lib|cache)\/appmage|run_?time_?(?:dir|home|root)?\b|runtimeHome/iu;
const BUILDS_PATH = /\b(?:join|resolve|joinPath|path)\(|\.join\(|os\.path|\$\{?(?:HOME|XDG_)|~\/\.|["'`](?:data|config|cache|state)["'`]\s*,/u;

/** The stores one source file names that the registry does not: [{ line, text, store }]. */
export function unclassifiedStores(source) {
  const lines = source.split("\n");
  return lines.flatMap((own, index) => {
    if (/^\s*(?:\/\/|\*|\/\*|#|import\b|use\b|register(?:Protected|Open)\()/u.test(own) || EXEMPT.test(own) || EXEMPT.test(lines[index - 1] || "")) return [];
    let line = own;
    if (JOIN_CALL.test(own)) for (let next = index + 1; next < lines.length && next < index + 6 && (line.match(/\(/gu) || []).length > (line.match(/\)/gu) || []).length; next += 1) line += ` ${lines[next].trim()}`;
    // join(home, ".local", "share", "appmage", "x") and join("appmage").join("x") read as one path.
    const text = line.replace(/["'`]\s*,\s*["'`](?!\.(?:config|cache|local)\/)/gu, "/").replace(/["']\)\.join\(["']/gu, "/");
    const found = [];
    // Without a known base folder, "the state folder is protected whole" says nothing about the name.
    const look = (base, rel) => {
      const place = rel.replace(/\/+$/u, "").replace(/\.$/u, "");
      const ok = CLASSIFIED.some(([b, known]) => (base ? b === base : known !== "appmage") && (place === known || place.startsWith(`${known}/`)));
      if (!ok) found.push({ line: index + 1, text: own.trim().slice(0, 140), store: `${base || "?"}: ${place}` });
    };
    const guess = () => BASE_WORDS.filter(([, words]) => words.test(text)).map(([base]) => base);
    for (const match of text.matchAll(/(?:(\.local\/share|\.local\/state|\.config|\.cache)\/)?(?<![\w@-])appmage((?:\/[\w.-]+)+)/gu)) {
      if (NO_PERSON.test(text)) continue;
      const root = match[1] && ROOTS[match[1]];
      if (!root && !BUILDS_PATH.test(line)) continue; // "appmage/set-workspace": a call to the compositor
      const bases = root ? [root] : guess();
      look(bases.length === 1 ? bases[0] : null, `appmage${match[2]}`);
    }
    // A name that is only known when the program runs says which stores it can be, in a comment.
    if (/["'`]appmage["'`]\s*,\s*[^"'`\s]|(?:\.local\/share|\.config|\.cache)\/appmage\/\$\{/u.test(line) && BUILDS_PATH.test(line) && !NO_PERSON.test(line)) found.push({ line: index + 1, text: own.trim().slice(0, 140), store: "a name put together at run time" });
    for (const match of text.matchAll(/(?:getCurrentUserConfigDir\([^()]*\)|\b(?:user)?configDir|\bsettingsDir\([^()]*\))\s*,\s*["'`]([\w.-]+)/giu)) look("config", `desktop-config/${match[1]}`);
    for (const match of text.matchAll(/\.config\/(desktop-config\/[\w.-]+)/gu)) look("config", match[1]);
    for (const match of own.matchAll(/(?:^|[/"'`])\.cache\/(?!appmage\b|\.)([\w-][\w.-]*)/gu)) if (!NO_PERSON.test(own)) look("cache", match[1]);
    return found;
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const { stdout } = await promisify(execFile)("git", ["ls-files", "-co", "--exclude-standard", "subsystems/web-runtime/apps/*/src/server/*.js", "subsystems/web-runtime/apps/user-session-server/src/*.js"], { cwd: root, maxBuffer: 1 << 26 });
  const problems = [];
  const files = [...new Set(stdout.trim().split("\n"))].filter((file) => file && !file.endsWith(REGISTRY));
  if (files.length < 200) throw new Error(`Only ${files.length} server files were found; the check would prove nothing`);
  for (const file of files) for (const { line, text } of unregisteredPlaces(await fs.readFile(path.join(root, file), "utf8"))) problems.push(`${file}:${line}: ${text}`);
  if (problems.length) {
    process.stderr.write(`Paths of secret or Assistant files that do not come from the registry (${problems.length}). Use protectedStore() from ${REGISTRY}, or say why not with "// protected-place: ...":\n  ${problems.join("\n  ")}\n`);
    process.exitCode = 1;
  }
  const others = await promisify(execFile)("git", ["ls-files", "-co", "--exclude-standard", "subsystems/*.rs", "subsystems/*.go", "subsystems/*.py", "subsystems/*.service", "subsystems/*.conf", "mkosi.extra/usr/lib", "mkosi.extra/usr/bin", "mkosi.extra/usr/local"], { cwd: root, maxBuffer: 1 << 26 });
  const native = [...new Set(others.stdout.trim().split("\n"))].filter((file) => file && !/\/tests?\/|_test\.go$|tests?\.rs$|\.(?:md|json|png|svg|pem|desktop|js|css|html)$/u.test(file));
  if (native.length < 150) throw new Error(`Only ${native.length} native and system files were found; the check would prove nothing`);
  const stores = [];
  for (const file of [...files, ...native]) {
    const source = await fs.readFile(path.join(root, file), "utf8").catch(() => "");
    for (const { line, text, store } of unclassifiedStores(source)) stores.push(`${file}:${line}: ${store}  (${text})`);
  }
  if (stores.length) {
    process.stderr.write(`Stores of a person's data that are not classified (${stores.length}). Add each to ${REGISTRY}: registerProtected() when it holds the person's own content, a secret or something that steers the system, else registerOpen() with the reason; or say on the line "// protected-place: <why this is no store>":\n  ${stores.join("\n  ")}\n`);
    process.exitCode = 1;
  }
  if (!process.exitCode) process.stdout.write(`check-protected-places: OK (${files.length} server files, ${native.length} native and system files, ${protectedStores().length} protected and ${openStores().length} open stores)\n`);
}
