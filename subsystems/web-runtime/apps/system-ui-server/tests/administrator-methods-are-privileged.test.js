// What ends in a Root1 method for administrators is declared as such. The firewall and remote login were ordinary local
// changes for the Assistant's question and the policy, because the class was guessed from the RPC's own lines and the
// approval was checked in a shared helper. Root1's table is the list of what needs an administrator; every such method
// names here which RPCs reach it, so a new one can't be forgotten.
// Not seen here: a second RPC that reaches a method already listed, and RPCs that need an administrator only for some
// inputs (the sign-in screen's background, another person's sign-in photo, the Assistant's settings for the whole device).
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { extractAgentSources } from "../../../../../scripts/lib/agent-sources.mjs";

const TABLE = new URL("../../../../../mkosi.extra/usr/lib/appmage/appmage_dbus_server/authorization.py", import.meta.url);
/** Root1 method: the RPCs that end there. An empty list needs its reason. */
const REACHED_BY = {
  CacheClear: ["DiskRpc.clearAccountCache"],
  DiskFormat: ["DiskRpc.format"],
  DiskBtrfs: ["DiskRpc.btrfs"],
  SecurityConfigSet: ["SecurityRpc.setIngressConfig"],
  SecuritySignaturesRefresh: ["SecurityRpc.updateSignatures"],
  FirewallConfigure: ["FirewallRpc.configure"],
  FirewallApply: ["FirewallRpc.apply"],
  RemoteLoginSet: ["FirewallRpc.setRemoteLogin"],
  MeshSetEnabled: ["MeshRpc.setEnabled"],
  MeshLeave: ["MeshRpc.leave"],
  MachinesNetworkIsolate: ["MachinesNetworkRpc.isolate"],
  NetworkConfigure: ["SystemRpc.saveNetworkInterfaceConfig"],
  PrinterManage: ["SystemRpc.addPrinter", "SystemRpc.removePrinter", "SystemRpc.setPrinterPaused"],
  LoginScreenPictureSet: ["WallpaperRpc.changeLoginWallpaper"],
  OwnImageForget: [], // no RPC: an administrator types it (appmage-rootctl own-image-forget)
  RunAgentTerminal: [], // no RPC: the Assistant's run_privileged tool, which always asks
  Install: ["SubsystemRpc.install"],
  Update: ["SubsystemRpc.update"],
  Uninstall: ["SubsystemRpc.uninstall"],
  SetEnabled: ["SubsystemRpc.setEnabled"],
  Control: ["SubsystemRpc.controlContainer"],
  Reset: ["SubsystemRpc.resetUserData"],
  GroupManage: ["SystemRpc.createGroup", "SystemRpc.deleteGroup", "SystemRpc.addUserToGroup", "SystemRpc.removeUserFromGroup"],
  RemovedAccountErase: ["DiskRpc.eraseKeptAccount"],
  KillProcess: ["SystemRpc.killProcess"],
  KillProcessVerified: ["SystemRpc.killProcess"],
  StartUpdate: ["UpdateRpc.startUpdate"],
  CancelUpdate: ["UpdateRpc.cancelUpdate"],
  SetUpdatePreferences: ["UpdateRpc.setPreferences"],
  RemoteAgentEnroll: ["SupernetRpc.attachWithKey"],
  RemoteAgentMigrate: [], // no RPC: OSSupernet moves an older registration by itself
  RemoteAgentClear: ["SupernetRpc.detach"],
  MachineAccountAuthorize: ["AppMageAccountRpc.setRemoteLogin", "AppMageAccountRpc.setRemoteLoginUser"],
  UsersSetHomeLimit: ["SystemRpc.setHomeLimit"],
  OwnImageForget: [], // no RPC: an administrator with appmage-rootctl
  ConfigureAutologin: ["SystemRpc.enableAutologin", "SystemRpc.disableAutologin"],
  SetClock: ["SystemRpc.setClock"],
  SetAutomaticTime: ["SystemRpc.setAutomaticTime"],
  SetAiDevicePolicy: ["AiAgentRpc.saveGlobalPermissionPolicy"],
  SetPortalUrl: ["SupernetRpc.setPortalUrl"],
};

/** Every method of the table with an administrator class: the direct rows, the named classes and the grouped rows. */
function administratorMethods(source) {
  const classes = new Set([...source.matchAll(/^([A-Z_]+) = administrator\(/gmu)].map(([, name]) => name));
  const rows = [...source.matchAll(/^ {4}"(\w+)": (?:(administrator)\(|([A-Z_]+)\b)/gmu)].filter(([, , direct, name]) => direct || classes.has(name)).map(([, method]) => method);
  const groups = [...source.matchAll(/\*\*\{name: ([A-Z_]+) for name in \(([^)]*)\)\}/gu)].filter(([, name]) => classes.has(name))
    .flatMap(([, , names]) => [...names.matchAll(/"(\w+)"/gu)].map(([, method]) => method));
  return [...new Set([...rows, ...groups])].sort();
}

test("every administrator method of Root1 names the RPCs that reach it", async () => {
  const found = administratorMethods(await readFile(TABLE, "utf8"));
  assert.ok(found.length > 25, String(found.length));
  assert.deepEqual(Object.keys(REACHED_BY).sort(), found);
});

test("an RPC that needs an administrator is never declared as an ordinary change", { timeout: 60_000 }, async () => {
  const { rpc } = await extractAgentSources({ check: true });
  const risks = new Map(rpc.methods.map((method) => [method.id, method.risk]));
  const weak = Object.values(REACHED_BY).flat().filter((id) => !["privileged", "destructive"].includes(risks.get(id)));
  assert.deepEqual(weak.map((id) => `${id}: ${risks.get(id) ?? "no such method"}`), []);
});
