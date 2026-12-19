// Explicit disruptive gate: synthetic local records only, called by the Just wrapper.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { readFile, writeFile, rm } from "node:fs/promises";
import { randomUUID } from "node:crypto";

const exec = promisify(execFile);
const [phase, uid, recoveryPath] = process.argv.slice(2);
assert.match(uid || "", /^\d+$/u);
assert.match(recoveryPath || "", /^\/var\/tmp\/appmage-contacts-restart-[a-zA-Z0-9-]+\.json$/u);
assert.ok(["prepare", "verify", "cleanup"].includes(phase));
async function rpc(method, params = {}) {
  const { stdout } = await exec("os-cfg", ["rpc", "call", method, "--uid", uid,
    "--params-base64", Buffer.from(JSON.stringify(params)).toString("base64url")],
  { timeout: 20000, maxBuffer: 1024 * 1024 });
  return JSON.parse(stdout);
}
let record;
if (phase === "prepare") {
  const windows = await rpc("DesktopWindowRpc.listWindows");
  assert.ok(Array.isArray(windows));
  assert.ok(!windows.some(win => win.appId === "org.appmage.Contacts"), "Existing Contacts window blocks restart fixture");
  record = { schemaVersion: 1, uid, nonce: randomUUID(), ids: [], targetId: null, sourceId: null };
  await writeFile(recoveryPath, JSON.stringify(record), { flag: "wx", mode: 0o600 });
  for (const suffix of ["target", "source"]) {
    const result = await rpc("ContactsRpc.createContact", {
      displayName: `Contract Fixture Restart ${record.nonce} ${suffix}`,
      emails: [{ value: `${suffix}.${record.nonce}@example.invalid`, label: "work" }]
    });
    const id = result?.id || result?.contactId || result?.contact?.id;
    assert.ok(typeof id === "string" && id, "Created contact must return identity");
    record.ids.push(id);
    record[`${suffix}Id`] = id;
    await writeFile(recoveryPath, JSON.stringify(record), { mode: 0o600 });
  }
  await rpc("ContactsRpc.mergeContacts", { targetContactId: record.targetId, sourceContactIds: [record.sourceId] });
  assert.equal((await rpc("ContactsRpc.getContact", { contactId: record.sourceId }))?.id, record.targetId,
    "Alias must resolve before restart");
  const merged = await rpc("ContactsRpc.getContact", { contactId: record.targetId });
  record.expected = { displayName: merged.displayName, emails: merged.emails.map(item => item.value).sort() };
  assert.equal(record.expected.emails.length, 2, "Both synthetic email values must survive merge");
  await writeFile(recoveryPath, JSON.stringify(record), { mode: 0o600 });
} else {
  try { record = JSON.parse(await readFile(recoveryPath, "utf8")); }
  catch (error) { if (phase === "cleanup" && error.code === "ENOENT") process.exit(0); throw error; }
  assert.equal(record.schemaVersion, 1);
  assert.equal(record.uid, uid);
  assert.match(record.nonce, /^[a-f0-9-]{36}$/u);
  assert.ok(Array.isArray(record.ids) && record.ids.length <= 2);
  assert.ok(record.ids.every(id => typeof id === "string" && id.length > 0));
  if (phase === "verify") {
    let contact;
    const deadline = Date.now() + 30000;
    for (;;) {
      try { contact = await rpc("ContactsRpc.getContact", { contactId: record.sourceId }); break; }
      catch (error) { if (Date.now() >= deadline) throw error; await new Promise(resolve => setTimeout(resolve, 300)); }
    }
    assert.equal(contact?.id, record.targetId, "Persisted old identity must resolve to target after service restart");
    assert.equal(contact.displayName, record.expected.displayName, "Restart must preserve actual pre-restart merged name");
    assert.deepEqual(contact.emails.map(item => item.value).sort(), record.expected.emails, "Merged data survives restart");
    assert.equal((await rpc("ContactsRpc.getContact", { contactId: record.targetId }))?.id, record.targetId);
  } else {
    const liveIds = new Set();
    for (const id of record.ids) {
      const contact = await rpc("ContactsRpc.getContact", { contactId: id });
      if (!contact) continue;
      assert.ok(record.ids.includes(contact.id), "Recovery cannot delete unrelated record");
      assert.ok(contact.displayName?.startsWith(`Contract Fixture Restart ${record.nonce} `), "Recovery fixture ownership mismatch");
      liveIds.add(contact.id);
    }
    if (liveIds.size) await rpc("ContactsRpc.batchDeleteContacts", { contactIds: [...liveIds] });
    for (const id of record.ids) assert.equal(await rpc("ContactsRpc.getContact", { contactId: id }), null);
    await rm(recoveryPath);
  }
}
process.stdout.write(`${JSON.stringify({ ok: true, phase, uid, targetId: record.targetId, sourceId: record.sourceId })}\n`);
