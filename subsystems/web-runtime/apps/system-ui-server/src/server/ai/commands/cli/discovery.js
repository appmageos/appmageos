// What the OS is and how to drive it: OS facts, the guides, os-cfg's own command tree and the
// generated contracts, one definition for os-cfg and the Assistant's `os` tool (CliGroup.js).
// `system facts`, `docs list` and `docs show` are shared: the Assistant reads them through
// os_discover, os-cfg through the session or the installed files (its actions in os-cfg.js).
// The rest read files on disk for a terminal; the Assistant finds the same things with find/caps.
import { z } from "zod";
import { defineCliGroup } from "./CliGroup.js";

const ON_DISK = "Reads the generated files on disk for a terminal; the Assistant finds the same commands, RPCs and app contracts with find and caps (the one catalogue).";
const GUIDE_FILES = "Reads the installed guides' files and source maps on disk for a terminal; the Assistant reads a topic with docs show.";
const cliOnly = (reason, spec) => ({ surface: "cli-only", reason, ...spec });

export const SYSTEM_CLI = defineCliGroup({
  namespace: "system",
  description: "Inspect observed AppMageOS identity, root profile and agent-safe management boundaries",
  docs: "agent.system",
  commands: {
    facts: { description: "Installed OS facts (version, apps, capabilities)", risk: "read", effect: "read",
      to: () => ({ tool: "os_discover", args: { operation: "facts" } }) },
  },
});

export const COMMANDS_CLI = defineCliGroup({
  namespace: "commands",
  description: "Discover the installed os-cfg command tree in a stable machine-readable format",
  commands: {
    "": cliOnly("os-cfg's own command tree; the Assistant lists its commands with caps (the same commands, from the same specs).", {
      description: "Discover the installed os-cfg command tree in a stable machine-readable format", risk: "read",
      options: [{ flag: "-c, --category <category>", description: "Limit results to one top-level category" }] }),
  },
});

export const CONTRACTS_CLI = defineCliGroup({
  namespace: "contracts",
  description: "Discover generated CLI, RPC, and deterministic UI contracts",
  commands: {
    list: cliOnly(ON_DISK, { description: "List a bounded contract summary without loading full schemas", risk: "read", args: ["kind"],
      options: [{ flag: "--limit <count>", description: "Maximum results", default: "50" }] }),
    search: cliOnly(ON_DISK, { description: "Search compact identifiers and descriptions across contract shards", risk: "read", args: ["query"],
      options: [{ flag: "--kind <kind>", description: "Limit to cli, rpc, or ui" }, { flag: "--limit <count>", description: "Maximum results", default: "20" }] }),
    describe: cliOnly(ON_DISK, { description: "Read one exact generated contract by kind:id", risk: "read", args: ["reference"] }),
    app: cliOnly(ON_DISK, { description: "Read one generated built-in application manifest", risk: "read", args: ["appId"] }),
  },
});

export const DOCS_CLI = defineCliGroup({
  namespace: "docs",
  description: "AppMageOS agent guides: one topic per area, linking each app's own guides",
  commands: {
    list: { description: "The agent guide topics (one per area)", risk: "read", effect: "read", to: () => ({ tool: "os_discover", args: { operation: "docs_list" } }) },
    show: { description: "Read one topic (agent.studio) or an app's guide it links (org.appmage.Studio/usage)", risk: "read", effect: "read",
      intents: ["how do i", "guide"], examples: [{ cmd: "docs show agent.studio" }, { cmd: "docs show org.appmage.Studio/workflows" }],
      args: z.object({ topic: z.string().min(1).describe("Topic id (agent.studio) or app guide (org.appmage.Studio/usage)") }), positional: ["topic"],
      to: (a) => ({ tool: "os_discover", args: { operation: "docs_get", reference: a.topic } }) },
    sources: cliOnly(GUIDE_FILES, { description: "List declared immutable source roots or focused source maps for one topic", risk: "read", args: ["[topic]"] }),
    search: cliOnly(GUIDE_FILES, { description: "Search routed agent guides and return bounded matching lines", risk: "read", args: ["query"],
      options: [{ flag: "--limit <count>", description: "Maximum matching lines", default: "20" }] }),
  },
});
