// The Assistant's own work -- background agents, wake-up triggers, its permissions,
// its memory -- and the web, one definition for os-cfg and the Assistant's `os` tool (CliGroup.js). The Assistant's
// commands translate into the operations its tool loop already decides and runs, so approvals, sandbox
// grants and events are unchanged. os-cfg lists and controls the same triggers and sub-agents, searches
// the web the same way (AiAgentRpc, its actions in os-cfg.js) and sets the permission profiles.
import { z } from "zod";
import { defineCliGroup, asksAgain } from "./CliGroup.js";

const id = z.string().min(1).describe("Sub-agent id from agent subagents list");
const level = z.enum(["off", "low", "medium", "high"]);
const mode = z.enum(["inherit", "assisted", "locked"]);
// A conversation's own: its background agents, its reports, its wake-ups and its permissions.
const SELF = { surface: "assistant-only", reason: "Acts for the calling conversation (its background agents, wake-ups and permissions); a terminal has none." };
// Its memory is its own conversations with this person, read through its tool loop.
const MEMORY = { surface: "assistant-only", reason: "The Assistant's memory of its own conversations, searched in its tool loop for the session's person; a person reads them in the Assistant app." };
const OWN = { surface: "cli-only", reason: "A terminal can't show the card that asks the person. The Assistant calls the same AiAgentRpc method, which asks them each time in its own window; a person's own terminal runs these." };

