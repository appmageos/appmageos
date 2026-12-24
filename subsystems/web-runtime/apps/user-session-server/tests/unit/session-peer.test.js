// Who opened a connection on the session's socket is the kernel's answer, not the caller's.
import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import { join } from "node:path";
import { actorOfProgram, callerFacts, peerOf } from "../../src/session/peer.js";

test("the kernel names the program at the other end of a unix socket", async () => {
  const dir = await mkdtemp(join(os.tmpdir(), "session-peer-"));
  const seen = Promise.withResolvers();
  const server = Bun.listen({ unix: join(dir, "s"), socket: { open(socket) { peerOf(socket.fd).then(seen.resolve); }, data() {} } });
  const client = await Bun.connect({ unix: join(dir, "s"), socket: { data() {} } });
  expect(await seen.promise).toEqual({ pid: process.pid, uid: process.getuid() });
  client.end(); server.stop(true);
  await rm(dir, { recursive: true, force: true });
  expect(await peerOf(undefined)).toBeNull();
});

async function programs(list) {
  const root = await mkdtemp(join(os.tmpdir(), "session-proc-"));
  for (const [pid, parent, environment] of list) {
    await mkdir(join(root, String(pid)));
    await writeFile(join(root, String(pid), "environ"), `HOME=/home/a\0${environment}\0`);
    await writeFile(join(root, String(pid), "stat"), `${pid} (a (b) c) S ${parent} 1 1`);
  }
  return root;
}

test("what the Assistant started is known also when a command cleared the mark for its child", async () => {
  const procRoot = await programs([[10, 1, ""], [20, 10, "APPMAGE_ACTOR=assistant"], [30, 20, ""], [40, 30, ""], [50, 10, ""], [60, 10, "APPMAGE_ACTOR=someone"]]);
  const actor = (pid) => actorOfProgram(pid, { procRoot, stopAt: 10 });
  expect(await actor(20)).toBe("assistant");
  expect(await actor(40)).toBe("assistant");
  expect(await actor(50)).toBeNull();
  expect(await actor(60)).toBeNull();
  expect(await actor(999)).toBeNull();
  await rm(procRoot, { recursive: true, force: true });
});

test("only a connection from the gateway's account is one of the person's surfaces", async () => {
  const facts = (peer, options = {}, identity = {}) => callerFacts(identity, 3, { gatewayUser: "gateway", uid: 1000, peer: async () => peer, actorOf: async () => options.actor || null, ...options });
  expect(await facts({ pid: 5, uid: 960 })).toEqual({ page: true });
  expect(await facts({ pid: 5, uid: 1000 })).toEqual({ page: false });
  expect(await facts({ pid: 5, uid: 0 })).toEqual({ page: false });
  expect(await facts({ pid: 5, uid: 1000 }, { actor: "assistant" })).toEqual({ page: false, actor: "assistant" });
  // A development image: a test's own program counts as the person, the Assistant's never does.
  expect(await facts({ pid: 5, uid: 1000 }, { developmentImage: true })).toEqual({ page: true });
  expect(await facts({ pid: 5, uid: 1000 }, { developmentImage: true, actor: "assistant" })).toEqual({ page: false, actor: "assistant" });
  // Without a gateway account (a developer's run) the caller's own word decides.
  expect(await facts(null, { gatewayUser: null })).toEqual({ page: true });
  expect(await facts(null, { gatewayUser: null }, { localProgram: true })).toEqual({ page: false });
});

test("a caller the kernel does not name is not taken for the person, and the log says so", async () => {
  for (const developmentImage of [false, true]) {
    const lines = [];
    const facts = await callerFacts({}, 3, { gatewayUser: "gateway", uid: 1000, developmentImage, peer: async () => null, log: { warn: (line) => lines.push(line) } });
    expect(facts).toEqual({ page: false });
    expect(lines).toHaveLength(1);
  }
});
