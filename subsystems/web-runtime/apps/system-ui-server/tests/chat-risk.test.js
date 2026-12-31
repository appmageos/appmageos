// What the Assistant may do in Chat without asking. A method that changes or sends messages says its risk itself: what
// others see is "outward" or "destructive" and asks, as sending does; a "local-write" says why nobody else sees it.
// Without this a reaction, a group, a block and a read receipt went out unasked (2026-12-23): their names say nothing.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";

const DIR = new URL("../src/server/rpc/", import.meta.url);
const METHOD = /((?:^ *\/\/.*\n)*)^ *@rpcMethod\(((?:(?!^ *async ).*\n)+?) *async (\w+)\(/gmu;

export function messageRiskProblems(source) {
  const out = [];
  for (const [, comment, options, name] of source.matchAll(METHOD)) {
    if (!/permission: "messages\.(?:write|send)"/u.test(options)) continue;
    const risk = /\brisk: "([\w-]+)"/u.exec(options)?.[1];
    if (!risk) out.push(`${name}: no risk`);
    else if (risk === "local-write" && !/Nobody else sees it: \S/u.test(comment)) out.push(`${name}: a local-write without "// Nobody else sees it: <why>"`);
    else if (!["local-write", "outward", "destructive"].includes(risk)) out.push(`${name}: ${risk}`);
  }
  return out;
}

test("every method that changes or sends messages says whether others see it", async () => {
  let checked = 0;
  for (const file of (await readdir(DIR)).filter((f) => f.endsWith(".js"))) {
    const source = await readFile(new URL(file, DIR), "utf8");
    assert.deepEqual(messageRiskProblems(source), [], file);
    checked += [...source.matchAll(METHOD)].filter(([, , options]) => /"messages\.(?:write|send)"/u.test(options)).length;
  }
  assert.ok(checked >= 28, `only ${checked} methods found`);
});

test("the check finds a method without a risk and a local one without a reason", () => {
  assert.equal(messageRiskProblems('  @rpcMethod({ permission: "messages.write",\n  })\n  async react({ id }) {\n').length, 1);
  assert.equal(messageRiskProblems('  @rpcMethod({ permission: "messages.write", risk: "local-write",\n  })\n  async react({ id }) {\n').length, 1);
  assert.equal(messageRiskProblems('  // Nobody else sees it: a note here.\n  @rpcMethod({ permission: "messages.write", risk: "local-write",\n  })\n  async note({ id }) {\n').length, 0);
});

test("the Assistant's catalogue asks for what others see", async () => {
  const catalogue = await readFile(new URL("../../../../../project/agent-contracts/generated/catalogue.json", import.meta.url), "utf8");
  const risks = new Map();
  JSON.parse(catalogue, (_key, value) => { if (typeof value?.id === "string" && value.id.includes("ChatRpc.") && value.risk) risks.set(value.id.replace("rpc:", ""), value.risk); return value; });
  for (const name of ["addReaction", "createGroup", "setConversationBlocked", "markConversationRead", "sendMessage", "editMessage", "pinMessage", "quickReply"]) assert.equal(risks.get(`ChatRpc.${name}`), "outward", name);
  for (const name of ["deleteMessage", "clearConversation", "deleteConversation", "removeReaction", "answerDeletedChats"]) assert.equal(risks.get(`ChatRpc.${name}`), "destructive", name);
});

test("what a person says about a chat finds the command for it first", async () => {
  const { AgentCatalogue } = await import("../src/server/ai/catalogue/AgentCatalogue.js");
  const catalogue = await new AgentCatalogue().load();
  const first = Object.fromEntries([["mute the chat", "mute"], ["mute this chat for 8 hours", "mute"], ["mute the family chat until tomorrow", "mute"], ["unmute the chat", "unmute"], ["mark the chat as unread", "unread"],
    ["clear the chat", "clear"], ["delete the chat", "delete"], ["delete that message only for me", "delete-message"], ["is whatsapp connected", "status"]].map(([said, name]) => [said, `cmd:chat ${name}`]));
  assert.deepEqual(Object.fromEntries(Object.keys(first).map((said) => [said, catalogue.suggest(said)[0]?.id])), first);
});
