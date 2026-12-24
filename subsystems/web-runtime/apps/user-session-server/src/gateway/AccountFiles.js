// The gateway's side of an account's own files. It has no right to open them and never learns where they
// are: it asks the account's session (session/OwnFiles.js) for one file of one area and passes the answer on.
import { runtimeUnavailable } from "./GatewayErrors.js";
import { EXTERNAL_TRUST, InstalledApps, appHostLabel, isReservedAppId } from "./AppOrigins.js";
import { OWN_FILES, OWN_FILES_PATH } from "../shared/own-files.js";

const strings = (value) => (Array.isArray(value) ? value.map(String) : []);

export class AccountFiles {
  constructor({ proxy, socketRoot = "/run/appmage/sessions" }) {
    this.proxy = proxy;
    this.socketRoot = socketRoot;
  }

  /** The file as a Response, or null when there is none. `pathname` starts with "/" and is still encoded. */
  async serve(uid, area, pathname, request) {
    const account = Number(uid);
    if (!Number.isSafeInteger(account) || account <= 0) return null;
    // Only what a file answer depends on goes along: no cookie, token or page address.
    const headers = new Headers();
    for (const name of ["range", "if-none-match"]) if (request.headers.has(name)) headers.set(name, request.headers.get(name));
    const call = new Request(`http://appmage.local${OWN_FILES_PATH}/${area}${pathname}`, { method: request.method === "HEAD" ? "HEAD" : "GET", headers });
    // A path that climbed out of its area while the address was read is no file.
    if (!new URL(call.url).pathname.startsWith(`${OWN_FILES_PATH}/${area}`)) return null;
    let response;
    try {
      response = await this.proxy(call, `${this.socketRoot}/${account}/runtime.sock`, { uid: String(account), appId: "user-session-server", [OWN_FILES]: true });
    } catch {
      throw runtimeUnavailable();
    }
    return response.ok || response.status === 304 ? response : null;
  }

  /** The account's installed apps, as its session reads them; what decides a right is checked again here. */
  async apps(uid) {
    const response = await this.serve(uid, "apps", "", new Request("http://appmage.local/")).catch(() => null);
    const { apps } = (await response?.json().catch(() => null)) || {};
    return (Array.isArray(apps) ? apps : [])
      .filter((app) => typeof app?.id === "string" && !isReservedAppId(app.id) && EXTERNAL_TRUST.includes(app.trust))
      .map((app) => ({ id: app.id, name: String(app.name || app.id), kind: String(app.kind || "app"), trust: app.trust, grants: strings(app.grants),
        launch: app.launch || null, version: Number(app.version), label: appHostLabel(app.id) }));
  }
}

/** InstalledApps for the gateway: the same lookups and short cache, the list from the account's session. */
export class SessionInstalledApps extends InstalledApps {
  constructor(files, options = {}) {
    super(options);
    this.files = files;
  }

  async read(uid) { return this.files.apps(uid); }
}
