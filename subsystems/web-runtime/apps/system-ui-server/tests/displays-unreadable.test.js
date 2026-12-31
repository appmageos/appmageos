// The screens that can't be read are an error for whoever asked (Settings > Display, the Assistant), not "no screens":
// Settings could save the empty list over the person's arrangement.
import { expect, test } from "bun:test";
import OSConfigurationService from "../src/server/services/OSConfigurationService.js";
import OSConfigurationRpc from "../src/server/rpc/OSConfigurationRpc.js";

test("OSConfigurationRpc.getDisplays fails when the compositor doesn't answer", async () => {
  const service = Object.create(OSConfigurationService.prototype);
  // Without a wlr-randr on the path, as without a compositor, the command fails.
  Object.defineProperties(service, { identity: { value: { requireCurrentUser: () => ({ uid: 4242, username: "nobody-here", home: "/nonexistent" }) } }, log: { value: { error() {}, warn() {}, info() {}, debug() {} } } });
  const rpc = Object.create(OSConfigurationRpc.prototype);
  Object.defineProperty(rpc, "appServer", { value: { getService: async () => service } });
  await expect(rpc.getDisplays({}, {})).rejects.toMatchObject({ code: "DISPLAYS_UNREADABLE" });
  expect(await service.getDisplays()).toEqual([]);
});
