// "Now take me to the solar system": opening an experience while another runs replaces it (one runs at a time), so
// the Assistant never has to call the destructive destroySession first (2026-12-11: every switch raised an approval
// card in Auto, often two). A request that fails its own checks leaves the running experience alone.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import ExperienceRuntimeService from "../src/server/services/ExperienceRuntimeService.js";

async function project() {
  const root = await mkdtemp(path.join(os.tmpdir(), "exp-switch-"));
  await mkdir(path.join(root, "src", "entrypoints"), { recursive: true });
  for (const id of ["human-anatomy", "solar-system"]) await writeFile(path.join(root, "src", "entrypoints", `${id}.js`), "// test\n");
  return root;
}

function service() {
  const svc = Object.create(ExperienceRuntimeService.prototype);
  svc.sessions = new Map();
  svc._eventLogs = new Map();
  svc._surfaceHandles = new Map();
  svc._assetsRoot = os.tmpdir();
  const emitted = [];
  svc.appServer = {
    io: { emit: (event, data) => emitted.push([event, data.sessionId]) },
    getService: async () => ({ registerExternalTarget: () => ({ update() {}, unregister() {} }) }),
  };
  return { svc, emitted };
}

const open = (svc, root, entrypoint) => svc.createSession({ project: root, entrypoint, surfaceMode: "bounded", qualityProfile: "BALANCED" });

test("opening another experience replaces the running one", async () => {
  const root = await project();
  try {
    const { svc, emitted } = service();
    const anatomy = await open(svc, root, "human-anatomy");
    const solar = await open(svc, root, "solar-system");
    assert.deepEqual(solar.replaced, [anatomy.id], "the running anatomy session is named as replaced");
    assert.deepEqual([...svc.sessions.keys()], [solar.id], "only the solar system runs");
    assert.deepEqual(emitted.map(([e]) => e), ["experience:create", "experience:destroy", "experience:create"], "closed before the new one is created");
    assert.equal(anatomy.replaced, undefined, "nothing was replaced when nothing ran");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("a request that fails its checks leaves the running experience on screen", async () => {
  const root = await project();
  try {
    const { svc } = service();
    const anatomy = await open(svc, root, "human-anatomy");
    await assert.rejects(open(svc, root, "no-such-experience"), (e) => e.code === "ENTRYPOINT_NOT_FOUND");
    assert.deepEqual([...svc.sessions.keys()], [anatomy.id]);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("destroySession stays destructive (only switching was made approval-free)", async () => {
  const { readFile } = await import("node:fs/promises");
  const src = await readFile(new URL("../src/server/rpc/ExperienceRuntimeRpc.js", import.meta.url), "utf8");
  const decorator = src.slice(src.lastIndexOf("@rpcMethod(", src.indexOf("  destroySession(")), src.indexOf("  destroySession("));
  assert.doesNotMatch(decorator, /risk: "(read|local-write)"/);
});
