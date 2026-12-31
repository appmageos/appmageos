import assert from "node:assert/strict";
import test from "node:test";
import { LockSignal } from "../src/server/desktop/LockSignal.js";

const SESSION = "org.freedesktop.login1.Session";
const v = (value) => ({ value });
const session = (uid, Class, Type) => ({ User: v([uid, "/user"]), Class: v(Class), Type: v(Type) });
const settle = () => new Promise((resolve) => setTimeout(resolve, 10));

async function watching(sessions, lock) {
  const rules = [], errors = [], listeners = [];
  let locks = 0;
  const bus = { on: (event, listener) => { if (event === "message") listeners.push(listener); }, call: async (message) => { rules.push(message.body[0]); } };
  const signal = new LockSignal({
    uid: 1000, log: { error: (text) => errors.push(text) }, lock: lock || (async () => { locks++; return { accepted: true }; }),
    hold: (_open, setup) => ({ ready: setup(bus).then(() => true), close() {} }),
    open: async (_service, path) => ({ GetAll: async () => { if (!sessions[path]) throw new Error("no such session"); return sessions[path]; } }),
  });
  await signal.start();
  const send = async (member, path, iface = SESSION) => { for (const listener of listeners) listener({ interface: iface, member, path }); await settle(); };
  return { rules, errors, send, locks: () => locks };
}

test("logind's Lock for the person's desktop locks the screen", async () => {
  const { rules, send, locks } = await watching({ "/s/2": session(1000, "user", "wayland") });
  assert.deepEqual(rules, [`type='signal',sender='org.freedesktop.login1',interface='${SESSION}',member='Lock'`], "only from logind, and never its Unlock");
  await send("Lock", "/s/2");
  assert.equal(locks(), 1);
});

test("Unlock does nothing: only the password opens the screen", async () => {
  const { send, locks, errors } = await watching({ "/s/2": session(1000, "user", "wayland") });
  await send("Unlock", "/s/2");
  await send("Lock", "/s/2", "org.example.Other");
  assert.deepEqual([locks(), errors], [0, []]);
});

test("a remote shell, another account and the login screen are not this desktop", async () => {
  const { send, locks, errors } = await watching({
    "/s/3": session(1000, "user", "tty"), "/s/4": session(1001, "user", "wayland"), "/s/5": session(1000, "greeter", "wayland"), "/s/6": session(1000, "manager", "unspecified"),
  });
  for (const path of ["/s/3", "/s/4", "/s/5", "/s/6"]) await send("Lock", path);
  assert.deepEqual([locks(), errors], [0, []]);
});

test("a lock that fails is said in the log, and the next request is still heard", async () => {
  const answers = [{ accepted: false, reason: "no" }, { accepted: true }];
  const { send, errors } = await watching({ "/s/2": session(1000, "user", "wayland") }, async () => answers.shift());
  await send("Lock", "/s/2");
  await send("Lock", "/s/gone");
  assert.equal(errors.length, 2);
  await send("Lock", "/s/2");
  assert.deepEqual([errors.length, answers.length], [2, 0]);
});