export const AGENT_CLI = defineCliGroup({
  namespace: "agent",
  description: "Background agents, wake-up triggers and your permissions",
  docs: "agent.automation",
  commands: {
    // Permission profiles and each thread's profile and run mode, the person's to set.
    "profiles list": { ...OWN, description: "List profiles; * marks the one new threads use", risk: "read" },
    "profiles show": { ...OWN, description: "Print one profile as JSON", risk: "read", args: ["id"], noJson: true },
    "profiles save": { ...OWN, description: "Create or replace one of your profiles from a JSON file (development images; elsewhere in Settings)", risk: "local-write", args: [{ name: "file", path: "read" }] },
    "profiles duplicate": { ...OWN, description: "Copy a profile to edit it", risk: "local-write", args: ["id"],
      options: [{ flag: "--new-id <newId>", description: "Id of the copy" }, { flag: "--name <name>", description: "Name of the copy" }] },
    "profiles remove": { ...OWN, description: "Delete one of your profiles; threads keep their copies (development images; elsewhere in Settings)", risk: "destructive", args: ["id"] },
    "profiles set-default": { ...OWN, description: "Use this profile for new threads (development images; elsewhere in Settings)", risk: "local-write", args: ["id"] },
    "thread show": { ...OWN, description: "Show the thread's profile, mode, and whether its profile has changed", risk: "read", args: ["threadId"] },
    "thread set-profile": { ...OWN, description: "Give the thread a fresh copy of a profile (development images; elsewhere in the conversation)", risk: "local-write", args: ["threadId", "profileId"] },
    "thread set-mode": { ...OWN, description: "assisted, auto or locked (outside development images only locked; the others are chosen in the conversation)", risk: "local-write", args: ["threadId", "mode"] },
    spawn: { allowance: asksAgain("starts or steers another agent that acts by itself"), ...SELF, risk: "local-write", effect: { effect: "change" },
      description: "Hand work to a background agent; it reports back when done",
      intents: ["in the background", "take care of", "work on this", "research", "organise", "tidy up", "clean up", "go through"],
      args: z.object({
        task: z.string().min(1).describe("What to do and what to report, self-contained"),
        name: z.string().optional(),
        model: z.string().optional(),
        thinkingLevel: level.optional(),
        mode: mode.optional(),
        narrow: z.record(z.any()).optional().describe("Narrower permissions for it"),
      }),
      positional: ["task"],
      examples: [{ cmd: "agent spawn", args: { task: "Summarise my unread mail and draft short replies; report the drafts" } }],
      to: (a) => ({ tool: "spawn_agent", args: a }),
    },
    "subagents list": { risk: "read", effect: { effect: "read" }, description: "Your background agents with status and progress", intents: ["how is the background task", "what are you working on"], args: z.object({ includeClosed: z.boolean().optional() }), cliOptions: [{ flag: "--thread <threadId>", description: "Only those under this conversation" }, { flag: "--open", description: "Hide closed ones" }],
      to: (a) => ({ tool: "list_agents", args: a }) },
    "subagents message": { allowance: asksAgain("starts or steers another agent that acts by itself"), ...SELF, risk: "local-write", effect: { effect: "change" }, description: "Send a background agent a message", examples: [{ cmd: "agent subagents message a1 \"Skip the archive folder\"" }], args: z.object({ agentId: id, text: z.string().min(1) }), positional: ["agentId", "text"], to: (a) => ({ tool: "send_message", args: a }) },
    "subagents followup": { allowance: asksAgain("starts or steers another agent that acts by itself"), ...SELF, risk: "local-write", effect: { effect: "change" }, description: "Give an idle background agent more work", examples: [{ cmd: "agent subagents followup a1 \"Now draft replies to the two urgent ones\"" }], args: z.object({ agentId: id, text: z.string().min(1) }), positional: ["agentId", "text"], to: (a) => ({ tool: "followup_task", args: a }) },
    "subagents wait": { ...SELF, risk: "read", effect: { effect: "read" }, description: "Wait for the next result, question or failure", args: z.object({ agentIds: z.array(z.string()).optional(), timeoutSeconds: z.number().optional() }), to: (a) => ({ tool: "wait_agents", args: a }) },
    "subagents interrupt": { allowance: asksAgain("starts or steers another agent that acts by itself"), ...SELF, risk: "local-write", effect: { effect: "change" }, description: "Stop a background agent's current step, optionally redirect it", examples: [{ cmd: "agent subagents interrupt a1 \"Stop and only list the files\"" }], args: z.object({ agentId: id, text: z.string().optional() }), positional: ["agentId", "text"], to: (a) => ({ tool: "interrupt_agent", args: a }) },
    "subagents stop": { allowance: asksAgain("starts or steers another agent that acts by itself"), risk: "local-write", effect: { effect: "change" }, description: "Stop a background agent (resumable)", examples: [{ cmd: "agent subagents stop a1" }], args: z.object({ agentId: id }), positional: ["agentId"], to: (a) => ({ tool: "stop_agent", args: a }) },
    "subagents resume": { allowance: asksAgain("starts or steers another agent that acts by itself"), risk: "local-write", effect: { effect: "change" }, description: "Resume a stopped background agent", examples: [{ cmd: "agent subagents resume a1" }], args: z.object({ agentId: id, text: z.string().optional() }), positional: ["agentId", "text"], rest: "text", to: (a) => ({ tool: "resume_agent", args: a }) },
    "subagents close": { allowance: asksAgain("starts or steers another agent that acts by itself"), risk: "local-write", effect: { effect: "change" }, description: "Close a background agent you no longer need", examples: [{ cmd: "agent subagents close a1" }], args: z.object({ agentId: id }), positional: ["agentId"], to: (a) => ({ tool: "close_agent", args: a }) },
    "subagents update": { allowance: asksAgain("starts or steers another agent that acts by itself"), ...SELF, risk: "local-write", effect: { effect: "change" },
      description: "Change a background agent's model, thinking level or scope",
      examples: [{ args: { agentId: "a1", thinkingLevel: "high" } }],
      args: z.object({ agentId: id, model: z.string().optional(), thinkingLevel: level.optional(), mode: mode.optional(), narrow: z.record(z.any()).optional() }),
      positional: ["agentId"],
      to: (a) => ({ tool: "update_agent", args: a }),
    },
    report: { allowance: asksAgain("starts or steers another agent that acts by itself"), ...SELF, risk: "local-write", effect: { effect: "change" },
      description: "Background agents only: report progress, a message or a question to your parent",
      examples: [{ args: { type: "progress", text: "Sorted 120 of 300 files", percent: 40 } }],
      args: z.object({ type: z.enum(["progress", "message", "question"]), text: z.string().min(1), percent: z.number().optional(), urgent: z.boolean().optional() }),
      to: (a) => ({ tool: "report_to_parent", args: a }),
    },
    // A gap: os-cfg can list and cancel triggers but not create one; a wake-up belongs to a conversation.
    "triggers create": { allowance: asksAgain("starts or steers another agent that acts by itself"), ...SELF, reason: "A wake-up runs an instruction in the conversation that set it; os-cfg has no way to create one yet (it lists and cancels them).", risk: "local-write", effect: { effect: "change" },
      // 2026-12-10 s04b: "start a ten minute timer on my desktop clock" chose the clock widget ("That
      // clock was already there") over this, whose words said nothing of a timer.
      // 2026-12-10 s05: a reminder at a day and time is calendar remind (a desktop notification).
      description: "Start a timer or alarm (counts down in the panel clock), or wake yourself later",
      intents: ["remind me in 10 minutes", "remind me in an hour", "in minutes", "every day", "every morning", "alarm", "set an alarm", "wake me up at", "timer", "start a timer", "timer on the clock", "countdown", "when the file changes", "later today"],
      args: z.object({
        type: z.enum(["schedule", "file", "process", "event", "monitor"]),
        instruction: z.string().min(1).describe("What to do when it fires"),
        label: z.string().max(60).optional().describe("A timer or reminder's name in the person's words (\"10 minute timer\"); shown with its countdown in the panel clock"),
        atISO: z.string().optional(), inSeconds: z.number().optional(), repeatEveryMsec: z.number().optional(),
        path: z.string().optional(), fileEvent: z.enum(["change", "rename", "any"]).optional(),
        pid: z.number().optional(), commandMatch: z.string().optional(),
        eventName: z.string().optional(), matchField: z.string().optional(), matchValue: z.string().optional(),
        source: z.enum(["command", "file", "journal"]).optional(), command: z.string().optional(), unit: z.string().optional(), userUnit: z.boolean().optional(),
        pattern: z.string().optional(), caseSensitive: z.boolean().optional(), rateLimitMsec: z.number().optional(), timeoutMsec: z.number().optional(),
        targetThreadId: z.string().optional().describe("Left out: this conversation. \"new\": a new one each time. No other can be named"),
      }),
      examples: [{ args: { type: "schedule", inSeconds: 600, label: "10 minute timer", instruction: "Tell the user their 10 minute timer is done" } }],
      docs: "agent.automation",
      paths: { path: "read" }, // a file watch: the file it watches
      to: (a) => ({ tool: "manage_triggers", args: { action: "create", ...a } }),
    },
    "triggers list": { risk: "read", effect: { effect: "read" }, description: "Your wake-up triggers", to: () => ({ tool: "manage_triggers", args: { action: "list" } }) },
    "triggers cancel": { allowance: asksAgain("starts or steers another agent that acts by itself"), risk: "local-write", effect: { effect: "change" }, intents: ["stop the timer", "cancel the alarm", "cancel my reminder"], description: "Cancel a trigger", examples: [{ cmd: "agent triggers cancel t7" }], args: z.object({ triggerId: z.string().min(1) }), positional: ["triggerId"], to: (a) => ({ tool: "manage_triggers", args: { action: "cancel", triggerId: a.triggerId } }) },
    "permissions status": { ...SELF, risk: "read", effect: { effect: "read" }, description: "Your permissions here: profile, run mode, writable folders, network", to: () => ({ tool: "permissions_status", args: {} }) },
    "permissions check": { ...SELF, risk: "read", effect: { effect: "read" },
      description: "Dry-run a planned call through the permission checks (with no call: what you may do here)",
      examples: [{ args: { tool: "os", args: { cmd: "calendar delete e42" } } }],
      args: z.object({ tool: z.string().min(1).optional().describe("Tool name, or os for a command"), args: z.record(z.any()).optional() }),
      // Called with nothing to check (the prompt's old "check, then request" made the model do so
      // three times in one Studio turn, 2026-12-11 default VM): the permissions themselves.
      to: (a) => (a.tool ? { tool: "check_permission", args: a } : { tool: "permissions_status", args: {} }),
    },
    "permissions request": { allowance: asksAgain("widens what the Assistant may do"), ...SELF, risk: "local-write", effect: { effect: "change" },
      description: "Ask once, up front, for the actions a multi-step task will need",
      examples: [{ args: { reason: "Tidy Downloads into folders", items: [{ tool: "os", args: { cmd: "shell run", args: { command: "mkdir -p ~/Downloads/Archives" } }, why: "make the target folder" }] } },
        { args: { reason: "Make the launch video", resources: [{ kind: "studio.document", id: "app-launch" }] } }],
      args: z.object({
        reason: z.string().min(1),
        items: z.array(z.object({ tool: z.string(), args: z.record(z.any()), why: z.string() })).optional(),
        // Things this task creates and then changes many times: one approval for all their changes.
        resources: z.array(z.object({ kind: z.string(), id: z.string() })).optional(),
        lifetime: z.any().optional(),
      }).refine((a) => (a.items?.length ?? 0) + (a.resources?.length ?? 0) > 0, { message: "list the actions (items) or the things this task creates (resources)" }),
      docs: "agent.permissions",
      to: (a) => ({ tool: "request_permissions", args: a }),
    },
    "permissions sandbox": { allowance: asksAgain("widens what the Assistant may do"), ...SELF, risk: "local-write", effect: { effect: "change" },
      description: "Ask for one sandbox escalation: write or read a path, or reach a host",
      examples: [{ args: { kind: "host", target: "api.github.com", reason: "Read the project's releases" } }],
      args: z.object({ kind: z.enum(["write", "read", "host"]), target: z.string().min(1), reason: z.string().min(1) }),
      to: (a) => ({ tool: "request_sandbox_access", args: a }),
    },
  },
});

