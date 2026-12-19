// 2026-12-10 default, showcase s07a: "Plan the product launch: milestones for beta and launch day, and
// tasks for each." created two milestones and ten tasks (every step worked) and listed them. The
// reply was replaced with "I only got part of that done": it said "closed" (the beta milestone it
// wrote is a "Closed beta release") and "placed" ("the tasks placed in your backlog"), and nothing
// had closed or placed a window. A verb inside what the turn wrote, or said of the things it made,
// describes them; it is not a claim of another act.
import test from "node:test";
import assert from "node:assert/strict";
import { claimCheck, recordOf } from "../src/server/ai/tools/ClaimCheck.js";

const made = (method, input) => recordOf("os_rpc_call", "local-write",
  { ok: true, dispatched: true, verified: false, result: { ok: true, data: { metadata: { id: "x" } } } },
  "rpc:ProjectsRpc", `os_rpc_call ${method.toLowerCase()}`, { method, params: { input } });

const record = [
  recordOf("os_rpc_call", "read", { ok: true, dispatched: true, result: { ok: true, data: { items: [] } } }, "rpc:ProjectsRpc", "os_rpc_call projectsrpc.tasklist", { method: "ProjectsRpc.taskList", params: {} }),
  made("ProjectsRpc.milestoneCreate", { id: "tally-beta", title: "Tally Beta (6 January)", status: "planned", body: "Closed beta release of Tally (Lattice Labs) for 200 invited teams. Target date: 6 January 2027." }),
  made("ProjectsRpc.milestoneCreate", { id: "tally-launch-day", title: "Tally Launch Day (3 February)", status: "planned", body: "Public launch, press embargo lift at 10:00 IST." }),
  ...["Build Tally launch page", "Pricing legal review", "Publish support FAQ and status page", "Prepare Tally press kit"].map((title) => made("ProjectsRpc.taskCreate", { title, milestone: "tally-beta", priority: "high" })),
];

const said = "Plan the product launch: milestones for beta and launch day, and tasks for each.";

test("the words of what the turn made are not claims of other acts", () => {
  const reply = "Both milestones (**Tally Beta (6 January)** and **Tally Launch Day (3 February)**) and all ten tasks have been created in your Default Project, with the milestones set to planned and the tasks placed in your backlog:\n\n### Tally Beta (6 January 2027)\nClosed beta release for 200 invited teams:\n- **Build Tally launch page**\n- **Pricing legal review**\n\n### Tally Launch Day (3 February 2027)\n- **Prepare Tally press kit**";
  assert.equal(claimCheck(reply, record, { said }), null);
});

test("a closing or placing the reply claims for itself still needs that act", () => {
  assert.ok(claimCheck("I've created the milestones and tasks, and closed the Projects window.", record, { said }));
  assert.ok(claimCheck("Done: the tasks are in your backlog and I've placed the Projects window on the left.", record, { said }));
});
