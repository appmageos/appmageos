// Podman's libpod routes read `timeout`; `t` belongs to its Docker routes and is ignored here. With `t=1` a forced stop
// waited the usual ten seconds, as long as an ordinary one.
import test from "node:test";
import assert from "node:assert/strict";
import { PodmanProvider } from "../src/server/services/machines/providers/PodmanProvider.js";

const asked = async (force) => {
  const calls = [];
  const provider = Object.create(PodmanProvider.prototype);
  Object.defineProperty(provider, "log", { value: { info() {}, debug() {} } });
  provider._request = async (method, path) => { calls.push([method, new URL(path, "http://podman")]); return true; };
  await provider.stopInstance("one", force);
  assert.equal(calls.length, 1);
  assert.match(calls[0][1].pathname, /\/libpod\/containers\/one\/stop$/);
  return calls[0][1].searchParams;
};

test("a forced stop gives the program one second, an ordinary one ten, in the name Podman reads", async () => {
  assert.equal((await asked(true)).get("timeout"), "1");
  assert.equal((await asked(false)).get("timeout"), "10");
});
