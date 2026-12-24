import assert from "node:assert/strict";
import test from "node:test";
import { ServiceRegistry } from "../../user-session-server/src/session/ServiceRegistry.js";
import { registerAllServices } from "../../user-session-server/src/session/services.js";

const requiredServices = [
  "PlatformCapabilityService",
  "FirewallService",
  "RootInteractionService",
  "RootJobService",
  "SecurityService",
  "StorageAccountService",
  "UserAccountService",
  "WhatsAppBridgeManager",
  "UnifiedMailService",
  "UnifiedCalendarService",
  "UnifiedContactsService",
  "UnifiedChatService"
];

const requiredRpcs = [
  "FirewallRpc",
  "PlatformRpc",
  "MachinePolicyRpc",
  "RemoteSignRpc",
  "SecurityRpc",
  "StorageRpc",
  "TaskRunnerRpc",
  "AccountRpc",
  "MailRpc",
  "CalendarRpc",
  "ContactsRpc",
  "ChatRpc",
  "MachinesResourceRpc"
];

// Services are auto-discovered from services/*.js (see services.js and
// project/docs/architecture/specs/lazy-service-loader-and-sub-second-desktop-boot.md)
// rather than explicitly imported/registerService()'d one at a time, so
// "explicitly registered" is no longer a source-text property to grep for.
// The equivalent guarantee under the new architecture: registerAllServices()
// actually ends up with each of these names registered (hasService() is a
// cheap sync existence check -- it does not trigger a load/initialize()).
test("backend services are registered in the production session runtime (auto-discovered)", async () => {
  const registry = new ServiceRegistry();
  await registerAllServices(registry);
  for (const name of requiredServices) {
    assert.ok(registry.hasService(name), `missing ${name} registration`);
  }
});

test("backend RPCs are registered through shared or package-owned production paths", async () => {
  const registry = new ServiceRegistry();
  await registerAllServices(registry);
  const methods = registry.listRpcMethods();
  const privateOwners = {
    CalendarRpc: "org.appmage.Calendar",
    MachinesResourceRpc: "org.appmage.Machines",
  };
  for (const name of requiredRpcs) {
    const matching = methods.filter(method => method.startsWith(`${name}.`));
    assert.ok(matching.length > 0, `missing ${name} registration`);
    for (const method of matching) {
      const descriptor = registry.getRpcMethod(method);
      assert.equal(descriptor.name, method.slice(name.length + 1));
      if (privateOwners[name]) {
        assert.equal(descriptor.ownerAppId, privateOwners[name], `${method} package ownership`);
        assert.equal(descriptor.RpcClass, undefined, `${method} must remain lazily loaded`);
      } else {
        assert.equal(descriptor.RpcClass.name, name, `${method} shared implementation`);
      }
    }
  }
});

test("every shared RPC class in system-ui-server/src/server/rpc is registered in the session runtime", async () => {
  const { readdir, readFile } = await import("node:fs/promises");
  const dir = new URL("../src/server/rpc/", import.meta.url);
  const classes = [];
  for (const f of (await readdir(dir)).filter((f) => /^[A-Z]\w*Rpc\.js$/.test(f))) {
    // Only classes that expose methods (an @rpcMethod) can be called at all.
    if ((await readFile(new URL(f, dir), "utf8")).includes("@rpcMethod(")) classes.push(f.slice(0, -3));
  }
  const registry = new ServiceRegistry();
  await registerAllServices(registry);
  const owners = new Set(registry.listRpcMethods().map((m) => m.split(".")[0]));
  const missing = classes.filter((name) => !owners.has(name));
  assert.deepEqual(missing, [], `RPC classes with no registration (unreachable from os-cfg, the Assistant and apps): ${missing.join(", ")}`);
});
