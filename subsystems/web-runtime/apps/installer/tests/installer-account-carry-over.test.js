// 0.3 slice: the live session's AppMage Account goes to the installer daemon
// with the plan, on installerctl's stdin (then a D-Bus argument), never in argv or the page.
// "Keep me signed in": the refresh token itself, read from this session's own keyring; otherwise
// only the account's name and email (for "Sign back in as ..."). A successful install signs the live
// session out; a failed one lifts the hold. Tokens below are synthetic.
import test from "node:test";
import assert from "node:assert/strict";
import InstallerService from "../src/server/services/InstallerService.js";

const TOKEN = "SYNTHETIC-live-refresh-0123456789";
const PROFILE = { fullName: "A", username: "a", computerName: "a-pc", language: "en_US.UTF-8", keyboard: "us", timezone: "UTC", password: "synthetic-password" };

function harness({ signedIn = true } = {}) {
  const events = [];
  const accounts = {
    async handOverForInstall() { events.push("handOver"); return signedIn ? { refreshToken: TOKEN, portalUrl: "https://portal.example.invalid", email: "person@example.invalid", name: "P", subscriptionId: "s1" } : null; },
    async signedInAccount() { return signedIn ? { email: "person@example.invalid", name: "P", subscriptionId: "s1", portalUrl: "https://portal.example.invalid" } : null; },
    async finishHandOver({ installed }) { events.push(installed ? "signedOut" : "released"); return { ok: true }; },
    async confirmHandOver() { events.push("confirmed"); return true; },
  };
  const service = new InstallerService({ getService: async (name) => { if (name === "AppMageAccountService") return accounts; throw new Error("missing"); } });
  service.isInstalled = async () => false; service.policyPath = "/nonexistent/machine-policy.json";
  const logged = [];
  service.log = { warn: (...a) => logged.push(a), info: (...a) => logged.push(a), error: (...a) => logged.push(a), debug() {} };
  const runs = [];
  let progress = { running: true, complete: false };
  service.execInstallerctl = async (args, { input }) => {
    runs.push({ args, input });
    if (args[0] === "get-progress") return { stdout: JSON.stringify(progress) };
    return { stdout: JSON.stringify({ id: "plan", profile: { username: "a" } }) };
  };
  return { service, events, runs, logged, setProgress: (p) => { progress = p; } };
}

test("Keep me signed in: the token goes on stdin only, never argv", async () => {
  const h = harness();
  await h.service.createErasePlan("disk-1", { ...PROFILE, keepSignedIn: true });
  const [{ args, input }] = h.runs;
  assert.deepEqual(args, ["plan-erase", "disk-1"]);
  const sent = JSON.parse(input);
  assert.equal(sent.appmageAccount.refreshToken, TOKEN);
  assert.equal(sent.keepSignedIn, undefined, "the page's switch is not passed on");
  assert.ok(!args.join(" ").includes(TOKEN));
  assert.ok(!JSON.stringify(h.logged).includes(TOKEN));
  assert.deepEqual(h.events, ["handOver"]);
});

test("unticked: only the account's name and email, and any earlier hand-over is lifted", async () => {
  const h = harness();
  await h.service.createCoexistPlan("disk-1", { useFreeSpaceBytes: 1, shrink: null }, { ...PROFILE, keepSignedIn: false });
  const sent = JSON.parse(h.runs[0].input);
  assert.deepEqual(sent.appmageAccount, { email: "person@example.invalid", name: "P", subscriptionId: "s1", portalUrl: "https://portal.example.invalid" });
  assert.deepEqual(h.events, ["released"]);
});

test("signed out: nothing is sent", async () => {
  const out = harness({ signedIn: false });
  await out.service.createReinstallPlan("disk-1", "retain", { ...PROFILE, keepSignedIn: true });
  assert.equal(JSON.parse(out.runs[0].input).appmageAccount, undefined);
  const portableOut = harness({ signedIn: false });
  await portableOut.service.createPortablePlan({ ...PROFILE, keepSignedIn: true });
  assert.equal(JSON.parse(portableOut.runs[0].input).appmageAccount, undefined);
});

