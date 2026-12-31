// A home folder limit on a running system, disk-encryption-and-home-storage.md §5.7. Run by `just test-home-limit-live <instance>`
// as root on a test machine. It makes two accounts of its own, an administrator and the person who is limited, signs the
// administrator in and removes both at the end. No other account is read or changed.
import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { randomBytes, randomUUID } from "node:crypto";
import assert from "node:assert/strict";

const GB = 1024 ** 3, mark = randomBytes(3).toString("hex"), admin = `hla${mark}`, person = `hlp${mark}`;
const secrets = { [admin]: randomUUID(), [person]: randomUUID() };   // never printed, never an argument
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const run = (args, { input, env, timeout = 120_000 } = {}) => spawnSync(args[0], args.slice(1), { input: input ?? "", encoding: "utf8", timeout, env: { ...process.env, ...env } });
const must = (args, options) => { const done = run(args, options); assert.equal(done.status, 0, `${args.slice(0, 3).join(" ")}: ${(done.stderr || done.stdout || done.error?.message || "").trim().slice(-400)}`); return done.stdout; };
const inspect = (name) => JSON.parse(must(["homectl", "inspect", name, "--json=short"]));
const diskSize = (name) => { const record = inspect(name), own = Object.values(record.binding || {})[0] || {}; return record.diskSize ?? own.diskSize ?? null; };
const state = (name) => Object.values(inspect(name).status || {})[0]?.state ?? "inactive";
const until = async (what, true_) => { for (let tried = 0; tried < 60; tried += 1) { if (true_()) return; await sleep(500); } assert.fail(`waited 30 s: ${what}`); };
let using;
/** The person's home opened with their password and kept in use, or closed. homed closes a home by itself when its last program ends. */
async function home(how) {
  if (how === "activate") {
    must(["homectl", "--no-ask-password", "activate", person], { env: { PASSWORD: secrets[person] } });
    using = spawn("runuser", ["-u", person, "--", "sleep", "900"], { stdio: "ignore" });
    await sleep(1000);
    assert.equal(using.exitCode, null, "the home could not be kept in use");
    return;
  }
  run(["pkill", "-u", person, "-x", "sleep"]);
  await until("the home closes", () => { if (state(person) === "inactive") return true; run(["homectl", "deactivate", person]); return false; });
}
/** As the person: random bytes into a file of their home. The error text when the writing stops. */
const write = (file, megabytes) => {
  const done = run(["runuser", "-u", person, "--", "dd", "if=/dev/urandom", `of=/home/${person}/${file}`, "bs=1M", `count=${megabytes}`, "conv=fsync"], { env: { LC_ALL: "C" }, timeout: 300_000 });
  return done.status === 0 ? null : done.stderr;
};
const seated = () => must(["loginctl", "list-sessions", "--no-legend"]).split("\n").map((line) => line.trim().split(/\s+/u)).filter((f) => f[3] === "seat0" && f[2] !== "greeter");

async function session(uid) {
  const pending = new Map(); let next = 1, buffer = Buffer.alloc(0);
  const frame = (value) => { const body = Buffer.from(JSON.stringify(value)), head = Buffer.alloc(4); head.writeUInt32BE(body.length); return Buffer.concat([head, body]); };
  const socket = await Bun.connect({ unix: `/run/appmage/sessions/${uid}/transport.sock`, socket: { data(_socket, chunk) {
    buffer = Buffer.concat([buffer, chunk]);
    while (buffer.length >= 4 && buffer.length >= 4 + buffer.readUInt32BE(0)) {
      const size = buffer.readUInt32BE(0), message = JSON.parse(buffer.subarray(4, 4 + size));
      buffer = buffer.subarray(4 + size);
      pending.get(message.id)?.(message); pending.delete(message.id);
    }
  } } });
  socket.write(frame({ v: 1, type: "gateway:open", identity: { uid: String(uid), user: admin, userId: `unix:${uid}`, appId: "org.appmage.Settings", local: true } }));
  return { end: () => socket.end(), call: (method, params = {}, context = {}) => new Promise((resolve) => {
    const id = next++, late = setTimeout(() => resolve({ type: "error", error: { message: "no answer in 60 s" } }), 60_000);
    pending.set(id, (message) => { clearTimeout(late); resolve(message); });
    socket.write(frame({ v: 1, type: "request", id, method, params, context }));
  }) };
}

const results = [];
let failed = 0;
async function test(name, check) {
  const start = Date.now();
  try { await check(); results.push(name); console.log(`PASS ${name} (${((Date.now() - start) / 1000).toFixed(1)} s)`); }
  catch (error) { failed += 1; console.log(`FAIL ${name}: ${String(error?.message || error).slice(0, 500)}`); }
}

const signedIn = seated();
if (signedIn.length && process.argv[2] !== "switch") {
  console.error(`NOT RUN: ${signedIn.length} person signed in at the screen. Give "switch" as the last word to sign them out (their unsaved work is lost).`);
  process.exit(2);
}
if (Number(must(["df", "--output=avail", "-B1", "/home"]).split("\n")[1]) < 5 * GB) { console.error("NOT RUN: less than 5 GB free"); process.exit(2); }

