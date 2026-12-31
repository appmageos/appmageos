import { escapeHtml } from "@appmage/app-sdk";

// What a person is told about a machine's state: one place for the word, the dot and the reason, so a machine that failed or
// can't be reached is never called stopped in one list and something else in another.

const WORDS = {
  running: "Running", paused: "Paused", stopped: "Stopped", starting: "Starting", stopping: "Stopping",
  creating: "Creating", updating: "Updating", deleting: "Deleting", error: "Failed", unknown: "Unknown"
};
const CODES = { DISK_MISSING: "Disk missing", NEVER_MADE: "Creation failed" };

/** The engine has no such machine any more. It is not made anew unless the person asks (ComponentManager.startComponent). */
export const diskMissing = (comp) => comp?.live?.errorCode === "DISK_MISSING";

/** Its engine (Incus or Podman) does not answer. */
export const unreachable = (comp) => comp?.live?.health === "unknown" && comp.live.providerStatus === "unavailable";

/** { word (English, a translation key), dot (class of .env-dot), color } */
export function machineStatus(comp) {
  const health = comp?.live?.health || "unknown";
  const word = (health === "error" && CODES[comp.live.errorCode]) || WORDS[health] || WORDS.unknown;
  return {
    word,
    dot: health === "running" ? "running" : health === "paused" ? "paused" : health === "error" ? "failed" : "",
    color: health === "running" ? "var(--os-success)" : health === "error" ? "var(--os-danger)" : "var(--machines-muted)"
  };
}

/** The sentence under a machine's name when something is wrong with it, or "". The engine's own message is not for people. */
export function machineProblem(comp, t) {
  const live = comp?.live || {};
  if (diskMissing(comp)) return t("The disk of this machine can't be found, so it can't be started. Nothing new was made in its place.");
  if (live.health === "error" && live.errorCode === "NEVER_MADE") return t("This machine could not be created, so it has no disk yet. Start tries to create it again.");
  if (unreachable(comp)) return t("The part of the system that runs this machine doesn't answer, so whether it is running isn't known.");
  if (live.health === "error" || (live.health === "stopped" && live.error)) return t("The last change to this machine didn't work. Try it again. If it fails again, open Live Logs.");
  return "";
}

/** "Others on your network can reach …" for a container whose ports are open, or "". */
export function openPortsText(comp, t) {
  const ports = [...new Set((comp?.live?.openPorts || []).map((item) => item.port))];
  if (!ports.length) return "";
  const reach = t("Others on your network can reach port {ports} of this machine, unless the firewall stops them.", { ports: ports.join(", ") });
  return comp.live.portsUnfinished ? `${t("Closing the ports was not finished, so they are still open. Everything in the machine is as it was.")} ${reach}` : reach;
}

/** A line across the view, with one button (class action-reload) when `reload` names it. */
export function noticeHtml(text, reload = "") {
  return text ? `<div class="machines-notice" role="status"><i class="bi bi-exclamation-triangle"></i> <span>${escapeHtml(text)}</span>${reload ? `<button type="button" class="machines-btn machines-btn-secondary action-reload">${escapeHtml(reload)}</button>` : ""}</div>` : "";
}
