// The session holds an installed app's image mount while it has a window (AppRootLeases): the
// gateway serves the app's window files from it (helper E's blank-window blocker, 2026-12-06).
import test from "node:test";
import assert from "node:assert/strict";
import { AppRootLeases } from "../src/server/creations/AppRootLeases.js";

function fixture({ version = 1 } = {}) {
  const users = new Map(); // "<id>@<version>" -> mount users (as AppImageMounts counts them)
  const state = { version, disabled: false, now: 0 };
  const key = (id, v) => `${id}@${v}`;
  const leases = new AppRootLeases({
    graceMs: 30_000,
    clock: () => state.now,
    locate: async (id) => {
      if (state.disabled) throw Object.assign(new Error("turned off"), { code: "APP_DISABLED" });
      users.set(key(id, state.version), (users.get(key(id, state.version)) || 0) + 1);
      return { id, root: `/run/appmage/apps/1000/${key(id, state.version)}`, version: state.version, image: true };
    },
    release: ({ id, version: v }) => users.set(key(id, v), users.get(key(id, v)) - 1),
  });
  return { leases, users, state };
}

test("one mount user per open app, however often the gateway asks", async () => {
  const { leases, users } = fixture();
  const first = await leases.acquire("local.me.Water");
  const again = await Promise.all([leases.acquire("local.me.Water"), leases.acquire("local.me.Water")]);
  assert.equal(first.root, "/run/appmage/apps/1000/local.me.Water@1");
  assert.deepEqual(again.map((r) => r.root), [first.root, first.root]);
  assert.equal(users.get("local.me.Water@1"), 1);
});

test("released once the app's windows are gone (after the grace), kept while one is open", async () => {
  const { leases, users, state } = fixture();
  await leases.acquire("local.me.Water");
  state.now = 10_000;
  assert.deepEqual(leases.reconcile([]), [], "within the grace: the window may not be listed yet");
  state.now = 60_000;
  assert.deepEqual(leases.reconcile([{ appId: "local.me.Water" }]), []);
  assert.equal(users.get("local.me.Water@1"), 1);
  assert.deepEqual(leases.reconcile([{ appId: "org.appmage.Files" }]), ["local.me.Water"]);
  assert.equal(users.get("local.me.Water@1"), 0);
  assert.deepEqual(leases.held(), []);
});

test("an update or rollback holds the new version and lets the old one go", async () => {
  const { leases, users, state } = fixture();
  await leases.acquire("local.me.Water");
  state.version = 2;
  const next = await leases.acquire("local.me.Water");
  assert.equal(next.root, "/run/appmage/apps/1000/local.me.Water@2");
  assert.deepEqual([users.get("local.me.Water@1"), users.get("local.me.Water@2")], [0, 1]);
});

test("an app turned off is refused, even with a lease held", async () => {
  const { leases, state } = fixture();
  await leases.acquire("local.me.Water");
  state.disabled = true;
  await assert.rejects(leases.acquire("local.me.Water"), { code: "APP_DISABLED" });
});
