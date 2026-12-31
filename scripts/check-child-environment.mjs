#!/usr/bin/env node
// A program the session server starts gets an environment built for it (childEnvironment), never the
// server's own, and no value of an environment is written into a command. Fails the build, `just sync`
// and the full tests on, in the server code of every app and of the session runtime:
//   copy     process.env copied or handed over as a whole;
//   setenv   a value in a --setenv= argument (systemd-run takes it from its own environment by name);
//   command  the command of buildUserCommand used without its environment;
//   bun      Bun.spawn without `env`: it passes the environment the server was started with;
//   inherit  a program started without `env`, so with whatever the server has. The programs in INHERITS may:
//            our own helpers and system tools that only answer a question or pass on a request;
//   person   the environment of our helpers (childEnvironment) in a file that starts a shell for a person: PERSON_SHELLS
//            use personEnvironment, so nothing about our own server shows in a tab;
//   secret   a secret read from process.env instead of serverSecret();
//   proc     a path through /proc/<the server's own pid>. On a release image the server is closed to other programs
//            (session/undumpable.js), so a program it starts can't use one; development images and tests don't show that.
//            Open folders are handed over with forChild() or confinedTool(..., { cwd }) (helpers/open-places.js).
// Rule: project/docs/architecture/specs/privilege-elevation-and-root-execution.md, "What a started program gets".
// A line that is right anyway says why: `// env-ok: <reason>`.
// Run: node scripts/check-child-environment.mjs
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isSecretName } from "../subsystems/web-runtime/apps/user-session-server/src/runtime-kit/ServerSecrets.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const runtime = "subsystems/web-runtime";
/** The two files that may read the whole environment: they are the rule. */
export const HELPERS = Object.freeze(["ChildEnvironment.js", "ServerSecrets.js"].map((file) => `${runtime}/apps/user-session-server/src/runtime-kit/${file}`));

/** The files that start a shell a person types in. */
export const PERSON_SHELLS = Object.freeze(["services/PtySessionService.js", "ai/tools/PersistentShellSession.js"].map((file) => `${runtime}/apps/system-ui-server/src/server/${file}`));

/** Programs that may be started without `env`, each kind with its reason. */
export const INHERITS = Object.freeze([
  { why: "our own helper at a fixed path in the read-only system; it starts nothing for the caller", path: /^\/usr\/lib\/appmage\/[\w-]+$/u },
  { why: "asks the account database, systemd or the kernel one question, and starts no program of its own", names: ["getent", "id", "locale", "loginctl", "homectl", "localectl", "networkctl",
    "journalctl", "udevadm", "pgrep", "stat", "/usr/bin/du", "/usr/bin/flock", "/usr/bin/chattr", "/usr/bin/busctl"] },
  { why: "passes a request to the person's systemd, which starts the unit in the environment of its own manager", names: ["systemctl", "/usr/bin/systemctl"] },
]);
const inherits = (program) => INHERITS.some(({ path: pattern, names }) => (names ? names.includes(program) : pattern.test(program)));

