// `voip`: the OS's own phone line (VoipRpc), one definition for os-cfg and the Assistant's `os` tool
// (CliGroup.js). Calls are controlled by id (voip calls lists them). `voip call` is the Assistant's
// own call: it speaks on the line and pursues an objective, so it lives in the thread that placed it.
import { z } from "zod";
import { defineCliGroup, defined, num, asksAgain } from "./CliGroup.js";

const callId = { callId: "The call's id (voip calls)" };
const OWN_CALLS = "The Assistant's own calls (phone_call): it speaks on the line for this thread and pursues each brief; from a terminal, voip agent dial starts an agent-owned call.";
// A call brief's optional fields (voip/CallBrief.js); target and objective are given per command.
const BRIEF = {
  successCriteria: z.array(z.string()).max(8).optional().describe("What counts as done"),
  mayAgree: z.array(z.string()).max(8).optional().describe("What the Assistant may agree to for the person"),
  share: z.array(z.object({ field: z.enum(["name", "callbackNumber", "dateOfBirth", "address", "email", "fact"]), label: z.string().optional(), value: z.string().min(1) })).max(10).optional()
    .describe("The only details it may say about the person (never payment data, ID numbers or codes)"),
  mustNot: z.array(z.string()).max(8).optional(),
  ifVoicemail: z.enum(["leave-message", "hang-up"]).optional(),
  voicemailMessage: z.string().max(300).optional(),
  maxDurationSec: z.number().int().min(30).max(1800).optional(),
  retry: z.object({ attempts: z.number().int().min(0).max(3), spacingMin: z.number().int().min(1).max(120).optional() }).optional(),
  consult: z.enum(["ask", "decide-within-limits", "never"]).optional(),
};
const byId = (description, rpc, risk) => ({ description, risk, allowance: asksAgain("acts in a phone call with another person"), noJson: true, args: ["callId"], argDescriptions: callId, rpc, params: (a) => ({ callId: a.callId }) });

