// A malware scan answers "clean" only when the scanner checked every file; what it could not check is counted with
// the reason. The scanner's lines here are those of clamscan 1.5.5.
import test from "node:test";
import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import SecurityService from "../src/server/services/SecurityService.js";
import { readScan, scanResult } from "../src/server/helpers/scan-result.js";

const dir = await mkdtemp(path.join(os.tmpdir(), "scan-"));
test.after(() => rm(dir, { recursive: true, force: true }));
const scanned = path.join(dir, "scanned"); // the folder that is scanned
await mkdir(scanned);
const signatureDir = path.join(dir, "signatures");
await mkdir(signatureDir);
await writeFile(path.join(signatureDir, "daily.cvd"), `ClamAV-VDB:08 Dec 2026 06-27 +0000:28205:355834:90:X:X:builder:1796711251${" ".repeat(500)}`);

async function scan(output, exit, { daemon = false, request = {}, home = dir, signatures = true, program: other } = {}) {
  const program = path.join(dir, "scanner"), args = path.join(dir, "args");
  await writeFile(program, `#!/bin/sh\nprintf '%s\\n' "$@" > '${args}'\nprintf '%b' '${output}'\nexit ${exit}\n`);
  await chmod(program, 0o755);
  const socket = path.join(dir, "clamd.ctl");
  if (daemon) await writeFile(socket, ""); else await rm(socket, { force: true });
  const updates = [];
  const tasks = { createTask: () => ({ id: "t1" }), updateTask: (_task, change) => updates.push(change), cancelTask() {} };
  const service = Object.assign(Object.create(SecurityService.prototype), {
    appServer: { getService: async (name) => (name === "TaskRunnerService" ? tasks : { getCurrentUser: () => ({ home }) }) },
    clamdSocket: socket, scanners: { daemon: other || program, direct: other || program }, clamDir: signatures ? signatureDir : path.join(dir, "no-signatures"),
  });
  return { updates, args, answer: await service.scanTarget({ targetPath: scanned, ...request }).catch((error) => error) };
}

test("every file checked and nothing found is clean", async () => {
  const { answer, updates } = await scan("/a: OK\\n/b: Empty file\\nScanned files: 2\\n", 0);
  assert.deepEqual([answer.outcome, answer.clean, answer.checkedFiles, answer.notChecked], ["clean", true, 2, []]);
  assert.equal(answer.summary, "No threats detected! Files checked: 2.");
  assert.equal(updates.at(-1).message, "No threats detected!");
});

test("without signatures nothing is checked, and the answer says so", async () => {
  const { answer, updates } = await scan("/a: OK\\n", 0, { signatures: false });
  assert.deepEqual([answer.outcome, answer.clean, answer.checkedFiles], ["incomplete", false, 0]);
  assert.deepEqual(answer.notChecked, [{ reason: "no-signatures", count: null }]);
  assert.deepEqual([updates.at(-1).status, updates.at(-1).message], ["failed", "Not everything could be checked"]);
});

test("a scanner that ends with a problem or does not start is no clean result", async () => {
  const ended = await scan("Scanned files: 0\\n", 2);
  assert.deepEqual([ended.answer.clean, ended.answer.notChecked], [false, [{ reason: "scanner-error", count: null }]]);
  const missing = await scan("", 0, { program: path.join(dir, "no-scanner") });
  assert.deepEqual([missing.answer.clean, missing.answer.notChecked], [false, [{ reason: "scanner-unavailable", count: null }]]);
});

test("files that could not be checked are counted with their reason", async () => {
  const { answer, updates } = await scan("/a: OK\\n/b: Access denied\\n/c: Can\\0047t open directory.\\n/big: Heuristics.Limits.Exceeded.MaxFileSize FOUND\\n/big: Virus(es) detected ERROR\\nTotal errors: 3\\n", 1);
  assert.deepEqual([answer.outcome, answer.clean, answer.infectedFiles, answer.checkedFiles], ["incomplete", false, 0, 1]);
  assert.deepEqual(answer.notChecked, [{ reason: "no-permission", count: 2 }, { reason: "too-large", count: 1 }]);
  assert.equal(updates.at(-1).message, "Not everything could be checked");
  assert.doesNotMatch(answer.summary, /No threats/u);
});

test("the daemon's answer for a folder is counted by the files that are there", async () => {
  const folder = path.join(dir, "three");
  await mkdir(folder, { recursive: true });
  for (const name of ["a", "b", "c"]) await writeFile(path.join(folder, name), "x");
  const fine = await scan(`${folder}: OK\\n`, 0, { daemon: true, request: { targetPath: folder } });
  assert.deepEqual([fine.answer.clean, fine.answer.checkedFiles], [true, 3]);
  const denied = await scan(`${folder}/a: Access denied. ERROR\\n`, 2, { daemon: true, request: { targetPath: folder } });
  assert.deepEqual([denied.answer.clean, denied.answer.checkedFiles, denied.answer.notChecked], [false, 2, [{ reason: "no-permission", count: 1 }]]);
});

