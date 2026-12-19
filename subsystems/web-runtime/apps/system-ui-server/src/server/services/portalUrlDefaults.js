import { existsSync } from 'fs';

// Single source for the "no override configured yet" default, shared by
// OSSupernet (canonical resolver), AppCenterService (catalogs), and
// SubsystemService (subsystem downloads) so they can never drift apart.
export const IS_DEV = process.env.NODE_ENV !== 'production' || existsSync('/usr/lib/appmage/development-mode');

export function resolveBuildDefaultPortalUrl() {
  return process.env.APPMAGE_PORTAL_URL
    || process.env.OSPORTAL_URL
    || (IS_DEV ? 'http://10.0.2.2:4035' : 'https://os.appmage.online');
}

// A dev portal hands out its own services as localhost (or the server's address). The machine reaches
// them where it reached the portal: 10.0.2.2 inside a QEMU VM, the LAN address on real hardware.
const LOOPBACK_HOSTS = /(localhost|127\.0\.0\.1|68\.233\.117\.5)/g;
export function reachableFromHere(url, portalBase) {
  if (!IS_DEV || !url) return url;
  let host = '10.0.2.2';
  try {
    const portalHost = new URL(String(portalBase)).hostname;
    if (portalHost && !/^(localhost|127\.0\.0\.1)$/.test(portalHost)) host = portalHost;
  } catch { /* not a URL: the VM default */ }
  return String(url).replace(LOOPBACK_HOSTS, host);
}