export const VOIP_CLI = defineCliGroup({
  namespace: "voip",
  rpcClass: "VoipRpc",
  description: "Inspect and control the canonical AppMageOS VoIP service",
  docs: "agent.data",
  reference: "summary",
  subgroups: { agent: "Control agent-owned VoIP sessions", plan: "The Assistant's call plans" },
  samples: { target: "+15550100", callId: "3f1c2a7e-0000-4000-8000-000000000001", digits: "1#", account: "acc_sip_1", agent: "default", answer: "Accept Wednesday" },
  commands: {
    status: { description: "Daemon, control-bus, network, account and call status", risk: "read", noJson: true, rpc: "getServiceStatus", params: () => ({}) },
    accounts: { description: "SIP account registration states (credentials are never returned)", risk: "read", noJson: true, rpc: "listAccounts", params: () => ({}) },
    calls: { quick: true, description: "Current calls and their ids", risk: "read", private: "calls", noJson: true, rpc: "listCalls", params: () => ({}) },
    history: { intents: ["who called me", "my missed calls", "recent calls"], description: "Local call history, newest first", risk: "read", private: "calls", noJson: true, options: [{ flag: "-l, --limit <n>", description: "Maximum calls", default: "100", type: "number" },
      { flag: "-s, --search <text>", description: "Part of a name or number" }, { flag: "--missed", description: "Only missed calls" }],
      rpc: "getHistory", params: (a) => defined({ limit: num(a.limit) ?? 100, search: a.search, missed: a.missed ? true : undefined }) },
    dial: {
      description: "Place a call the person talks on (the Assistant's own call is voip call)", risk: "outward", noJson: true, args: ["target"],
      options: [{ flag: "-a, --account <id>", description: "Online Account ID" }], rpc: "dial", params: (a) => defined({ target: a.target, accountId: a.account }),
    },
    answer: { ...byId("Answer a ringing call", "answer", "outward"), intents: ["answer the call", "pick up the phone"] },
    reject: byId("Reject a ringing call", "reject", "outward"),
    hangup: { ...byId("Hang up a call by its id", "hangup", "local-write"), quick: true, intents: ["hang up", "end the call", "end this call"] },
    hold: byId("Put a call on hold", "hold", "local-write"),
    resume: byId("Resume a held call", "resume", "outward"),
    dtmf: { description: "Send DTMF digits on a call", risk: "outward", noJson: true, args: ["callId", "digits"], argDescriptions: callId,
      rpc: "sendDtmf", params: (a) => ({ callId: a.callId, digits: a.digits }) },
    transfer: { description: "Blind-transfer a call to another number", risk: "outward", noJson: true, args: ["callId", "target"], argDescriptions: callId,
      rpc: "transfer", params: (a) => ({ callId: a.callId, target: a.target }) },
    "agent dial": {
      description: "Place a call an agent owns (needs an account authorized for that agent)", risk: "outward", noJson: true, args: ["target"],
      options: [{ flag: "--agent <id>", description: "Agent ID", required: true }, { flag: "-a, --account <id>", description: "Online Account ID authorized for this agent", required: true }],
      rpc: "agentDial", params: (a) => ({ target: a.target, accountId: a.account, agentId: a.agent }),
    },
    "agent attach": { allowance: asksAgain("acts in a phone call with another person"),
      description: "Hand a call to an agent (--assist keeps the person's audio)", risk: "outward", noJson: true, args: ["callId"], argDescriptions: callId,
      options: [{ flag: "--agent <id>", description: "Agent ID", default: "default" }, { flag: "--assist", description: "Keep human audio active" }],
      rpc: "attachAgent", params: (a) => ({ callId: a.callId, agentId: a.agent || "default", mode: a.assist ? "assist" : "agent" }),
    },
    "agent detach": byId("Take a call back from its agent", "detachAgent", "outward"),
    reply: { allowance: asksAgain("acts in a phone call with another person"), description: "Answer the Assistant's question during its call (call consult)", risk: "local-write", noJson: true, args: ["callId", "answer"], argDescriptions: { ...callId, answer: "Your answer, passed to the call agent" },
      rpc: "answerConsult", params: (a) => ({ callId: a.callId, answer: a.answer }) },
    // The Assistant's own calls: it talks and pursues each brief's objective (phone_call), for this
    // thread. One approval card per plan, also in Auto (Assistant phone calls design §4.1).
    call: {
      description: "Place one call that pursues an objective (one approval card)", risk: "outward", effect: "outward", quick: true,
      surface: "assistant-only", reason: OWN_CALLS,
      intents: ["call", "phone", "ring", "phone my mother", "make a phone call", "call the clinic"],
      examples: [{ args: { target: "+15550100", intent: "Move Tuesday's 10am appointment to Thursday morning", mayAgree: ["Thursday 09:00-12:00"], share: [{ field: "name", value: "Sam" }] } }],
      args: z.object({ target: z.string().min(1).describe("Number or SIP address (look a contact up first: contacts named)"), intent: z.string().min(1).describe("The call's objective"), accountId: z.string().optional(), ...BRIEF }),
      positional: ["target"],
      to: ({ target, intent, accountId, ...brief }) => ({ tool: "phone_call", args: defined({ action: "dial", target, intent, accountId, brief }) }),
    },
    plan: {
      description: "Place several calls one after another, each with its own brief (one approval card)", risk: "outward", effect: "outward",
      surface: "assistant-only", reason: OWN_CALLS,
      intents: ["call them all", "call the clinic then the pharmacy", "make these calls"],
      examples: [{ args: { calls: [{ target: "+15550101", objective: "Book a check-up on Tuesday morning", mayAgree: ["Tuesday 09:00-12:00"] }, { target: "+15550102", objective: "Ask whether my refill is ready" }] } }],
      args: z.object({ calls: z.array(z.object({ target: z.string().min(1), objective: z.string().min(1), ...BRIEF })).min(1).max(5).describe("One brief per call, in order"), accountId: z.string().optional() }),
      to: (a) => ({ tool: "phone_call", args: defined({ action: "plan", calls: a.calls, accountId: a.accountId }) }),
    },
    replan: {
      description: "Change the calls of a running plan not yet made (wider is asked again)", risk: "outward", effect: "outward",
      surface: "assistant-only", reason: OWN_CALLS,
      examples: [{ args: { planId: "plan-1", calls: [{ id: "brief-2", target: "+15550102", objective: "Ask whether my refill is ready" }] } }],
      args: z.object({ planId: z.string().min(1), calls: z.array(z.object({ id: z.string().optional().describe("Keep the id of a call you change"), target: z.string().min(1), objective: z.string().min(1), ...BRIEF })).max(5) }),
      to: (a) => ({ tool: "phone_call", args: { action: "replan", planId: a.planId, calls: a.calls } }),
    },
    "plan stop": { allowance: asksAgain("acts in a phone call with another person"),
      description: "Stop a call plan: no further calls", risk: "local-write", effect: "change", surface: "assistant-only", reason: OWN_CALLS, examples: [{ cmd: "voip plan stop plan-1" }],
      args: z.object({ planId: z.string().min(1) }), positional: ["planId"],
      to: (a) => ({ tool: "phone_call", args: { action: "plan-stop", planId: a.planId } }),
    },
    "plan status": {
      description: "Where a call plan is: each call's status", risk: "read", effect: "read", surface: "assistant-only", reason: OWN_CALLS, examples: [{ cmd: "voip plan status plan-1" }],
      args: z.object({ planId: z.string().min(1) }), positional: ["planId"],
      to: (a) => ({ tool: "phone_call", args: { action: "plan-status", planId: a.planId } }),
    },
  },
});

