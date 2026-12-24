// A secret handed to a started program travels in the environment, never on a command line or in the log.
import assert from "node:assert/strict";
import test from "node:test";
import OSProcessService from "../src/server/services/OSProcessService.js";

test("a started program's secret is named on the command line, its value is not", () => {
  const service = Object.create(OSProcessService.prototype);
  service.buildUserEnvironment = () => ({ HOME: "/home/x" });
  const { env, args } = service.buildUserCommand(["/usr/bin/true"], { transientUnit: true, secretEnv: { APPMAGE_ELEVATION_TOKEN: "canary-value" }, user: { username: "x", uid: 1000 } });
  assert.ok(args.includes("--setenv=APPMAGE_ELEVATION_TOKEN"));
  assert.doesNotMatch(args.join(" "), /canary-value/u);
  assert.equal(env.APPMAGE_ELEVATION_TOKEN, "canary-value");
});
