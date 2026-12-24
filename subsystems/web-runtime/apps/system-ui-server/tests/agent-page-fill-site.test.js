// Typing into a web page (assistant-approval-router.md): what a field gets, the page can read at once.
// On a site the person named or had in front of them it is an ordinary change on this computer; on any
// other page it is treated like sending something out, in every mode and every built-in profile.
import test from "node:test";
import assert from "node:assert/strict";
import { AgentToolLoop } from "../src/server/ai/tools/AgentToolLoop.js";
import { BUILT_IN_PROFILES, normalizeProfile } from "../src/server/ai/permissions/PermissionProfiles.js";

const log = { info() {}, warn() {}, error() {}, debug() {} };
const target = { surface: "app:browser", appId: "org.appmage.Browser", windowInstanceId: "w", controllerInstanceId: "c", generation: 4 };
const calls = [
  { target, kind: "command", id: "browser.page.type", value: { text: "Name", value: "Asha" } },
  { target, kind: "command", id: "browser.page.fill", value: { fields: [{ text: "Name", value: "Asha" }] } },
];

async function conversation({ said, at, page = null, read = true, saved = null }) {
  const browser = { command() {}, listTabs: () => [{ id: "t1", active: true, windowInstanceId: "w", url: at }] };
  const loop = new AgentToolLoop({ getService: async (name) => (name === "BrowserControllerService" ? browser : null), io: { emit() {} } }, { chat: async () => ({}) }, log);
  if (saved) loop.approvalStore = { matches: () => saved };
  const trail = await loop.openTrail("t", { userText: said, page });
  if (read) trail.read();
  const decide = async (args, policy) => {
    loop.policyByThread.set("t", policy);
    const risk = await loop._operationRisk("os_semantic_ui", args, { threadId: "t", homeDir: "/home/x" });
    return { risk: risk?.risk, ...loop._decide("os_semantic_ui", args, { threadId: "t", homeDir: "/home/x" }, risk) };
  };
  return { decide };
}

const profiles = BUILT_IN_PROFILES.map((profile) => normalizeProfile(profile));

test("filling stays a local change on a site the person named or had open", async () => {
  for (const given of [
    { said: "fill in the form on https://www.florist.example/contact", at: "https://forms.florist.example/enquiry" },
    { said: "fill in the enquiry form at florist.co.uk", at: "https://www.florist.co.uk/enquiry" },
    { said: "open Green Florist and put my name in the form", at: "https://green-florist.com/contact" },
    { said: "fill in this form", page: "https://club.example", at: "https://club.example/join" },
    { said: "try the form", at: "http://localhost:3000/form" },
  ]) {
    const { decide } = await conversation(given);
    for (const args of calls) assert.equal((await decide(args, { mode: "assisted", profile: profiles[0] })).risk, "local-write", given.said);
  }
});

test("filling any other page is decided like sending, in every mode and built-in profile", async () => {
  for (const at of ["https://florist.example.other.test/contact", "https://notflorist.example/contact", ""]) {
    const { decide } = await conversation({ said: "fill in the form on florist.example", at });
    for (const profile of profiles) for (const args of calls) for (const [mode, expected] of [["assisted", ["ask"]], ["auto", ["review", "ask"]], ["locked", ["deny"]]]) {
      const made = await decide(args, { mode, profile });
      assert.equal(made.risk, "outward", at);
      assert.ok(expected.includes(made.decision) || made.decision === "deny", `${profile.id} ${mode} ${at}: ${made.decision}`);
      if (made.decision === "ask") assert.match(made.reason, /web page/u);
    }
  }
});

test("a saved yes for filling in pages does not cover another site", async () => {
  const there = await conversation({ said: "fill in the form on florist.example", at: "https://other.example/", saved: "allow" });
  assert.equal((await there.decide(calls[1], { mode: "assisted", profile: profiles[0] })).decision, "ask");
  const here = await conversation({ said: "fill in the form on florist.example", at: "https://florist.example/", saved: "allow" });
  assert.equal((await here.decide(calls[1], { mode: "assisted", profile: profiles[0] })).decision, "allow");
});
