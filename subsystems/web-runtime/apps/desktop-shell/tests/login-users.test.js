import test from "node:test";
import assert from "node:assert/strict";
import { loadLoginUsers } from "../src/client/components/login/login-users.js";

const starting = () => Object.assign(new Error("still starting"), { code: "SERVICE_STARTING" });

test("the sign-in screen waits for services that are still starting and offers the real account", async () => {
  let asked = 0;
  const users = await loadLoginUsers(async () => { if (++asked < 4) throw starting(); return [{ username: "asha" }]; }, { waitMs: 500, everyMs: 5 });
  assert.deepEqual(users, [{ username: "asha" }]);
});

test("a source that fails or is empty gives way to the next, and the wait has an end", async () => {
  const asked = [];
  assert.deepEqual(await loadLoginUsers(async (method) => { asked.push(method); if (asked.length === 1) throw new Error("no"); return asked.length === 2 ? [] : ["asha"]; }), ["asha"]);
  assert.equal(asked.length, 3);
  assert.deepEqual(await loadLoginUsers(async () => { throw starting(); }, { waitMs: 30, everyMs: 10 }), []);
});