export const WEB_CLI = defineCliGroup({
  namespace: "web",
  // os-cfg's earlier home for web search (`os-cfg agent web search`) still works.
  cliAliases: ["agent web"],
  description: "Search the web and read pages",
  commands: {
    status: { surface: "cli-only", reason: "Checks the SearXNG setup for the person who runs it; the Assistant just searches.",
      description: "Show whether web search is on, which SearXNG instance it uses and whether it answers", risk: "read",
      options: [{ flag: "--no-probe", description: "Skip the test query" }] },
    search: { risk: "read", effect: { effect: "read" },
      description: "Search the web; results are untrusted",
      // The weather is WeatherRpc.forecast (each day's sky, temperatures, rain), not a search.
      intents: ["look up", "google", "news", "latest", "search online"],
      args: z.object({ query: z.string().min(1), count: z.number().int().positive().optional(), language: z.string().optional(), timeRange: z.enum(["day", "week", "month", "year"]).optional(), categories: z.string().optional() }),
      positional: ["query"], rest: "query",
      flags: { categories: "--category <category>" },
      examples: [{ cmd: "web search train strike Chennai today" }],
      to: (a) => ({ tool: "web_search", args: a }),
    },
    fetch: { risk: "read", effect: { effect: (a) => (a?.mode === "download" ? "change" : "read") },
      description: "Read a page or PDF as text, or download a file",
      intents: ["open this link", "read this page", "download the file from"],
      examples: [{ cmd: "web fetch https://example.org/manual.pdf" }],
      args: z.object({ url: z.string().url(), mode: z.enum(["text", "download"]).optional(), maxChars: z.number().int().positive().optional() }),
      positional: ["url"],
      flags: { maxChars: "--max-chars <n>" },
      to: (a) => ({ tool: "web_fetch", args: a }),
    },
  },
});

