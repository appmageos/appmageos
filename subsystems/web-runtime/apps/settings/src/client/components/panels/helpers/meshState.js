// The mesh state words and tone, shared by Settings › Mesh and its private-network row (NetworkCard).

/** The panel's words for each meshd state (the server's `label` is English, for the CLI). */
export function meshStateText(t, status) {
  if (!status || status.ok === false) {
    return status?.code === "MESH_OFF" ? t("Not running") : t("Unavailable");
  }
  return ({
    disabled: t("Off"),
    enrolling: t("Connecting"),
    connected: t("Connected"),
    degraded: t("Degraded"),
    revoked: t("Removed from the mesh"),
  })[status.state] || t("Error");
}

/** The badge tone for a state: on, warning or off. */
export function meshTone(status) {
  if (!status || status.ok === false || status.state === "disabled") return "off";
  if (status.state === "connected") return "on";
  return "warning";
}
