// Spec: docs/panels/date-and-time.md "What Apply does": Apply reads the system's own time zone and
// network time back and fails, saying so, when the system did not take them; never a false success.
import test from "node:test";
import assert from "node:assert/strict";

const { default: DateTimePanel } = await import("../src/client/components/panels/DateTimePanel.js");

function shellFor(systemAfterSave) {
  const calls = [];
  const shell = { settings: { timezone: "Europe/Paris", ntp: false, use24h: true }, t: (k, p) => k.replace("{what}", p?.what ?? ""),
    ensureElevated: async () => "token",
    rpc: async (method, params) => {
      calls.push(method);
      if (method === "OSConfigurationRpc.getSettings") return { ...shell.settings, ...systemAfterSave };
      return true;
    } };
  return { shell, calls };
}

test("Apply fails and names what the system refused", async () => {
  const panel = new DateTimePanel();
  const { shell } = shellFor({ timezone: "Asia/Kolkata", ntp: true });
  await assert.rejects(panel.save(shell), /did not apply the time zone, network time/);
  assert.equal(shell.settings.timezone, "Asia/Kolkata", "the page shows the system's real value");
});

test("Apply succeeds when the system reports the chosen values", async () => {
  const panel = new DateTimePanel();
  const { shell, calls } = shellFor({ timezone: "Europe/Paris", ntp: false });
  assert.deepEqual(await panel.save(shell), { success: true });
  assert.ok(calls.includes("OSConfigurationRpc.saveSettings"));
});

test("Apply asks for no administrator password: timedated decides, and a refusal is read back", async () => {
  const panel = new DateTimePanel();
  const { shell } = shellFor({ timezone: "Europe/Paris", ntp: false });
  let asked = 0;
  shell.ensureElevated = async () => { asked += 1; return "token"; };
  assert.deepEqual(await panel.save(shell), { success: true });
  assert.equal(asked, 0);
});