test("a folder the account may not open is told, also when the scanner says nothing of it", () => {
  const read = readScan({ stdout: "/x: OK\n", code: 0, daemon: true, foundFiles: 4, unreadable: 1 });
  assert.deepEqual(read.notChecked, [{ reason: "no-permission", count: 1 }]);
});

test("an empty folder was not checked clean: there was nothing", async () => {
  const { answer } = await scan("Scanned files: 0\\n", 0);
  assert.deepEqual([answer.outcome, answer.clean, answer.summary], ["nothing", false, "There was no file to check."]);
});

test("a cancelled scan is not a clean one", () => {
  const result = scanResult({ checkedFiles: 5, cancelled: true });
  assert.deepEqual([result.outcome, result.clean], ["incomplete", false]);
  assert.match(result.summary, /cancelled before it was finished/u);
});

test("a threat is reported, with what was left out beside it", async () => {
  const { answer } = await scan("/a: Eicar-Test FOUND\\n/b: Access denied\\nInfected files: 1\\nTotal errors: 1\\n", 1);
  assert.deepEqual([answer.outcome, answer.threats[0].threat], ["threats", "Eicar-Test"]);
  assert.match(answer.summary, /^1 threat\(s\) detected! Not everything could be checked\./u);
});

test("every sentence of a result is in the dictionaries", async () => {
  const reasons = ["no-signatures", "scanner-unavailable", "scanner-error", "cancelled"].map((reason) => ({ reason, count: null }))
    .concat(["no-permission", "too-large", "timed-out", "scanner-error"].map((reason) => ({ reason, count: 2 })));
  const texts = [scanResult({ notChecked: reasons, threats: [{}], checkedFiles: 1 }), scanResult({ checkedFiles: 0 }), scanResult({ checkedFiles: 1 })].flatMap(({ words }) => words.map(({ text }) => text));
  for (const language of ["en", "es", "ar", "ta", "hi"]) {
    const words = JSON.parse(await readFile(new URL(`../src/client/i18n/${language}.json`, import.meta.url), "utf8"));
    assert.deepEqual(texts.filter((text) => !words[text]), [], language);
  }
});

test("only scan-result.js says that a scan found nothing", { timeout: 60_000 }, async () => {
  const apps = new URL("../../", import.meta.url), found = [];
  for (const root of ["system-ui-server/src", "settings/src", "files/src", "browser/src", "desktop-shell/src", "app-center/src"]) {
    const names = (await readdir(new URL(root, apps), { recursive: true }).catch(() => [])).filter((name) => /\.m?js$/u.test(name) && !/transpiled|vendor|node_modules/u.test(name));
    await Promise.all(names.map(async (name) => {
      if (/no (threats|viruses|malware) (was |were )?(found|detected)/iu.test(await readFile(new URL(`${root}/${name}`, apps), "utf8"))) found.push(`${root}/${name}`);
    }));
  }
  assert.deepEqual(found, ["system-ui-server/src/server/helpers/scan-result.js"]);
});

test("a refresh of the signatures that failed is not answered as done", async () => {
  const service = Object.assign(Object.create(SecurityService.prototype), { getStatus: async () => ({}),
    appServer: { getService: async (name) => (name === "Root1ClientService" ? { run: async () => { throw new Error("no network"); } } : null) } });
  await assert.rejects(service.updateSignatures(), /no network/u);
});

test("without signatures the protection is not shown as active", async () => {
  const clamdSocket = path.join(dir, "clamd.ctl"), clamDir = path.join(dir, "none-here");
  await writeFile(clamdSocket, "");
  const service = Object.assign(Object.create(SecurityService.prototype), { clamdSocket, clamDir, getIngressConfig: async () => ({ enabled: true }) });
  assert.equal((await service.getStatus()).active, false);
});

test("the quick scan covers Downloads and the Desktop, as the page says", async () => {
  const home = path.join(dir, "home");
  for (const name of ["Downloads", "Desktop"]) await mkdir(path.join(home, name), { recursive: true });
  const { args } = await scan("Scanned files: 2\\n", 0, { request: { targetPath: "quick", scanType: "quick" }, home });
  const given = await readFile(args, "utf8");
  assert.match(given, /home\/Downloads\n/u);
  assert.match(given, /home\/Desktop\n/u);
});

test("a folder that isn't there has its own code", async () => {
  const { answer } = await scan("", 0, { request: { targetPath: path.join(dir, "none") } });
  assert.equal(answer.code, "SCAN_PATH_MISSING");
});
