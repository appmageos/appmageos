// Administrator changes to the mesh on this computer (spec §7.2, privilege-elevation checklist):
// the Settings unlock's elevation token must carry `mesh.manage`; the session agent forwards only
// the typed verbs `mesh-set-enabled on|off` and `mesh-leave`; Root1 MeshSetEnabled / MeshLeave
// check org.appmage.mesh.manage in Root1's authorization table and tell appmage-meshd as uid 0.
export const MESH_SCOPE = "mesh.manage";
export const SETTINGS_APP = "org.appmage.Settings";

export class MeshControl {
  /**
   * @param {object} opts
   * @param {{ verifyElevationToken(token: string, need: object): boolean }} opts.elevation
   * @param {{ run(args: string[], opts?: object): Promise<object> }} opts.root Root1ClientService
   */
  constructor({ elevation, root }) {
    this.elevation = elevation;
    this.root = root;
  }

  requireAdmin(token) {
    if (!this.elevation.verifyElevationToken(token, { appId: SETTINGS_APP, scopes: [MESH_SCOPE] })) {
      throw Object.assign(new Error("Administrator approval is needed to change the mesh. Unlock Settings and try again."), { code: "ELEVATION_REQUIRED" });
    }
  }

  async setEnabled(enabled, token) {
    this.requireAdmin(token);
    return this.root.run(["mesh-set-enabled", enabled ? "on" : "off"], { timeout: 90_000, domain: "Mesh" });
  }

  async leave(token) {
    this.requireAdmin(token);
    return this.root.run(["mesh-leave"], { timeout: 90_000, domain: "Mesh" });
  }
}
