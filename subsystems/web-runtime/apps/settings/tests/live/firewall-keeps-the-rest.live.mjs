// A command that changes one part of the firewall keeps the rest: with a port rule of its own and the Boxes kept off the home
// network, only "firewall on" is sent; both must still be there, also after the firewall's service was started again.
// The administrator's question is answered from outside: just instance auth-prompt --expect firewall.manage.
// Run: just test-app-script <instance> <uid> settings/tests/live/firewall-keeps-the-rest.live.mjs
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { LiveApp } from "./live-app.mjs";

const [, , uid] = process.argv, run = (...args) => promisify(execFile)(args[0], args.slice(1), { timeout: 60_000 }).then(({ stdout }) => stdout);
const app = new LiveApp({ uid, appId: "org.appmage.Settings", name: "Settings" });
const PARTS = ["enabled", "workloads", "supernet", "customRules"], plain = (policy) => JSON.stringify(PARTS.map((part) => policy[part]));
const policy = () => app.rpc("FirewallRpc.getPolicy");
// The approval belongs to the open Settings window, so the command is sent from there, without the page's own form.
const send = async (change) => (await app.look(app.target.controllerInstanceId, [{ action: "eval", code: `
  const seen = new Set(), find = (o, depth = 0) => { if (!o || typeof o !== "object" || seen.has(o) || depth > 4) return null; seen.add(o);
    if (typeof o.elevationToken === "string" && typeof o.rpc === "function") return o;
    for (const key of Object.keys(o)) { let v; try { v = o[key]; } catch { continue; } const got = v instanceof Node ? null : find(v, depth + 1); if (got) return got; } return null; };
  const shell = find(app); if (!shell) return { error: "Settings holds no approval" };
  try { await shell.rpc("FirewallRpc.configure", ${JSON.stringify(change)}, { elevationToken: shell.elevationToken }); return { ok: true }; } catch (error) { return { error: String(error?.message || error) }; }` }]))[0];
const sent = async (change) => { const answer = await send(change); if (!answer?.ok) throw new Error(answer?.error || "No answer"); };
const inUse = () => run("nft", "list", "ruleset");

let before, back = null;
try {
  await app.pastWelcome();
  before = await policy();
  await app.openFromLauncher();
  process.stderr.write("PASSWORD MAY BE GIVEN settings.system: Settings, page firewall\n");
  await app.person([{ action: "click", selector: '.sidebar-btn[data-tab="firewall"]' }, { action: "wait", selector: "#btn-tab-unlock", state: "visible", timeout: 20_000 }, { action: "sleep", ms: 500 }, { action: "click", selector: "#btn-tab-unlock" }]);
  await app.person([{ action: "wait", selector: "#fw-master-toggle-group", state: "visible", timeout: 60_000 }]);
  // Put back while the window with the approval is open.
  back = async () => { await sent(Object.fromEntries(PARTS.map((part) => [part, before[part]]))); if (plain(await policy()) !== plain(before)) throw new Error("The firewall's settings are not as before"); };
  const rule = { id: "appmage-live-rule", name: "appmage-live", type: "port", direction: "inbound", protocol: "tcp", port: 18099, action: "accept", enabled: true };
  const workloads = before.workloads.map((one) => (one.zone === "container" ? { ...one, lanAccess: false } : one));
  await sent({ customRules: [...before.customRules, rule], workloads });
  const set = await policy();
  await app.test("Only \"firewall on\" keeps the rule and the access of Boxes", { job: "firewall-turn-on-off", way: "assistant" }, async () => {
    if (!set.customRules.some((one) => one.id === rule.id) || set.workloads.find((one) => one.zone === "container").lanAccess !== false) throw new Error("The rule was not set");
    await sent({ enabled: true });
    const now = await policy();
    if (plain(now) !== plain(set)) throw new Error(`Changed: ${plain(set)} -> ${plain(now)}`);
    if (!(await inUse()).includes("18099")) throw new Error("The port is not open in the running firewall");
  });
  await app.test("The same after the firewall's service was started again", { job: "firewall-rules", way: "reopen" }, async () => {
    await run("systemctl", "restart", "appmage-firewall.service");
    const now = await app.until(async () => { const one = await policy(); return one.inForce === true && one; }, "The firewall is not in force again");
    if (plain(now) !== plain(set)) throw new Error(`Changed: ${plain(set)} -> ${plain(now)}`);
    if (!(await inUse()).includes("18099")) throw new Error("The port is not open in the running firewall");
  });
} finally { try { await back?.(); } finally { await app.finish(); } }
