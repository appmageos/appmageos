// The firewall and remote login can be switched off, and on again at the same place after Settings was closed and opened.
// With the real mouse. The administrator's question is answered from outside: just instance auth-prompt --expect firewall.manage.
// Run: APPMAGE_LIVE_DETACHED=1 just test-app-script <instance> <uid> settings/tests/live/firewall-switches.live.mjs
// A timer of the system brings remote login and the firewall back in any case: a computer reached over SSH must not be lost.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { LiveApp } from "./live-app.mjs";

const [, , uid] = process.argv, run = (...args) => promisify(execFile)(args[0], args.slice(1), { timeout: 60_000 }).then(({ stdout }) => stdout);
const app = new LiveApp({ uid, appId: "org.appmage.Settings", name: "Settings" });
const wait = (selector) => ({ action: "wait", selector, state: "visible", timeout: 20_000 }), rest = (ms) => ({ action: "sleep", ms });
const BACK = "appmage-live-remote-back", JOB = "switched-off-and-on-again";
const login = () => app.rpc("FirewallRpc.getRemoteLogin"), policy = () => app.rpc("FirewallRpc.getPolicy");
const SWITCHES = [
  { name: "The firewall", group: "#fw-master-toggle-group", is: async () => { const now = await policy(); return now.enabled !== false && now.inForce !== false; }, isOff: async () => { const now = await policy(); return now.enabled === false && now.inForce !== true; } },
  { name: "Remote login", group: "#fw-remote-login-toggle-group", is: async () => { const now = await login(); return now.enabled && now.active; }, isOff: async () => { const now = await login(); return !now.enabled && !now.active; } },
];
const turn = async (one, value) => {
  await app.openFromLauncher();
  await app.person([{ action: "click", selector: '.sidebar-btn[data-tab="firewall"]' }, wait("#btn-tab-unlock"), rest(500), { action: "click", selector: "#btn-tab-unlock" }]);
  await app.person([{ ...wait(one.group), timeout: 60_000 }, rest(1500), { action: "click", selector: `${one.group} .fw-toggle-btn[data-val="${value}"]` }]);
  await app.until(value ? one.is : one.isOff, `${one.name}: still ${value ? "off" : "on"}`, 100_000);
  await app.close();
};

try {
  await app.pastWelcome();
  const before = await policy(), remote = await login();
  await run("systemd-run", "--collect", `--unit=${BACK}`, "--on-active=600", "/bin/sh", "-c", `${remote.enabled ? "systemctl enable --now sshd.service; " : ""}systemctl restart appmage-firewall.service`);
  for (const one of SWITCHES) {
    if (!(await one.is())) { app.notRun(one.name, { job: JOB, way: "person" }, "It was off before the test"); continue; }
    if ((await app.windows?.())?.length) await app.close().catch(() => null);
    await app.test(`${one.name}: off, closed, opened, on again`, { job: JOB, way: "person" }, async () => { await turn(one, false); await turn(one, true); });
  }
  const after = await policy(), plain = ({ customRules, workloads, supernet, enabled }) => JSON.stringify({ customRules, workloads, supernet, enabled });
  await app.test("The rules are the same as before", { job: JOB, way: "failure" }, async () => { if (plain(after) !== plain(before)) throw new Error(`The rules changed: ${plain(before)} -> ${plain(after)}`); });
  if (await SWITCHES[0].is() && (await login()).enabled === remote.enabled) await run("systemctl", "stop", `${BACK}.timer`);
} finally { await app.finish(); }
