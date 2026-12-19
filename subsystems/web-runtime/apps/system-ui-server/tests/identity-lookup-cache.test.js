import { test, expect, afterAll } from "bun:test";
import OSIdentityService from "../src/server/services/OSIdentityService.js";

// GetCurrentUser() runs on nearly every RPC. It must not spawn a process each
// time: a sync spawn parks the session server's event loop until the child exits.
const calls = { sync: 0, async: 0 };
const PASSWD = "root:x:0:0::/root:/bin/sh\nalex:x:1000:1000:K:/home/alex:/bin/bash\n";
const real = { ...OSIdentityService.lookupRunner };
OSIdentityService.lookupRunner.sync = (command) => { calls.sync += 1; return command === "id" ? "alex wheel\n" : PASSWD; };
OSIdentityService.lookupRunner.async = async (command) => { calls.async += 1; return command === "id" ? "alex\n" : PASSWD; };
afterAll(() => { Object.assign(OSIdentityService.lookupRunner, real); OSIdentityService.forgetLookups(); });

function service() {
  const s = Object.create(OSIdentityService.prototype);
  s.contextManager = { get: (key) => (key === "user" ? { username: "alex", uid: 1000, gid: 1000, home: "/home/alex" } : null) };
  return s;
}

test("repeated user lookups spawn once, not per call", () => {
  OSIdentityService.forgetLookups();
  calls.sync = 0;
  const s = service();
  for (let i = 0; i < 200; i += 1) {
    expect(s.getCurrentUser().roles).toContain("os:admin");
    expect(s.resolveUserByUid(1000).username).toBe("alex");
  }
  expect(calls.sync).toBeLessThanOrEqual(2); // one `id -nG`, one `getent passwd`
});

test("a stale entry refreshes in the background and the cache can be dropped", async () => {
  OSIdentityService.forgetLookups();
  calls.sync = 0; calls.async = 0;
  const s = service();
  const realNow = Date.now;
  expect(s.isUserInAdminGroup("alex")).toBe(true);
  try {
    Date.now = () => realNow() + 60_000;
    expect(s.isUserInAdminGroup("alex")).toBe(true); // stale: answered from memory
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(calls.async).toBe(1);
    expect(s.isUserInAdminGroup("alex")).toBe(false); // the refresh's answer
  } finally {
    Date.now = realNow;
  }
  expect(calls.sync).toBe(1);
  OSIdentityService.forgetLookups();
  s.isUserInAdminGroup("alex");
  expect(calls.sync).toBe(2);
});
