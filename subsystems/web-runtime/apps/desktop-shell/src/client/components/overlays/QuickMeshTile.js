// P1-AC14: Quick Settings › Mesh — the tile's words from the §7.6 status object
// (MeshRpc.status). Pure functions: OsQuickSettings fetches and binds; the tile opens Settings ›
// Mesh, where an administrator turns the mesh on or off (no admin action from Quick Settings).

/**
 * @returns {null | { active: boolean, warning: boolean, text: string }} null hides the tile
 *   (meshd isn't running here: a computer that never joined an account has no mesh to show).
 */
export function meshTileState(status, t) {
  if (!status || status.code === "MESH_OFF") return null;
  if (status.ok === false) return { active: false, warning: true, text: t("Unavailable") };
  switch (status.state) {
    case "connected": return { active: true, warning: false, text: t("{count} online", { count: Number(status.peersOnline) || 0 }) };
    case "disabled": return { active: false, warning: false, text: t("Off") };
    case "enrolling": return { active: true, warning: true, text: t("Connecting") };
    case "degraded": return { active: true, warning: true, text: t("Degraded") };
    case "revoked": return { active: false, warning: true, text: t("Removed from the mesh") };
    default: return { active: false, warning: true, text: t("Error") };
  }
}

export function meshTileHtml(tile, t, esc) {
  if (!tile) return "";
  return `
        <button class="grid-toggle-btn ${tile.active ? "active" : ""} ${tile.warning ? "warning" : ""}" id="quick-mesh" type="button" data-testid="quick-mesh">
          <div class="toggle-icon"><i class="bi bi-diagram-3"></i></div>
          <div class="toggle-label">${esc(t("Mesh"))}<br><small>${/* label-ok: our own words for the state */ esc(tile.text)}</small></div>
        </button>`;
}

/** True when two tile states (or two hidden tiles) look the same. */
export function sameMeshTile(a, b) {
  if (!a || !b) return !a && !b;
  return a.active === b.active && a.warning === b.warning && a.text === b.text;
}

/** Update the rendered tile button in place to `tile` (which is not null). */
export function applyMeshTile(button, tile) {
  button.classList.toggle("active", Boolean(tile.active));
  button.classList.toggle("warning", Boolean(tile.warning));
  const small = button.querySelector("small");
  // label-ok: our own words for the state
  if (small) small.textContent = tile.text;
}

/** The mesh row's word in the AppMage Account detail (English key; the caller translates it). */
export function quickMeshWord(status) {
  if (!status || status.ok === false) return status?.code === "MESH_OFF" ? "Not running" : "Unavailable";
  return ({ connected: "Connected", disabled: "Off", enrolling: "Connecting", degraded: "Degraded", revoked: "Removed from the mesh" })[status.state] || "Error";
}
