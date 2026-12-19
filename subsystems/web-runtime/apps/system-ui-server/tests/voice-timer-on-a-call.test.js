// 2026-12-09 default VM, showcase s04b take: "Start a ten minute timer on my desktop clock" on a call
// was answered "There's no clock app on this system to set a timer". Two causes: scheduled
// wake-ups (agent triggers create, which is how a timer runs) were not runnable on a call, and the
// hint for the message was only placeDesktopWidget (it lists a Timer widget) -- the timer itself
// scored just under the cut. A timed request is led by an entry that takes the time.
import test from "node:test";
import assert from "node:assert/strict";
import { AgentCatalogue } from "../src/server/ai/catalogue/AgentCatalogue.js";
import { createCommandRegistry } from "../src/server/ai/commands/index.js";
import { VOICE_GRANTS } from "../src/server/ai/tools/AgentProfiles.js";

const catalogue = await new AgentCatalogue().load();
const commands = createCommandRegistry();
const hints = (q) => commands.runnableHints(catalogue.suggest(q, { limit: 3 }), VOICE_GRANTS).map((h) => h.id);

test("a timer can be started on a call", () => {
  assert.equal(commands.granted("agent triggers create", VOICE_GRANTS), true);
  assert.equal(commands.granted("agent triggers cancel", VOICE_GRANTS), true, "and cancelled");
});

test("a timed request is led by the entry that takes the time; widget requests are unchanged", () => {
  assert.equal(hints("Start a ten minute timer on my desktop clock.")[0], "cmd:agent triggers create");
  assert.equal(hints("remind me in 5 minutes to stretch")[0], "cmd:agent triggers create");
  assert.equal(hints("put a timer widget on my desktop")[0], "rpc:UserExtensionRpc.placeDesktopWidget");
  assert.equal(hints("add a clock widget")[0], "rpc:UserExtensionRpc.placeDesktopWidget");
});
