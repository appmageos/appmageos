#!/usr/bin/env node
// Runs a whole `bun test` suite and fails when the run did not really finish (2026-12-16).
//
// bun runs every test file in one process, so one file that calls process.exit() ends the whole run early: bun
// prints no summary, and the exit code is whatever that file chose (0 included). That hid 45 failures and 9 errors
// in system-ui-server behind a "clean" run. This wrapper streams bun's output unchanged and then requires
// bun's closing line, "Ran N tests across M files.", with M equal to the number of test files bun collects in the
// directory. A missing line or a short count fails the run (exit 1) with the reason, whatever bun's exit code was.
//
//   node scripts/run-bun-suite.mjs <dir> [--limit-minutes=N] [bun test flags...]
//
// Only flags are passed through: a path filter would change what "every file" means, so run bun directly for that.
import { spawn } from "node:child_process";
import { readdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { withTestHome } from "./lib/test-home.mjs";

// bun test's own file patterns: *.test.*, *_test.*, *.spec.*, *_spec.* with a JS/TS extension.
const TEST_FILE = /(\.|_)(test|spec)\.(js|jsx|ts|tsx|mjs|cjs|mts|cts)$/;
// bun stops a test after 5 s unless told otherwise. Tests that start many programs or copy files take longer than that
// on a busy machine; one that hangs still fails.
const TIME_LIMIT = "--timeout=60000";
// Every file gets a global object and modules of its own: bun runs all files in one process, and a file that put a
// `window`, a `document` or a timer of its own in place left it to the files after it (7 false failures in desktop-shell).
const ALONE = "--isolate";
// A test that keeps the processor busy can't be stopped by bun itself; the whole run ends after this long.
const LIMIT_MINUTES = 45;
const SUMMARY = /^Ran (\d+) tests? across (\d+) files?\./m;

const DECORATORS = "node can't read decorators, and the test loads the source of an RPC class";
const STAYS_OPEN = "every test passes, but node's process does not end: workers, timers or servers of the services stay open";
/**
 * Test files that pass with bun, which runs the product, and not with `node --test`, each with its reason (checked
 * one by one, 2026-12-23). Files that import "bun:" modules themselves are not listed: their first lines say it.
 */
export const BUN_ONLY = Object.freeze({
  "subsystems/web-runtime/apps/browser/tests/browser-controller.test.js": DECORATORS,
  "subsystems/web-runtime/apps/browser/tests/browser-login-store.test.js": DECORATORS,
  "subsystems/web-runtime/apps/files/tests/files-agent-control.test.js": DECORATORS,
  "subsystems/web-runtime/apps/files/tests/files-pass-safety.test.js": DECORATORS,
  "subsystems/web-runtime/apps/phone/tests/dialer-ux.test.js": STAYS_OPEN,
  "subsystems/web-runtime/apps/system-ui-server/tests/agent-remember-approval.test.js": STAYS_OPEN,
  "subsystems/web-runtime/apps/system-ui-server/tests/app-package-assets.test.js": "the session server hands out files with Bun.file",
  "subsystems/web-runtime/apps/system-ui-server/tests/login-screen.test.js": STAYS_OPEN,
  "subsystems/web-runtime/apps/system-ui-server/tests/online-accounts.test.js": STAYS_OPEN,
  "subsystems/web-runtime/apps/system-ui-server/tests/os-cfg-cannot-be-replaced.test.js": STAYS_OPEN,
  "subsystems/web-runtime/apps/system-ui-server/tests/os-session-services.test.js": STAYS_OPEN,
  "subsystems/web-runtime/apps/system-ui-server/tests/posix-locale.test.js": "the locale repair waits on a timer that does not keep node running; a session server runs on",
  "subsystems/web-runtime/apps/system-ui-server/tests/thread-store-concurrent-append.test.js": STAYS_OPEN,
  "subsystems/web-runtime/apps/system-ui-server/tests/unified-contacts.test.js": STAYS_OPEN,
  "subsystems/web-runtime/apps/system-ui-server/tests/unified-mail.test.js": STAYS_OPEN,
});

/** The test files bun collects under dir (node_modules and dot directories skipped), sorted. */
export async function collectTestFiles(dir) {
  const found = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) found.push(...await collectTestFiles(full));
    else if (entry.isFile() && TEST_FILE.test(entry.name)) found.push(full);
  }
  return found.sort();
}

/** {tests, files} from bun's closing summary line, or null when the run printed none. */
export function parseSummary(output) {
  const m = SUMMARY.exec(output);
  return m ? { tests: Number(m[1]), files: Number(m[2]) } : null;
}

/** null when the run is complete, else the reason it is not. */
export function incompleteReason(output, collected) {
  const summary = parseSummary(output);
  if (!summary) return "bun printed no \"Ran N tests across M files\" line: a test file ended the run early (process.exit?)";
  if (summary.files < collected) return `bun ran ${summary.files} of the ${collected} test files it should have collected`;
  return null;
}

async function main(argv) {
  const [dir, ...given] = argv;
  const limit = given.find(f => /^--limit-minutes=[\d.]+$/u.test(f));
  const minutes = limit ? Number(limit.split("=")[1]) : LIMIT_MINUTES;
  const flags = given.filter(f => f !== limit);
  if (!dir || flags.some(f => !f.startsWith("-"))) {
    process.stderr.write("usage: run-bun-suite.mjs <dir> [bun test flags...]\n");
    return 2;
  }
  const collected = (await collectTestFiles(path.resolve(dir))).length;
  if (collected === 0) {
    process.stderr.write(`run-bun-suite: no test files under ${dir}\n`);
    return 1;
  }
  let tail = "";
  const keep = chunk => { tail = (tail + chunk).slice(-16384); };
  let late = false;
  const code = await withTestHome(env => new Promise((resolve, reject) => {
    const child = spawn("bun", ["test", ALONE, ...(flags.some(f => f.startsWith("--timeout")) ? [] : [TIME_LIMIT]), ...flags], { cwd: dir, env, stdio: ["ignore", "pipe", "pipe"] });
    const timer = setTimeout(() => { late = true; child.kill("SIGKILL"); }, minutes * 60_000);
    child.stdout.on("data", c => { process.stdout.write(c); keep(c.toString()); });
    child.stderr.on("data", c => { process.stderr.write(c); keep(c.toString()); });
    child.on("error", reject);
    child.on("close", (status, signal) => { clearTimeout(timer); resolve(signal ? 1 : status ?? 1); });
  }));
  if (late) {
    process.stderr.write(`\nrun-bun-suite: STOPPED: the run did not end within ${minutes} minutes\n`);
    return 1;
  }
  const reason = incompleteReason(tail, collected);
  if (reason) {
    process.stderr.write(`\nrun-bun-suite: INCOMPLETE RUN (bun exit ${code}): ${reason}\n`);
    return 1;
  }
  return code;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then(code => { process.exitCode = code; }, err => {
    process.stderr.write(`run-bun-suite: ${err.message}\n`);
    process.exitCode = 1;
  });
}
