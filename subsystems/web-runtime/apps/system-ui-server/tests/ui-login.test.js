import test from "node:test";
import assert from "node:assert/strict";
import { uiLogin, parseShowSession, desktopSessions, loginSteps, selectUserCode } from "../src/bin/ui-login.js";

const SECRET = "s3cr3t pass";
const desk = name => ({ id: String(Math.random()), name, cls: "user", type: "wayland", state: "active", seat: "seat0" });
const uids = { greeter: 961, alex: 1000, guest: 1001 };

// A fake machine: sessions change over (fake) time, the greeter answers batches.
function machine({ open = [], loginAt = null, user = "alex", errorAt = null, batchOk = true, logoutWorks = true } = {}) {
  let t = 0;
  const calls = [];
  let sessions = [...open];
  let submittedAt = null;
  return {
    calls,
    deps: {
      now: () => t,
      sleep: async ms => { t += ms; },
      uidOf: name => uids[name],
      sessions: async () => {
        if (submittedAt !== null && loginAt !== null && t - submittedAt >= loginAt && !sessions.some(s => s.name === user)) sessions.push(desk(user));
        return sessions;
      },
      waitReady: async (uid, surface) => { calls.push(["ready", uid, surface]); return { controllerInstanceId: `${surface}-1` }; },
      rpc: async (uid, method, params) => {
        calls.push([method, uid, params]);
        if (method === "DesktopSessionRpc.requestAction") { if (logoutWorks) sessions = sessions.filter(s => s.name === user); return { accepted: true }; }
        if (params.steps.length > 1) {
          submittedAt = t;
          return batchOk ? { ok: true, results: params.steps.map(() => ({ ok: true })) }
            : { ok: false, results: [{ ok: true }, { ok: false, error: `could not type ${SECRET}` }] };
        }
        const error = errorAt !== null && submittedAt !== null && t - submittedAt >= errorAt;
        return { ok: true, results: [{ ok: true, value: { error, text: error ? "Incorrect password. Please try again." : "" } }] };
      },
    },
  };
}

test("parses loginctl show-session blocks and keeps only seat0 wayland user sessions", () => {
  const text = "Id=640\nName=alex\nSeat=\nType=unspecified\nClass=manager\nState=active\n\nId=643\nName=alex\nSeat=seat0\nType=wayland\nClass=user\nState=active\n\nId=7\nName=greeter\nSeat=seat0\nType=wayland\nClass=greeter\nState=active";
  const all = parseShowSession(text);
  assert.equal(all.length, 3);
  assert.deepEqual(desktopSessions(all).map(s => s.id), ["643"]);
});

test("logs in through the greeter: picks the user, types, submits, waits for the desktop", async () => {
  const m = machine({ loginAt: 4000 });
  const result = await uiLogin({ user: "alex", password: SECRET }, m.deps);
  assert.deepEqual(result, { ok: true, user: "alex", alreadyLoggedIn: false, uid: 1000, desktop: "desktop-1" });
  const batch = m.calls.find(c => c[0] === "UiControllerRpc.runBatch");
  assert.equal(batch[1], 961, "runs against the greeter's session");
  assert.deepEqual(batch[2].steps.map(s => s.action), ["wait", "eval", "type", "click"]);
  assert.ok(m.calls.some(c => c[0] === "ready" && c[1] === 1000 && c[2] === "desktop"));
});

test("the password appears only in the type step, after the user is verified", () => {
  const steps = loginSteps("alex", SECRET);
  const carrying = steps.filter(step => JSON.stringify(step).includes(SECRET));
  assert.deepEqual(carrying.map(s => s.action), ["type"]);
  assert.ok(steps.findIndex(s => s.action === "eval") < steps.findIndex(s => s.action === "type"));
  const code = selectUserCode("alex");
  assert.match(code, /NO_GREETER_BRIDGE/u, "refuses a page without the native greeter bridge (mock login)");
  assert.match(code, /USER_NOT_SELECTED/u);
});

test("already logged in: nothing is typed", async () => {
  const m = machine({ open: [desk("alex")] });
  const result = await uiLogin({ user: "alex", password: SECRET }, m.deps);
  assert.equal(result.alreadyLoggedIn, true);
  assert.ok(!m.calls.some(c => c[0] === "UiControllerRpc.runBatch"));
});

test("another user logged in: refuses without --switch, logs them out with it", async () => {
  await assert.rejects(uiLogin({ user: "alex", password: SECRET }, machine({ open: [desk("guest")] }).deps), { code: "OTHER_USER_LOGGED_IN" });
  const m = machine({ open: [desk("guest")], loginAt: 2000 });
  const result = await uiLogin({ user: "alex", password: SECRET, switchUser: true }, m.deps);
  assert.equal(result.ok, true);
  const logout = m.calls.find(c => c[0] === "DesktopSessionRpc.requestAction");
  assert.deepEqual([logout[1], logout[2]], [1001, { action: "logout" }]);
});

test("a wrong password fails once the error has stood for the grace period", async () => {
  const m = machine({ loginAt: null, errorAt: 3000 });
  await assert.rejects(uiLogin({ user: "alex", password: SECRET }, m.deps), { code: "LOGIN_REJECTED" });
});

test("a slow unlock that shows the 3 s error but then starts the session succeeds", async () => {
  const m = machine({ loginAt: 9000, errorAt: 3000 });
  const result = await uiLogin({ user: "alex", password: SECRET }, m.deps);
  assert.equal(result.ok, true);
});

test("a failing form step is reported without the password", async () => {
  const m = machine({ batchOk: false });
  await assert.rejects(uiLogin({ user: "alex", password: SECRET }, m.deps), error => {
    assert.equal(error.code, "LOGIN_FORM_FAILED");
    assert.ok(!error.message.includes(SECRET));
    return true;
  });
});

test("rejects bad input before touching the machine", async () => {
  const m = machine();
  await assert.rejects(uiLogin({ user: "Alex; rm", password: SECRET }, m.deps), { code: "INVALID_USER" });
  await assert.rejects(uiLogin({ user: "alex", password: "" }, m.deps), { code: "NO_PASSWORD" });
  assert.equal(m.calls.length, 0);
});