test("the portable USB path carries the sign-in the same way as a disk", async () => {
  const portable = harness();
  await portable.service.createPortablePlan({ ...PROFILE, keepSignedIn: true, carry: { files: true, settings: true } });
  const [{ args, input }] = portable.runs;
  assert.deepEqual(args, ["plan-portable"]);
  const sent = JSON.parse(input);
  assert.equal(sent.appmageAccount.refreshToken, TOKEN, "on stdin");
  assert.equal(sent.keepSignedIn, undefined);
  assert.equal(sent.carryFiles, undefined, "the USB keeps its files where they are");
  assert.ok(!args.join(" ").includes(TOKEN));
  assert.ok(!JSON.stringify(portable.logged).includes(TOKEN));
  assert.deepEqual(portable.events, ["handOver"]);
  const unticked = harness();
  await unticked.service.createPortablePlan({ ...PROFILE, keepSignedIn: false });
  assert.deepEqual(JSON.parse(unticked.runs[0].input).appmageAccount, { email: "person@example.invalid", name: "P", subscriptionId: "s1", portalUrl: "https://portal.example.invalid" });
  assert.deepEqual(unticked.events, ["released"]);
});

test("the end of the install settles the hand-over: signed out after success, released after failure", async () => {
  const h = harness();
  await h.service.getExecutionProgress();
  assert.deepEqual(h.events, [], "nothing while it runs");
  h.setProgress({ complete: true, success: true });
  await h.service.getExecutionProgress();
  assert.deepEqual(h.events, ["signedOut"]);
  const failed = harness();
  failed.setProgress({ complete: true, success: false, error: "INSTALL_FAILED" });
  await failed.service.getExecutionProgress();
  assert.deepEqual(failed.events, ["released"]);
});

test("an installed system never hands anything over", async () => {
  const h = harness();
  h.service.isInstalled = async () => true;
  await assert.rejects(h.service.createErasePlan("disk-1", { ...PROFILE, keepSignedIn: true }), { code: "INSTALLED_SYSTEM" });
  assert.deepEqual(h.events, []);
});

test("starting the install keeps the handed-over sign-in held until it ends", async () => {
  const h = harness();
  await h.service.executePlan("plan");
  assert.deepEqual(h.events, ["confirmed"]);
  assert.deepEqual(h.runs.at(-1).args, ["execute", "plan"]);
});

test("the first screen opens once per live boot, only where the installer is offered", async () => {
  const { mkdtemp, rm, writeFile } = await import("node:fs/promises");
  const os = (await import("node:os")).default;
  const path = (await import("node:path")).default;
  const home = await mkdtemp(path.join(os.tmpdir(), "try-or-install-"));
  try {
    const bootIdPath = path.join(home, "boot_id");
    await writeFile(bootIdPath, "boot-a\n");
    const service = new InstallerService(null);
    service.isOffered = async () => true;
    assert.deepEqual(await service.claimTryOrInstall({ home, bootIdPath }), { show: true });
    assert.deepEqual(await service.claimTryOrInstall({ home, bootIdPath }), { show: false }, "signing out and in again does not open it twice");
    await writeFile(bootIdPath, "boot-b\n");
    assert.deepEqual(await service.claimTryOrInstall({ home, bootIdPath }), { show: true });
    service.isOffered = async () => false;
    await writeFile(bootIdPath, "boot-c\n");
    assert.deepEqual(await service.claimTryOrInstall({ home, bootIdPath }), { show: false }, "never on an installed system");
    assert.deepEqual(await service.claimTryOrInstall({ home: "/", bootIdPath }), { show: false }, "nor for the greeter");
  } finally { await rm(home, { recursive: true, force: true }); }
});

test("the desktop opens it on its first screen through that one claim", async () => {
  const { readFile } = await import("node:fs/promises");
  const init = await readFile(new URL("../../system-ui-server/src/server/services/OSDesktopInitService.js", import.meta.url), "utf8");
  assert.match(init, /claim = await installer\.claimTryOrInstall\(\{ home: runtimeHome \}\)/);
  assert.match(init, /if \(claim\?\.show\) \{[\s\S]*?registry\.launchApp\("org\.appmage\.Installer", \{ tab: "first-run" \}\)/);
  assert.doesNotMatch(init, /isOffered\(/, "the claim is the one availability call");
});

test("every plan's RPC schema declares keepSignedIn, the USB drive's included (zod drops fields it doesn't declare)", async () => {
  const { readFile } = await import("node:fs/promises");
  const rpc = await readFile(new URL("../src/server/rpc/InstallerRpc.js", import.meta.url), "utf8");
  for (const method of ["createErasePlan", "createPortablePlan", "createCoexistPlan", "createReinstallPlan"]) {
    const end = rpc.indexOf(`async ${method}(`);
    const start = rpc.lastIndexOf("@rpcMethod(", end);
    assert.ok(end > 0 && start > 0, method);
    assert.match(rpc.slice(start, end), /keepSignedIn: z\.boolean\(\)\.optional\(\)/, method);
    assert.match(rpc.slice(start, end), /previousPlan: z\.string\(\)\.max\(64\)\.optional\(\)/, `${method}: the re-plan's earlier plan id`);
  }
});
