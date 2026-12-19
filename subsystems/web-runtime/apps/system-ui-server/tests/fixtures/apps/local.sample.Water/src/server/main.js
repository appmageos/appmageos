// Sample installed app backend: a water log in the app's own data folder.
import { readFile, writeFile, readdir } from "node:fs/promises";
import { execFile } from "node:child_process";
import net from "node:net";
import path from "node:path";
import { app } from "@appmage/app-sdk/server";

const GOAL_ML = 2000;
const logFile = () => path.join(app.dataDir, "water.json");
const today = () => new Date().toISOString().slice(0, 10);
async function load() {
  try { return JSON.parse(await readFile(logFile(), "utf8")); } catch { return { days: {} }; }
}

app.command("add-water", async ({ ml }) => {
  const log = await load();
  log.days[today()] = (log.days[today()] || 0) + ml;
  await writeFile(logFile(), JSON.stringify(log));
  return { added: ml, totalMl: log.days[today()], goalMl: GOAL_ML };
});

app.command("today", async () => {
  const total = (await load()).days[today()] || 0;
  return { totalMl: total, goalMl: GOAL_ML, left: Math.max(0, GOAL_ML - total) };
});

// Test only: what this process can reach from inside its sandbox.
app.command("probe-sandbox", async () => {
  const out = { dataDir: app.dataDir };
  const tryRead = async (p) => { try { return (await readdir(p)).length; } catch (e) { return e.code; } };
  for (const p of ["/home", "/run/user", "/run/appmage", "/var/lib/appmage", "/srv/app", "/srv/data"]) out[p] = await tryRead(p);
  try { await writeFile("/usr/appmage-probe", "x"); out.writeUsr = "WROTE"; } catch (e) { out.writeUsr = e.code; }
  out.systemctl = await new Promise((r) => execFile("/usr/bin/systemctl", ["--version"], (e) => r(e ? e.code : "RAN")));
  out.network = await new Promise((r) => {
    const s = net.connect({ host: "1.1.1.1", port: 443, timeout: 1500 }, () => { s.destroy(); r("CONNECTED"); });
    s.on("error", (e) => r(e.code)); s.on("timeout", () => { s.destroy(); r("TIMEOUT"); });
  });
  try { out.secret = await app.secrets.get("token"); } catch (e) { out.secret = e.code; }
  return out;
});

app.on("lifecycle", async ({ phase, from, to }) => {
  if (phase === "migrate-data") await writeFile(path.join(app.dataDir, "migrated.json"), JSON.stringify({ from, to }));
});

// Test only: unsaved work the OS waits for (or asks about) at logout/restart/shutdown.
app.command("save-slowly", async ({ seconds }) => {
  const work = await app.session.busy({ label: "Saving the water log", kind: "unsaved" });
  setTimeout(() => { work.release().catch(() => {}); }, seconds * 1000);
  return { busy: work.id, forSeconds: seconds };
});

// Test only: this app's own keyring scope.
app.command("remember-token", async ({ token }) => app.secrets.set("token", token));
