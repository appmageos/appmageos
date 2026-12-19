// 2026-12-11 default s07 retake: the Assistant ran "do contacts:message" to email the invoices. No catalogue entry has
// that id, so it was refused (UNKNOWN_ENTRY, didYouMean "cmd:contacts message"): a red ✗ "Contacts message" toast on
// camera before the same send ran as "contacts message". A command named "<group>:<verb>" is that command.
import test from "node:test";
import assert from "node:assert/strict";
import { AgentCatalogue } from "../src/server/ai/catalogue/AgentCatalogue.js";
import { createCommandRegistry } from "../src/server/ai/commands/index.js";

const catalogue = await new AgentCatalogue().load();

test("do <group>:<verb> and <group>.<verb> resolve to that os command", () => {
  const reg = createCommandRegistry({ catalogue });
  assert.ok(catalogue.get("cmd:contacts message"), "the command exists");
  assert.equal(reg.entryRef("contacts:message")?.id, "cmd:contacts message");
  assert.equal(reg.entryRef("contacts.message")?.id, "cmd:contacts message");
  assert.equal(reg.entryRef("calendar:remind")?.id, "cmd:calendar remind");
  assert.equal(reg.entryRef("contacts:nosuchverb"), null, "a verb the group does not have is not guessed");
  assert.equal(reg.entryRef("rpc:MailRpc.sendMail")?.id, "rpc:MailRpc.sendMail", "a real id is unchanged");
});
