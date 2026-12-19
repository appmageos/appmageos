// `os-cfg ui auth-prompt`: answers the open administrator prompt on a dev image, through the dialog itself, and
// refuses everything else. The password only ever goes to the shell's `answer` request.
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { authPrompt, authorizedSince, choosePrompt, listDialogs, socketRequest, scrub } from "../src/bin/ui-auth-prompt.js";

const SECRET = "dummy-S3cret pass";
const uids = { alex: 1000, guest: 1001 };
const adminPrompt = (over = {}) => ({ id: "dialog-1", type: "prompt-password", password: true, transactional: true, title: "Administrator Privileges",
  appName: "Settings", purpose: "Run Settings with administrator privileges", scopes: ["settings.system", "storage.manage"], user: "alex",
  source: "http://localhost/settings", createdMs: 100, state: "pending", attempts: 0, ...over });

/** A fake machine: one shell process (uid) with dialogs; an answer moves the prompt to `outcome` after a while. */
function machine({ dialogs = [adminPrompt()], processUid = 1000, outcome = "authorized", dev = true, appearAt = 0, answerReply = { ok: true, state: "typing" } } = {}) {
  let t = 0;
  const requests = [];
  let answeredAt = null;
  const state = () => dialogs.map(d => (answeredAt === null ? d : { ...d, state: t - answeredAt < 1000 ? "validating" : outcome, ...(outcome === "failed" ? { error: "Authentication failed." } : {}) }));
  return {
    requests,
    deps: {
      isDev: async () => dev,
      uidOf: name => uids[name],
      sockets: async uid => (uid === processUid ? ["/run/user/x/appmage/native-dialogs/42.sock"] : []),
      request: async (socket, request) => {
        requests.push(request);
        if (request.op === "list") return { ok: true, pid: 42, uid: processUid, dialogs: t >= appearAt ? state() : [] };
        if (request.op === "answer") { if (answerReply.ok) answeredAt = t; return answerReply; }
        return { ok: false, code: "BAD_REQUEST" };
      },
      sleep: async ms => { t += ms; },
      now: () => t
    }
  };
}

const answers = requests => requests.filter(r => r.op === "answer");
const notInAnyButAnswer = (requests) => requests.filter(r => r.op !== "answer").every(r => !JSON.stringify(r).includes(SECRET));

test("answers the user's open admin prompt through the shell and reports the action ids and app, never the secret", async () => {
  const m = machine();
  const result = await authPrompt({ user: "alex", secret: SECRET, expect: "settings.system" }, m.deps);
  assert.equal(result.result, "authorized");
  assert.deepEqual(result.actionIds, ["settings.system", "storage.manage"]);
  assert.equal(result.app, "Settings");
  assert.equal(result.polkitAction, "org.appmage.os.elevate");
  assert.deepEqual(answers(m.requests), [{ op: "answer", id: "dialog-1", secret: SECRET }], "one answer, to that dialog");
  assert.ok(notInAnyButAnswer(m.requests));
  assert.ok(!JSON.stringify(result).includes(SECRET), "the report never carries the secret");
});

test("a refused password is reported as failed (the dialog stays open for the person)", async () => {
  const m = machine({ outcome: "failed" });
  const result = await authPrompt({ user: "alex", secret: SECRET }, m.deps);
  assert.equal(result.result, "failed");
  assert.match(result.error, /Authentication failed/);
});

test("waits for the prompt to appear, and says so when nothing is pending", async () => {
  const late = machine({ appearAt: 2000 });
  assert.equal((await authPrompt({ user: "alex", secret: SECRET, waitMs: 5000 }, late.deps)).result, "authorized");
  const none = machine({ dialogs: [] });
  await assert.rejects(authPrompt({ user: "alex", secret: SECRET, waitMs: 1000 }, none.deps), e => e.code === "NOTHING_PENDING" && e.exitCode === 3);
  assert.equal(answers(none.requests).length, 0);
});

test("refuses on a non-dev image, without a secret, for another user, or when --expect does not match", async () => {
  const cases = [
    [machine({ dev: false }), { user: "alex", secret: SECRET }, "NOT_DEV"],
    [machine(), { user: "alex", secret: "" }, "NO_SECRET"],
    [machine(), { user: "Bad;user", secret: SECRET }, "BAD_USER"],
    [machine({ dialogs: [adminPrompt({ user: "guest" })] }), { user: "alex", secret: SECRET }, "WRONG_USER"],
    [machine({ processUid: 1000 }), { user: "guest", secret: SECRET, waitMs: 0 }, "NOTHING_PENDING"], // guest's shells report nothing
    [machine({ dialogs: [adminPrompt({ scopes: ["disk.manage"] })] }), { user: "alex", secret: SECRET, expect: "settings.system" }, "EXPECT_MISMATCH"],
  ];
  for (const [m, options, code] of cases) {
    await assert.rejects(authPrompt(options, m.deps), e => {
      assert.equal(e.code, code);
      assert.ok(!String(e.message).includes(SECRET), `${code}: the message never carries the secret`);
      return true;
    });
    assert.equal(answers(m.requests).length, 0, `${code}: nothing typed`);
  }
});