const uids = {};
let link;
try {
  must(["os-cfg", "user", "create", admin, "--password-stdin", "--admin"], { input: secrets[admin] });
  must(["os-cfg", "user", "create", person, "--password-stdin"], { input: secrets[person] });
  for (const name of [admin, person]) uids[name] = Number(must(["id", "-u", name]));
  // A login screen that is already shown doesn't list an account made since.
  if (!signedIn.length) { must(["systemctl", "restart", "greetd.service"]); await sleep(8000); }
  must(["os-cfg", "ui", "login", "--user", admin, "--password-stdin", "--switch", "--timeout", "120000"], { input: secrets[admin], timeout: 180_000 });
  for (let tried = 0; tried < 60 && !existsSync(`/run/appmage/sessions/${uids[admin]}/transport.sock`); tried += 1) await sleep(1000);
  link = await session(uids[admin]);
  let context = {};
  const limit = (bytes) => link.call("SystemRpc.setHomeLimit", { username: person, bytes }, context);
  const done = async (bytes) => { const start = Date.now(), answer = await limit(bytes); assert.notEqual(answer.type, "error", answer.error?.message); assert.ok(Date.now() - start < 25_000, "it took too long"); };

  await home("activate");
  assert.equal(write("before", 1400), null);
  must(["sync"]);

  await test("refused without the administrator's password", async () => {
    assert.match((await limit(5 * GB)).error?.message ?? "no error", /elevation is required/u);
    assert.equal(diskSize(person), null);
  });
  const given = await link.call("OSElevationRpc.requestElevation", { appId: "org.appmage.Settings", scopes: ["settings.system"], reason: "home limit check", password: secrets[admin] });
  assert.equal(given.result?.granted, true, "the administrator's password is taken");
  context = { elevationToken: given.result.elevationToken };

  await test("a limit below what is used is refused in plain words", async () => {
    assert.match((await limit(GB)).error?.message ?? "no error", /already uses more than that/u);
    assert.equal(diskSize(person), null);
  });
  await test("set while the person's home is closed, without their password", async () => {
    await home("deactivate");
    await done(2 * GB);
    assert.equal(diskSize(person), 2 * GB);
    assert.equal(state(person), "inactive", "the home stays closed");
  });
  await test("the person's writing stops at the limit", async () => {
    await home("activate");
    assert.match(write("over", 1500) ?? "nothing stopped it", /quota exceeded|No space left/iu);
  });
  await test("a higher limit counts at once, and still does after the next sign-in with the password", async () => {
    await done(3 * GB);
    assert.equal(write("raised", 300), null);
    await home("deactivate");
    must(["systemctl", "restart", "systemd-homed.service"]);
    await home("activate");
    assert.equal(diskSize(person), 3 * GB);
    assert.match(write("over", 2500) ?? "nothing stopped it", /quota exceeded|No space left/iu);
    must(["rm", `/home/${person}/raised`]);
  });
  await test("lifted: the writing goes on", async () => {
    await done(null);
    assert.equal(diskSize(person), null);
    assert.equal(write("over", 1500), null);
  });
  await test("set while the person is using it, and it counts at once", async () => {
    await done(3 * GB);
    assert.match(write("more", 1000) ?? "nothing stopped it", /quota exceeded|No space left/iu);
    await done(null);
  });
} catch (error) {
  failed += 1;
  console.log(`FAIL preparation: ${String(error?.message || error).slice(0, 500)}`);
} finally {
  link?.end();
  run(["loginctl", "terminate-user", admin]);   // no answer is needed: nothing here may stop the removal below
  run(["pkill", "-u", person, "-x", "sleep"]);
  run(["homectl", "deactivate", person]);
  for (const name of [admin, person]) {
    if (run(["id", name]).status !== 0) continue;
    // homed closes a home some time after its person signed out.
    let gone = false;
    for (let tried = 0; tried < 24 && !gone; tried += 1) { run(["homectl", "deactivate", name]); gone = run(["homectl", "remove", name]).status === 0; if (!gone) await sleep(5000); }
    if (!gone) { failed += 1; console.log(`LEFT BEHIND: the test account ${name}. Remove it with: homectl remove ${name}`); }
  }
  // What the system keeps per account. Only for the two numbers above, and only when nobody has them any more.
  for (const [name, uid] of Object.entries(uids)) {
    if (run(["id", String(uid)]).status === 0) continue;
    for (const place of [`home-data/${uid}.json`, `linked-logins/${uid}.json`, `machines/users/${uid}`, `cache/mesa/${uid}`, `users/${uid}`, `containers/${name}`]) {
      const full = `/var/lib/appmage/${place}`;
      if (existsSync(full) && run(["btrfs", "subvolume", "delete", full]).status !== 0) run(["rm", "-r", "--one-file-system", full]);
    }
    for (const file of ["/etc/subuid", "/etc/subgid"]) run(["sed", "-i", `/^${name}:/d`, file]);
  }
}
console.log(JSON.stringify({ ok: failed === 0, passed: results.length, failed }));
process.exit(failed ? 1 : 0);
