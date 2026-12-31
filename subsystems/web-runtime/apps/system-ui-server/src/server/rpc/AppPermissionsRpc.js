// What each installed app may do, for Settings > Apps (list, revoke, grant).
// System only: an app never reads or changes its own or another app's grants. Installing and
// updating record grants in-process (PermissionGate.install/update), not through this RPC.
import { BaseRpc, rpcMethod, z } from "../../../../user-session-server/src/runtime-kit/index.js";
import { permissionGate } from "../permissions/PermissionGate.js";
import * as ask from "../helpers/settings-questions.js";

const appId = z.string().min(1).max(160);
const grant = z.string().min(1).max(240);

export default class AppPermissionsRpc extends BaseRpc {
  @rpcMethod({ ownerApps: ["org.appmage.Settings"], permission: "system-only", risk: "read",
    description: "The installed apps and, for each, the permissions it asked for and which of them you granted.",
    intents: ["what may my installed apps do", "which apps may use the camera"],
    schema: z.object({}).optional() })
  async listApps() {
    return { ok: true, apps: await permissionGate.list() };
  }

  @rpcMethod({ ownerApps: ["org.appmage.Settings"], permission: "system-only", risk: "local-write", asksPerson: { says: ask.revokePermission }, check: "AppPermissionsRpc.listApps",
    description: "Take a permission back from an installed app; its next call needing it is refused or asks again.",
    intents: ["take a permission away from an app"],
    schema: z.object({ appId, permission: grant }) })
  async revoke({ appId: id, permission }) {
    const app = await permissionGate.revoke(id, permission);
    return app ? { ok: true, app } : { ok: false, error: `${id} is not an installed app` };
  }

  @rpcMethod({ ownerApps: ["org.appmage.Settings"], paths: { path: "none" }, permission: "system-only", risk: "local-write", asksPerson: { says: ask.forgetFile }, check: "AppPermissionsRpc.listApps",
    description: "Take back a file or folder you picked for an installed app (or all of them); its next call on it is refused.",
    schema: z.object({ appId, path: z.string().min(1).max(4096).optional() }) })
  async forgetFile({ appId: id, path }) {
    const app = await permissionGate.forgetPicked(id, path ?? null);
    return app ? { ok: true, app } : { ok: false, error: `${id} is not an installed app` };
  }

  @rpcMethod({ ownerApps: ["org.appmage.Settings"], permission: "system-only", risk: "local-write", asksPerson: { says: ask.grantPermission }, check: "AppPermissionsRpc.listApps",
    description: "Grant an installed app a permission it asked for (never a system-only one).",
    schema: z.object({ appId, permission: grant }) })
  async grant({ appId: id, permission }) {
    return { ok: true, app: await permissionGate.grant(id, permission) };
  }
}
