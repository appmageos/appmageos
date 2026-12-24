import { readFile } from "node:fs/promises";
import { AppRegistry } from "./AppRegistry.js";
import { CapabilityVerifier } from "./CapabilityVerifier.js";
import { GatewayServer } from "./GatewayServer.js";
import { SessionRouter } from "./SessionRouter.js";
import { APPLICATION_PACKAGES } from "../../../system-ui-server/src/client/core/application-packages.generated.js";

export { AppRegistry } from "./AppRegistry.js";
export { AssetServer } from "./AssetServer.js";
export { CapabilityVerifier } from "./CapabilityVerifier.js";
export { GatewayServer } from "./GatewayServer.js";
export { SessionRouter } from "./SessionRouter.js";

export async function startGateway({ authenticate } = {}) {
  const registry = process.env.APPMAGE_APP_REGISTRY
    ? await AppRegistry.fromFile(process.env.APPMAGE_APP_REGISTRY)
    : new AppRegistry();
  let verifier = null;
  if (!authenticate && process.env.APPMAGE_SESSION_KEY) { // env-ok: the path of the key file
    verifier = new CapabilityVerifier(await readFile(process.env.APPMAGE_SESSION_KEY)); // env-ok: the path of the key file
  }
  const sessions = new SessionRouter({
    authenticate: authenticate || (token => verifier?.verify(token)),
    socketRoot: process.env.APPMAGE_SESSION_ROOT || "/run/appmage/sessions",
  });
  sessions.verifier = verifier;
  const gateway = new GatewayServer({
    coreAssets: process.env.APPMAGE_CORE_ASSETS || "/usr/share/appmage/web-runtime/apps/system-ui-server/src/client",
    registry,
    sessions,
    applicationPackages: APPLICATION_PACKAGES,
  });
  return gateway.listen({
    hostname: process.env.APPMAGE_GATEWAY_HOST || "127.0.0.1",
    port: Number(process.env.APPMAGE_GATEWAY_PORT || 7070),
  });
}