export const MEMORY_CLI = defineCliGroup({
  namespace: "memory",
  description: "Your earlier conversations with the user",
  commands: {
    search: { ...MEMORY, risk: "read", effect: { effect: "read" },
      description: "Search earlier conversations by meaning and words",
      intents: ["did we talk about", "remember when", "last time", "i told you", "earlier conversation"],
      args: z.object({ query: z.string().min(1), limit: z.number().int().positive().optional() }),
      positional: ["query"],
      examples: [{ cmd: "memory search dentist appointment" }],
      to: (a) => ({ tool: "search_memory", args: a }),
    },
    read: { ...MEMORY, risk: "read", effect: { effect: "read" },
      description: "Read messages around one found message",
      examples: [{ args: { conversation: "c-2026-11-30-3", message: 14, before: 3, after: 3 } }],
      args: z.object({ conversation: z.string().min(1), message: z.number().int(), before: z.number().int().optional(), after: z.number().int().optional() }),
      to: (a) => ({ tool: "read_conversation", args: a }),
    },
    "thread-search": { ...MEMORY, risk: "read", effect: { effect: "read" },
      description: "Search this conversation's older, summarised messages",
      examples: [{ cmd: "memory thread-search flight booking" }],
      args: z.object({ query: z.string().min(1) }),
      positional: ["query"],
      to: (a) => ({ tool: "search_conversation_history", args: a }),
    },
  },
});