const COPIES = [
  [/\.\.\.\s*\(?\s*process\.env\b(?!\s*[.[?])/gu, "copies the server's environment"],
  [/\benv\s*:\s*process\.env\b(?!\s*[.[?])/gu, "gives a program the server's environment"],
  [/\b(?:Object\.(?:assign|entries|fromEntries|values)|structuredClone|JSON\.stringify)\([^()]*\bprocess\.env\b(?!\s*[.[?])/gu, "copies the server's environment"],
  [/\b(?:let|const|var)\s+\w+\s*=\s*process\.env\s*[;,\n]/gu, "keeps the server's environment under another name"],
  [/[?:]\s*process\.env\s*[;,)\n]/gu, "gives a program the server's environment"],
];
// `env = process.env` as a default is fine where a path is worked out from it, not in a file that hands `env` on to a program.
const HANDED_ON = /[{,]\s*env\s*[,}]/u;
const DEFAULT = /\benv\s*=\s*process\.env\b(?!\s*[.[?])/gu;

/** The findings of one file: [{line, kind, text}]. */
export function check(source, { file = "" } = {}) {
  if (HELPERS.includes(file)) return [];
  const lines = source.split("\n");
  const found = [];
  const add = (index, kind, text) => {
    const line = source.slice(0, index).split("\n").length;
    const own = lines[line - 1];
    if (/^\s*(?:\/\/|\*|\/\*)/u.test(own) || /\/\/ env-ok: \S/u.test(own)) return;
    if (!found.some((f) => f.line === line && f.kind === kind)) found.push({ line, kind, text });
  };
  for (const [pattern, text] of COPIES) for (const m of source.matchAll(pattern)) add(m.index, "copy", `${text}: use childEnvironment(extra)`);
  if (/["'](?:node:)?child_process["']/u.test(source) && HANDED_ON.test(source)) {
    for (const m of source.matchAll(DEFAULT)) add(m.index, "copy", "a file that starts programs takes the server's environment as a default: use childEnvironment()");
  }
  if (PERSON_SHELLS.includes(file)) for (const m of source.matchAll(/\bchildEnvironment\b/gu)) add(m.index, "person", "a person's shell gets personEnvironment(extra), without the values of our own server");
  for (const m of source.matchAll(/--setenv=(?:\$\{[^}]*\}|[A-Za-z_]\w*)=/gu)) add(m.index, "setenv", "writes a value into a command: --setenv=NAME takes it from the environment");
  for (const m of source.matchAll(/\.buildUserCommand\((?:[^()]|\([^()]*\))*\)\s*\.(?:command|file|args)\b/gu)) add(m.index, "command", "drops the environment the command needs: use runUserCommand");
  for (const m of source.matchAll(/\/proc(?:\/\$\{\s*process\.pid|\/?["'`]\s*[+,]\s*(?:String\()?process\.pid)\b/gu)) add(m.index, "proc", "a path through this server's own /proc/<pid>, which is closed to other programs on a release image: hand open folders over with forChild()");
  for (const m of source.matchAll(/\bBun\.spawn(?:Sync)?\(/gu)) {
    if (!/\benv\b/u.test(callText(source, m.index + m[0].length - 1))) add(m.index, "bun", "Bun.spawn without env passes the environment the server was started with: give env: childEnvironment()");
  }
  for (const m of source.matchAll(/\bprocess\.env(?:\?)?(?:\.([A-Za-z_]\w*)|\[\s*["'`]([^"'`]+)["'`]\s*\])/gu)) {
    const name = m[1] || m[2];
    if (isSecretName(name.replace(/\$\{[^}]*\}/gu, "X"))) add(m.index, "secret", `reads the secret ${name} from the environment: use serverSecret(name)`);
  }
  for (const { index, text: call, name } of starts(source)) {
    if (/\benv\b/u.test(call)) continue;
    const program = programOf(source, call, name);
    if (program && inherits(program)) continue;
    add(index, "inherit", `starts ${program || "a program"} with the server's environment: give env: childEnvironment(), or list a helper in INHERITS with its reason`);
  }
  return found.sort((a, b) => a.line - b.line);
}

const STARTERS = ["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync", "fork"];

/** The calls in SOURCE that start a program: child_process under every name the file gives it, and injected stand-ins. */
function* starts(source) {
  const names = new Map(); // the name in this file -> the function
  for (const m of source.matchAll(/import\s*\{([^}]*)\}\s*from\s*["'](?:node:)?child_process["']|\{([^}]*)\}\s*=\s*await import\(["'](?:node:)?child_process["']\)/gu)) {
    for (const part of (m[1] || m[2]).split(",")) {
      const [name, alias] = part.trim().split(/\s+as\s+|\s*:\s*/u);
      if (STARTERS.includes(name)) names.set(alias || name, name);
    }
  }
  if (!names.size && !/["'](?:node:)?child_process["']/u.test(source)) return;
  for (const m of source.matchAll(/([\w$]+)\s*=\s*(?:util\.)?promisify\((\w+)\)/gu)) if (names.has(m[2])) names.set(m[1], names.get(m[2]));
  for (const m of source.matchAll(/(?:util\.)?promisify\((\w+)\)\(/gu)) {
    if (names.has(m[1])) yield { index: m.index, name: names.get(m[1]), text: callText(source, m.index + m[0].length - 1) };
  }
  // A test's stand-in: `spawn = nodeSpawn`, `execFileImpl = execFile`, `this.spawn = spawn`.
  for (const m of source.matchAll(/\b([\w$]+)\s*=\s*(?:[\w.]+\s*\|\|\s*)?(\w+)\b(?!\s*[(.\w])/gu)) if (names.has(m[2]) && !names.has(m[1])) names.set(m[1], names.get(m[2]));
  for (const m of source.matchAll(/(?<![\w$])((?:this\.)?)([\w$]+)\s*\(/gu)) {
    if (!names.has(m[2])) continue;
    const before = source.slice(Math.max(0, m.index - 12), m.index);
    if (/(?:function|async|get)\s+$/u.test(before) || (!m[1] && /\.$/u.test(before))) continue;
    const text = callText(source, m.index + m[0].length - 1);
    if (/^\s*\{/u.test(source.slice(m.index + m[0].length - 1 + text.length))) continue; // a method with that name
    yield { index: m.index, name: names.get(m[2]), text };
  }
}

/** The program a call starts: a literal, or a constant of the same file. For a command line, its only command. */
function programOf(source, call, name) {
  const first = /^\(\s*(?:"([^"]*)"|'([^']*)'|`([^`]*)`|([A-Za-z_$][\w$]*))/u.exec(call);
  if (!first) return null;
  let program = first[1] ?? first[2] ?? first[3];
  if (first[4]) program = new RegExp(`\\bconst ${first[4].replaceAll("$", "\\$")}\\s*=\\s*["']([^"']+)["']`, "u").exec(source)?.[1];
  if (!program) return null;
  if (name !== "exec" && name !== "execSync") return program;
  return /[|;&<>\n]|\$\(/u.test(program.replace(/\$\{[^}]*\}/gu, "")) ? null : program.trim().split(/\s/u)[0];
}

/** The arguments of the call whose "(" is at START. */
function callText(source, start) {
  let depth = 0;
  let quote = null;
  for (let i = start; i < source.length; i += 1) {
    const c = source[i];
    if (quote) {
      if (c === "\\") i += 1;
      else if (c === quote) quote = null;
    } else if (c === '"' || c === "'" || c === "`") quote = c;
    else if (c === "(") depth += 1;
    else if (c === ")" && (depth -= 1) === 0) return source.slice(start, i + 1);
  }
  return source.slice(start);
}

async function sources(directory) {
  const entries = await readdir(path.join(root, directory), { recursive: true, withFileTypes: true }).catch((error) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  return entries.filter((e) => e.isFile() && /\.m?js$/u.test(e.name) && !e.name.includes(".transpiled."))
    .map((e) => path.relative(root, path.join(e.parentPath, e.name))).filter((file) => !file.includes("node_modules/"));
}

/** Every server file of the apps, the session runtime and the SDK. */
export async function serverFiles() {
  const apps = (await readdir(path.join(root, runtime, "apps"), { withFileTypes: true })).filter((e) => e.isDirectory()).map((e) => `${runtime}/apps/${e.name}/src/server`);
  const folders = [...apps, `${runtime}/apps/user-session-server/src`, `${runtime}/packages/app-sdk/src/server`];
  return [...new Set((await Promise.all(folders.map(sources))).flat())].sort();
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const files = await serverFiles();
  let count = 0;
  for (const file of files) {
    for (const finding of check(await readFile(path.join(root, file), "utf8"), { file })) {
      count += 1;
      process.stderr.write(`${file}:${finding.line}: ${finding.text}\n`);
    }
  }
  if (PERSON_SHELLS.some((file) => !files.includes(file))) { process.stderr.write("check-child-environment: a file of PERSON_SHELLS is gone; name the one that starts the shell now\n"); process.exit(1); }
  if (files.length < 100) { process.stderr.write("check-child-environment: the server code was not found\n"); process.exit(1); }
  if (count) { process.stderr.write(`check-child-environment: ${count} to fix\n`); process.exit(1); }
  process.stdout.write(`check-child-environment: ${files.length} files, every started program gets a built environment\n`);
}