// `call`: the call agent's own call, run from its voip-<callId> thread (the phone profile grants
// only these). The call's id comes from the thread, so none is given; they never ask for approval
// mid-call, since the other party would hear the request (Assistant phone calls design, defects 1
// and 2). From a terminal, voip hangup / voip dtmf act on a call by its id.
const IN_CALL = "Acts on the Assistant's own call from that call's voip-<callId> thread, which supplies the call; from a terminal, voip hangup and voip dtmf take a call id.";
const inCall = (description, extra) => ({ description, surface: "assistant-only", reason: IN_CALL, allowance: asksAgain("acts in a phone call with another person"), ...extra });

export const CALL_CLI = defineCliGroup({
  namespace: "call",
  description: "This phone call (the Assistant's own call agent)",
  docs: "agent.data",
  commands: {
    hangup: inCall("Hang up once the call's objective is resolved", {
      effect: "outward", quick: true, examples: [{ cmd: "call hangup" }], args: z.object({}),
      to: () => ({ tool: "phone_call", args: { action: "hangup" } }),
    }),
    digits: inCall("Send keypad digits on this call (phone menus)", {
      effect: "outward", quick: true, examples: [{ cmd: "call digits 1" }],
      args: z.object({ digits: z.string().regex(/^[0-9A-D*#]+$/iu).describe("Keypad digits: 0-9, *, #") }), positional: ["digits"],
      to: (a) => ({ tool: "phone_call", args: { action: "dtmf", digits: a.digits } }),
    }),
    wait: inCall("Stay silent on hold or in a menu until a phrase, speech or the timeout", {
      effect: "change", quick: true, examples: [{ cmd: "call wait" }, { cmd: 'call wait --phrase "thank you for holding" --max-sec 600' }],
      args: z.object({ phrase: z.string().min(1).optional().describe("Stop waiting when this is heard"), maxSec: z.number().int().min(5).max(1200).optional().describe("Longest wait in seconds (default 120)") }),
      to: (a) => ({ tool: "phone_call", args: defined({ action: "wait", phrase: a.phrase, maxSec: a.maxSec }) }),
    }),
    handoff: inCall("Ask the person to take this call, saying why", {
      effect: "change", quick: true, examples: [{ cmd: 'call handoff --reason "They insist on speaking to you"' }],
      args: z.object({ reason: z.string().min(1).describe("Why the person should take the call") }),
      to: (a) => ({ tool: "phone_call", args: { action: "handoff", reason: a.reason } }),
    }),
    report: inCall("Report this call's outcome before you hang up (status, summary, facts)", {
      effect: "change", quick: true, examples: [{ args: { status: "achieved", summary: "Booked for Tuesday 10:30.", facts: [{ label: "Appointment", value: "Tue 10:30" }] } }],
      args: z.object({
        status: z.enum(["achieved", "partial", "not-achieved", "voicemail-left", "refused"]), summary: z.string().min(1).max(400),
        facts: z.array(z.object({ label: z.string(), value: z.string() })).max(12).optional(), commitments: z.array(z.string()).max(6).optional(), followUps: z.array(z.string()).max(6).optional(),
      }),
      to: (a) => ({ tool: "phone_call", args: defined({ action: "report", status: a.status, summary: a.summary, facts: a.facts, commitments: a.commitments, followUps: a.followUps }) }),
    }),
    consult: inCall("Ask the person a question mid-call; the answer comes back to you", {
      effect: "change", quick: true, examples: [{ cmd: 'call consult --question "They offer Wednesday 9:30 instead. Accept?" --options "Accept,Decline"' }],
      args: z.object({ question: z.string().min(1).describe("The question for the person"), options: z.array(z.string()).max(3).optional().describe("Up to 3 answers the person can tap") }),
      to: (a) => ({ tool: "phone_call", args: defined({ action: "consult", question: a.question, options: a.options }) }),
    }),
  },
});
