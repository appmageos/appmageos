// Which addresses the desktop opens for a person or an app (DesktopAppRegistryService.openUrl).
const GATEWAY_PORT = "7070";
const INLINE_SCHEMES = new Set(["javascript:", "vbscript:", "data:", "blob:", "filesystem:", "view-source:"]);

/** `address` is a parsed URL: false for the system's own pages and for script or inline documents. */
export function opensOutsideTheSystem(address) {
  if (INLINE_SCHEMES.has(address.protocol)) return false;
  if (!["http:", "https:", "ws:", "wss:"].includes(address.protocol) || address.port !== GATEWAY_PORT) return true;
  const host = address.hostname.replace(/\.$/u, "");
  const here = /^(?:.+\.)?localhost$/u.test(host) || /^127\./u.test(host) || host === "0.0.0.0" || host === "[::1]" || host === "[::]" || /^\[::(?:ffff:)?7f[0-9a-f]{2}:/u.test(host);
  return !here;
}