test("a prompt shown by another user's shell process is refused even if it names this user", () => {
  const dialogs = [{ ...adminPrompt(), processUid: 1001 }];
  assert.throws(() => choosePrompt(dialogs, { user: "alex", uid: 1000 }), e => e.code === "WRONG_USER");
});

test("only open, transactional password prompts are candidates; the newest wins", () => {
  const dialogs = [
    { ...adminPrompt({ id: "old", createdMs: 1 }), processUid: 1000 },
    { ...adminPrompt({ id: "new", createdMs: 5 }), processUid: 1000 },
    { ...adminPrompt({ id: "wifi", transactional: false, createdMs: 9 }), processUid: 1000 },
    { ...adminPrompt({ id: "done", state: "authorized", createdMs: 9 }), processUid: 1000 },
    { id: "c", type: "confirm", state: "pending", createdMs: 9, processUid: 1000 },
  ];
  assert.equal(choosePrompt(dialogs, { user: "alex", uid: 1000 }).id, "new");
  assert.equal(choosePrompt(dialogs.slice(2), { user: "alex", uid: 1000 }), null);
});

test("a shot list's auth step sees only prompts opened since it began, each once", () => {
  const seen = new Set();
  const dialogs = [adminPrompt({ id: "before", createdMs: 5, state: "authorized" }), adminPrompt({ id: "now", createdMs: 50, state: "authorized" })];
  assert.equal(authorizedSince(dialogs, { expect: "settings", since: 10, seen }).authorized.id, "now");
  seen.add("now");
  assert.equal(authorizedSince(dialogs, { expect: "settings", since: 10, seen }).authorized, null);
  assert.equal(authorizedSince(dialogs, { expect: "disk", since: 0, seen: new Set() }).authorized, null);
  assert.equal(authorizedSince([adminPrompt({ createdMs: 50, state: "failed" })], { since: 10 }).failed.id, "dialog-1");
});

test("scrub removes the secret from any text", () => {
  assert.equal(scrub(`bad ${SECRET} here ${SECRET}`, SECRET), "bad *** here ***");
});

test("speaks the shell's one-line JSON protocol over a real unix socket", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "auth-prompt-"));
  const socket = path.join(dir, "42.sock");
  const received = [];
  const server = net.createServer(conn => {
    let data = "";
    conn.on("data", chunk => {
      data += chunk;
      if (!data.includes("\n")) return;
      const request = JSON.parse(data.trim());
      received.push(request);
      conn.end(`${JSON.stringify(request.op === "list" ? { ok: true, pid: 42, uid: 1000, dialogs: [adminPrompt()] } : { ok: true, state: "typing" })}\n`);
    });
  });
  await new Promise(r => server.listen(socket, r));
  try {
    const list = await listDialogs(1000, { sockets: async () => [socket, path.join(dir, "gone.sock")], request: socketRequest });
    assert.equal(list.length, 1, "a socket that refuses is skipped");
    assert.equal(list[0].socket, socket);
    assert.equal(list[0].processUid, 1000);
    assert.deepEqual(await socketRequest(socket, { op: "answer", id: "dialog-1", secret: SECRET }), { ok: true, state: "typing" });
    assert.equal(received[1].secret, SECRET, "the secret reaches the shell's answer request intact");
  } finally {
    server.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("the CLI never echoes the password from stdin, in its output or its arguments", async () => {
  const cli = fileURLToPath(new URL("../src/bin/os-cfg.js", import.meta.url));
  // Not a dev image here (no /usr/lib/appmage/development-mode on the build host): refused after reading stdin.
  const child = spawn(process.execPath, [cli, "ui", "auth-prompt", "--user", "alex", "--password-stdin", "--wait", "0"], { stdio: ["pipe", "pipe", "pipe"] });
  let out = "";
  child.stdout.on("data", c => { out += c; });
  child.stderr.on("data", c => { out += c; });
  child.stdin.end(SECRET);
  const code = await new Promise(r => child.on("close", r));
  assert.ok(!child.spawnargs.join(" ").includes(SECRET), "never in argv");
  assert.ok(!out.includes(SECRET), "never in stdout/stderr");
  assert.ok([1, 2].includes(code), `refused or failed, exit ${code}: ${out}`);
});

// 2026-12-09 showcase b6: the prompt was listed before its page could take the password and the shell answered
// NOT_READY; the take's auth step failed. A not-ready dialog is answered again for a few seconds, then reported.
test("a dialog that is not ready yet is answered again, and reported only after a few seconds of NOT_READY", async () => {
  const m = machine();
  let left = 2;
  const request = m.deps.request;
  m.deps.request = async (socket, req) => (req.op === "answer" && left-- > 0 ? (m.requests.push(req), { ok: false, code: "NOT_READY" }) : request(socket, req));
  const result = await authPrompt({ user: "alex", secret: SECRET }, m.deps);
  assert.equal(result.result, "authorized");
  assert.equal(answers(m.requests).length, 3);
  const never = machine({ answerReply: { ok: false, code: "NOT_READY" } });
  await assert.rejects(authPrompt({ user: "alex", secret: SECRET }, never.deps), /NOT_READY/);
  assert.ok(answers(never.requests).length > 5, "kept trying for the ready window");
});
