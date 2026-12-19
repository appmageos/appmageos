// A job that outlives this process (a workflow run resumed after a restart) keeps
// exactly its requester's rights: the stored scope narrows the grant, never widens it.
import { describe, expect, test } from "bun:test";
import { AsyncLocalStorage } from "node:async_hooks";
import { JobGrants } from "../../src/session/JobGrants.js";

const owner = { userId: "u1", appId: "org.appmage.Desktop", permissions: ["*"], osUser: { roles: [] } };
const narrowApp = { userId: "u1", appId: "org.example.Notes", permissions: ["files:read"], osUser: { roles: [] } };

function grants() {
  const als = new AsyncLocalStorage();
  const context = { get: (key) => als.getStore()?.[key], getStore: () => als.getStore(), run: (store, fn) => als.run(store, fn) };
  return { als, jobGrants: new JobGrants({ context, ownerIdentity: () => owner }) };
}

describe("job grant scope", () => {
  test("scope() records the requester's app and permissions", () => {
    const { als, jobGrants } = grants();
    const scope = als.run({ rpcState: { identity: narrowApp } }, () => jobGrants.scope());
    expect(scope).toEqual({ appId: "org.example.Notes", permissions: ["files:read"] });
  });

  test("a resumed job with no caller (owner fallback) is narrowed to the stored scope", () => {
    const { jobGrants } = grants();
    const grant = jobGrants.open("workflow:r1", { scope: { appId: "org.example.Notes", permissions: ["files:read"] } });
    expect(grant.identity.appId).toBe("org.example.Notes");
    expect(grant.identity.permissions).toEqual(["files:read"]);
    expect(grant.state.identity.permissions).toEqual(["files:read"]);
  });

  test("a stored scope never widens a narrow requester", () => {
    const { als, jobGrants } = grants();
    const grant = als.run({ rpcState: { identity: narrowApp } }, () => jobGrants.open("workflow:r2", { scope: { appId: "org.appmage.Desktop", permissions: ["*", "system:power"] } }));
    expect(grant.identity.permissions).toEqual(["files:read"]);
  });

  test("permissions are the intersection", () => {
    expect(JobGrants.narrow({ appId: "user-session-server", permissions: ["x", "y"] }, { appId: "user-session-server", permissions: ["y", "z"] }).permissions).toEqual(["y"]);
    expect(JobGrants.narrow(owner, null)).toBe(owner);
  });
});
