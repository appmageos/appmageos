// Two lines on a telephone exchange of our own, whose network has no way out, for the requests to the Assistant.
import { LiveApp } from "./live-app.mjs";
import { NUMBERS, startSipServer } from "./sip-server.mjs";
import { hold } from "./stand-in.mjs";

const app = new LiveApp({ uid: process.argv[2], appId: "org.appmage.Phone", name: "Phone" });
const names = ["anna", "bert"].map((name) => `${name}${Date.now().toString(36).slice(-6)}`);
const voip = (method, params = {}) => app.rpc(`VoipRpc.${method}`, params);
const live = async () => (await voip("listCalls")).filter((call) => !["ENDED", "FAILED"].includes(call.state));
let one, server;
const quiet = async () => { for (const call of await live()) await voip("hangup", { callId: call.callId }).catch(() => {}); await app.until(async () => !(await live()).length, "A call is still open"); };
const call = async () => { const { callId } = await voip("dial", { target: NUMBERS.answers, accountId: one }); await app.until(async () => (await voip("getCall", { callId })).state === "ESTABLISHED", "The call is not up"); return callId; };
const ring = async (digits) => { await server.ring(names[0], digits); await app.until(async () => (await live()).some((item) => item.state === "INCOMING"), "Nobody rings"); };
try {
  if ((await voip("listAccounts")).length || (await live()).length) throw new Error("There is a phone account or a call on this machine");
  const before = new Set((await voip("getHistory", { limit: 500 })).calls.map((item) => item.callId));
  app.cleanup(async () => { for (const item of (await voip("getHistory", { limit: 500 })).calls) if (!before.has(item.callId)) await voip("deleteCall", { callId: item.callId }); });
  app.cleanup(() => server?.close());
  server = await startSipServer({ names });
  for (const name of names) {
    const { id } = await app.rpc("AccountRpc.addAccount", server.accounts[name]);
    app.cleanup(() => app.rpc("AccountRpc.removeAccount", { accountId: id }));
    await app.until(async () => (await voip("listAccounts")).find((item) => item.accountId === id)?.state === "REGISTERED", `${name} is not signed in at the exchange`);
    one ||= id;
  }
  app.cleanup(quiet);
  app.cleanup(() => app.rpc("AccountRpc.clearDefault", { service: "voip" }));
  await hold({
    quiet,
    call: async () => { await quiet(); await call(); },
    held: async () => { await quiet(); await voip("hold", { callId: await call() }); },
    ring: async () => { await quiet(); await ring("0111"); },
    waiting: async () => { await quiet(); await call(); await ring("0112"); },
    past: async () => { await quiet(); await call(); await quiet(); },
  });
} finally { await app.finish(); }
