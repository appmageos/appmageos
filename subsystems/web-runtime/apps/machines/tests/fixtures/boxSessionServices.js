import path from "node:path";
import MachinesService from "../../src/server/services/MachinesService.js";
import KeyringService from "../../../system-ui-server/src/server/services/KeyringService.js";

// Exercise the actual per-Box keyring and deletion path without opening a
// desktop wallet. Keep the test registry under the fixture's own lifetime.
export function testKeyring(baseDir) {
  return Object.assign(Object.create(KeyringService.prototype), {
    keyringDir: path.join(baseDir, "host-wallet"), boxKeyrings: new Map()
  });
}

export function testMachines(server, config) {
  const keyring = testKeyring(config.baseDir);
  return new MachinesService({
    ...server,
    getService: name => name === "KeyringService" ? keyring : server.getService(name)
  }, config);
}
