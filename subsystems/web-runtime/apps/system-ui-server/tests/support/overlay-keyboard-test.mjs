#!/usr/bin/env node
// Regression for the overlay keyboard bug: a game on the layer-shell overlay must receive REAL key presses
// (not just runtime.invoke-injected ones). Uses the QEMU monitor's `sendkey` to hold a real key in the guest.
// Dev VM only (needs the QEMU HMP socket).
//   APPMAGE_UID=953 node overlay-keyboard-test.mjs --instance default [--monitor /tmp/qemu-monitor.sock]
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readFile } from "node:fs/promises";
import { JustInstanceTransport } from "./JustInstanceTransport.js";
import { ExperienceRuntimeClient } from "./ExperienceRuntimeClient.js";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../../../..");
const args = Object.fromEntries(process.argv.slice(2).reduce((a, x, i, all) => (x.startsWith("--") ? [...a, [x.slice(2), all[i + 1]]] : a), []));
const monitor = args.monitor || "/tmp/qemu-monitor.sock";
const client = new ExperienceRuntimeClient(new JustInstanceTransport({ instance: args.instance || "default", repoRoot }));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sendkey = (key, holdMs) => new Promise((resolve, reject) => {
  const s = net.createConnection(monitor, () => { setTimeout(() => s.write(`sendkey ${key} ${holdMs}\r\n`), 200); setTimeout(() => { s.end(); resolve(); }, holdMs + 700); });
  s.on("error", reject);
});
const checks = [];
const check = (name, ok, detail) => { checks.push(ok); console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail !== undefined ? " " + JSON.stringify(detail) : ""}`); };

const ensured = await client.ensureProject();
const put = async (rel, text) => { const dest = `${ensured.path}/${rel}`; await client.makeProjectDir(path.posix.dirname(dest)); await client.writeProjectFile(dest, text); };
const base = path.join(repoRoot, "subsystems/web-runtime/experience-host/assets/default-project/src");
await put("src/entrypoints/space-flight.js", await readFile(path.join(base, "entrypoints/space-flight.js"), "utf8"));
await put("src/systems/flight.js", await readFile(path.join(base, "systems/flight.js"), "utf8"));
for (const mode of ["overlay", "bounded"]) {
  const session = await client.launch(ensured.path, "space-flight", mode);
  await client.waitReady(session.id, { timeoutMs: 30000 });
  const state = async () => { const r = await client.invoke(session.id, "getFlightState", []); return r?.result ?? r?.value ?? r; };
  try {
    await sleep(1500);
    const before = await state();
    await sendkey("d", 1500);
    const after = await state();
    check(`a REAL key press turns the ship in ${mode} mode`, Math.abs(after.yaw - before.yaw) > 0.5, { yawBefore: +before.yaw.toFixed(2), yawAfter: +after.yaw.toFixed(2), inputMode: after.inputMode });
  } finally {
    await client.destroy(session.id);
  }
}
process.exit(checks.every(Boolean) ? 0 : 1);
