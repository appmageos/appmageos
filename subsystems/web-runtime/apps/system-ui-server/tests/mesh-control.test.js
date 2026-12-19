// P1: turning the mesh on/off and leaving it are administrator actions: a Settings
// elevation token with mesh.manage, then only the typed session-agent verbs (never a shell).
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { MeshControl, MESH_SCOPE } from "../src/server/mesh/MeshControl.js";

function parts({ granted }) {
  const checked = [], ran = [];
  const elevation = { verifyElevationToken(token, need) { checked.push([token, need]); return token === granted; } };
  const root = { async run(args, opts) { ran.push([args, opts.domain]); return { ok: true }; } };
  return { checked, ran, control: new MeshControl({ elevation, root }) };
}

test("on, off and leave reach Root1 only as typed verbs, with the Settings mesh.manage grant", async () => {
  const { checked, ran, control } = parts({ granted: "tok" });
  await control.setEnabled(true, "tok");
  await control.setEnabled(false, "tok");
  await control.leave("tok");
  assert.deepEqual(ran, [[["mesh-set-enabled", "on"], "Mesh"], [["mesh-set-enabled", "off"], "Mesh"], [["mesh-leave"], "Mesh"]]);
  assert.deepEqual(checked[0][1], { appId: "org.appmage.Settings", scopes: ["mesh.manage"] });
});

test("without the grant nothing reaches the session agent", async () => {
  const { ran, control } = parts({ granted: "tok" });
  for (const call of [() => control.setEnabled(true, undefined), () => control.setEnabled(false, "other"), () => control.leave("other")]) {
    await assert.rejects(call(), e => e.code === "ELEVATION_REQUIRED");
  }
  assert.deepEqual(ran, []);
});

test("mesh.manage is a scope the elevation service grants and the Settings unlock asks for", async () => {
  const service = await readFile(new URL("../src/server/services/OSElevationService.js", import.meta.url), "utf8");
  const unlock = await readFile(new URL("../../settings/src/client/components/OsSettingsShell.js", import.meta.url), "utf8");
  const allowed = service.slice(service.indexOf("const ALLOWED_SCOPES"), service.indexOf("]);"));
  assert.match(allowed, new RegExp(`"${MESH_SCOPE.replace(".", "\\.")}"`));
  const asked = unlock.slice(unlock.indexOf("async ensureElevated()"), unlock.indexOf("if (elevatedToken)"));
  assert.match(asked, /"mesh\.manage"/);
});

test("the session agent forwards only mesh-set-enabled on|off and mesh-leave, never user-first", async () => {
  const agent = await readFile(new URL("../../../session-agent/src/main.rs", import.meta.url), "utf8");
  assert.match(agent, /"mesh-set-enabled" if args\.len\(\) == 2 && matches!\(id, "on" \| "off"\)/);
  assert.match(agent, /"mesh-leave" if args\.len\(\) == 1 =>/);
  const userFirst = agent.slice(agent.indexOf("fn is_user_first_operation"), agent.indexOf("fn notify_root_elevation"));
  assert.doesNotMatch(userFirst, /mesh-/);
});

test("desktop sessions read the mesh status socket through the appmage-mesh-read group sysusers creates", async () => {
  const unit = await readFile(new URL("../../user-session-server/systemd/user-session-server@.service", import.meta.url), "utf8");
  const sysusers = await readFile(new URL("../../../../../mkosi.extra/usr/lib/sysusers.d/appmage-mesh.conf", import.meta.url), "utf8");
  assert.match(unit, /^SupplementaryGroups=appmage-mesh-read$/m);
  assert.match(sysusers, /^g appmage-mesh-read -$/m);
  assert.doesNotMatch(unit, /appmage-mesh-ctl/, "sessions never get the control socket");
});
