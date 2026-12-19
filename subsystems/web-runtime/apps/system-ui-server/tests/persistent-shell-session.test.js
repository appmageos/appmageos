import { test } from "node:test";
import assert from "node:assert/strict";
import { PersistentShellSession, PersistentShellSessionManager } from "../src/server/ai/tools/PersistentShellSession.js";

test("run() returns stdout and exit code for a simple command", async () => {
  const session = new PersistentShellSession({ cwd: "/tmp" });
  const { stdout, exitCode } = await session.run("echo hello");
  assert.equal(stdout.trim(), "hello");
  assert.equal(exitCode, 0);
  session.destroy();
});

test("run() reports a non-zero exit code without throwing", async () => {
  const session = new PersistentShellSession({ cwd: "/tmp" });
  const { exitCode } = await session.run("exit 7");
  assert.equal(exitCode, 7);
  session.destroy();
});

test("cwd persists across calls within the same session (the actual point of this class)", async () => {
  const session = new PersistentShellSession({ cwd: "/tmp" });
  await session.run("cd /");
  const { stdout } = await session.run("pwd");
  assert.equal(stdout.trim(), "/");
  session.destroy();
});

test("exported env vars persist across calls within the same session", async () => {
  const session = new PersistentShellSession({ cwd: "/tmp" });
  await session.run("export AGENT_TEST_VAR=hello123");
  const { stdout } = await session.run("echo $AGENT_TEST_VAR");
  assert.equal(stdout.trim(), "hello123");
  session.destroy();
});

test("a command that never completes times out rather than hanging forever", async () => {
  const session = new PersistentShellSession({ cwd: "/tmp" });
  const { timedOut, exitCode } = await session.run("sleep 5", { timeoutMs: 200 });
  assert.equal(timedOut, true);
  assert.equal(exitCode, -1);
  session.destroy();
}, { timeout: 5000 });

test("PersistentShellSessionManager reuses the same session for the same threadId", () => {
  const manager = new PersistentShellSessionManager();
  const a = manager.sessionFor("thread-1", { cwd: "/tmp" });
  const b = manager.sessionFor("thread-1", { cwd: "/tmp" });
  assert.equal(a, b);
  manager.destroyAll();
});

test("PersistentShellSessionManager gives different threads independent sessions", () => {
  const manager = new PersistentShellSessionManager();
  const a = manager.sessionFor("thread-1", { cwd: "/tmp" });
  const b = manager.sessionFor("thread-2", { cwd: "/tmp" });
  assert.notEqual(a, b);
  manager.destroyAll();
});

test("PersistentShellSessionManager creates a fresh session once the previous one has exited", async () => {
  const manager = new PersistentShellSessionManager();
  const a = manager.sessionFor("thread-1", { cwd: "/tmp" });
  a.destroy();
  await new Promise((resolve) => setTimeout(resolve, 50)); // let the "exit" event fire
  const b = manager.sessionFor("thread-1", { cwd: "/tmp" });
  assert.notEqual(a, b);
  manager.destroyAll();
});
