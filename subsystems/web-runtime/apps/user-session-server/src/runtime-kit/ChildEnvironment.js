// The environment of every program the session server starts. It is built from this list, never copied
// from the server's own: what is not named here does not reach a program unless its caller passes it.
// scripts/check-child-environment.mjs fails the build on a program started with process.env.
// Rule: privilege-elevation-and-root-execution.md, "What a started program gets".
import { isSecretName } from "./ServerSecrets.js";

const NAMES = new Set([
  // The person and their session.
  "PATH", "HOME", "USER", "LOGNAME", "SHELL", "LANG", "LANGUAGE", "TZ", "TMPDIR", "HOSTNAME",
  "TERM", "COLORTERM", "TERM_PROGRAM", "TERM_PROGRAM_VERSION", "NO_COLOR", "EDITOR", "VISUAL", "PAGER", "BROWSER",
  "DISPLAY", "XAUTHORITY", "DBUS_SESSION_BUS_ADDRESS", "DBUS_SYSTEM_BUS_ADDRESS", "SSH_AUTH_SOCK", "GNUPGHOME",
  "DESKTOP_SESSION", "GNOME_KEYRING_CONTROL", "XMODIFIERS",
  // Screen readers and speech.
  "NO_AT_BRIDGE", "AT_SPI_BUS_ADDRESS", "ACCESSIBILITY_ENABLED",
  // Reaching the network.
  "http_proxy", "https_proxy", "ftp_proxy", "all_proxy", "no_proxy", "HTTP_PROXY", "HTTPS_PROXY", "FTP_PROXY", "ALL_PROXY", "NO_PROXY",
  "SSL_CERT_FILE", "SSL_CERT_DIR", "CURL_CA_BUNDLE", "REQUESTS_CA_BUNDLE", "NODE_EXTRA_CA_CERTS",
  // Runtimes and libraries. Never NODE_ENV: "production" is the mode of our server, and in a person's program it
  // makes npm and bun leave out development packages without a word. A helper that needs it is given it.
  "LD_LIBRARY_PATH", "LOCPATH", "LOCALE_ARCHIVE", "PYTHONUNBUFFERED", "ELECTRON_OZONE_PLATFORM_HINT",
  "CONTAINER_HOST", "CONTAINERS_CONF", "CONTAINERS_STORAGE_CONF", "CONTAINERS_REGISTRIES_CONF", "INCUS_CONF", "INCUS_DIR", "INCUS_SOCKET", "FLATPAK_USER_DIR", "FLATPAK_SYSTEM_DIR",
]);

// Ours: where things are and how this computer is set up. Our helpers get them; a person's shell doesn't.
const OURS = new Set([
  "APPMAGE_RUNTIME_DIR", "APPMAGE_USER_STORE", "APPMAGE_STATE_DIR", "APPMAGE_HOME_DATA", "APPMAGE_HOME_DATA_WARNING", "APPMAGE_HOME_TARGET_VAR",
  "APPMAGE_PORTAL_URL", "APPMAGE_GATEWAY_HOST", "APPMAGE_GATEWAY_PORT", "APPMAGE_OS_CORE_PORT",
  "APPMAGE_SESSION_ROOT", "APPMAGE_SESSION_SOCKET", "APPMAGE_TRANSPORT_SOCKET", "APPMAGE_SESSION_AGENT_SOCKET",
  "APPMAGE_AGENT_CONTRACTS_ROOT", "APPMAGE_AGENT_DOCS_ROOT", "APPMAGE_APP_REGISTRY", "APPMAGE_CORE_ASSETS", "APPMAGE_WEB_APPS_ROOT",
  "APPMAGE_BUN_BIN", "APPMAGE_DESKTOP_USER", "APPMAGE_LOG_LEVEL", "APPMAGE_THEME", "APPMAGE_UID", "OS_CFG_RPC_BLOCKLIST",
  "APPMAGE_SHELL_MOCK", "APPMAGE_NETWORK",
]);

// Families whose every member describes the desktop, its devices or its drivers.
const FAMILIES = [
  "LC_", "XDG_", "WAYLAND_", "WAYFIRE_", "WLR_", "GTK_", "GDK_", "GSK_", "GST_", "GIO_", "GI_", "GSETTINGS_", "QT_", "QML_", "SDL_", "MOZ_", "XCURSOR_",
  "PULSE_", "PIPEWIRE_", "ALSA_", "SPEECHD_", "ORCA_", "CUPS_", "SANE_", "WEBKIT_", "MESA_", "LIBGL_", "LIBVA_", "VDPAU_", "EGL_", "__EGL_", "__GLX_", "VK_", "FONTCONFIG_", "FREETYPE_",
];
const OUR_FAMILIES = ["APPMAGE_BROWSER_", "APPMAGE_SHELL_", "APPMAGE_WA_", "APPMAGE_WAKEWORD_", "APPMAGE_TEST"];

/** Whether a person's own shell gets the server's value of NAME. */
export function reachesPerson(name) {
  return !isSecretName(name) && (NAMES.has(name) || FAMILIES.some((family) => name.startsWith(family)));
}

/** Whether a started program gets the server's own value of NAME. */
export function reachesPrograms(name) {
  return reachesPerson(name) || (!isSecretName(name) && (OURS.has(name) || OUR_FAMILIES.some((family) => name.startsWith(family))));
}

/**
 * The environment for a program: the listed part of the server's own, then EXTRA, which the caller names
 * itself (undefined or null removes a variable). A secret reaches a program only through EXTRA.
 */
export function childEnvironment(extra = {}, source = process.env) {
  return build(reachesPrograms, extra, source);
}

/**
 * The environment for a shell a person types in (a Terminal tab, the Assistant's shell): as childEnvironment, without
 * the values that are only about our own server. What a tab must know of us, its caller names in EXTRA.
 */
export function personEnvironment(extra = {}, source = process.env) {
  return build(reachesPerson, extra, source);
}

function build(passes, extra, source) {
  const env = {};
  for (const [name, value] of Object.entries(source)) if (value !== undefined && passes(name)) env[name] = value;
  for (const [name, value] of Object.entries(extra)) {
    if (value === undefined || value === null) delete env[name];
    else env[name] = String(value);
  }
  return env;
}
