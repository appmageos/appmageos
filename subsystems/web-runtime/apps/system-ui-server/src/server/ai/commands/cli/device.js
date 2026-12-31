// The person's phone and other MageLink devices (first slice of the generic
// `device` pack). Commands come from the capability manifest (devices/connector/ConnectedDevices.js):
// `status` always, and one command per capability that works today. What a phone cannot do yet is
// in status's notYet list, so the Assistant says so instead of guessing. One definition for os-cfg and
// the Assistant's `os` tool (CliGroup.js).
import { z } from "zod";
import { defineCliGroup } from "./CliGroup.js";
import { DEVICE_CAPABILITIES } from "../../../devices/connector/ConnectedDevices.js";

const text = (what) => z.object({ text: z.string().min(1).describe(what), title: z.string().optional(), urgent: z.boolean().optional() });

const BY_COMMAND = {
  send: { risk: "outward", sameAction: { "ConnectedDevicesRpc.send": "Reaches only the person's own devices, as notifications do; the command says outward so that help shows the text leaves this computer." }, effect: { effect: "outward", target: () => "device:own" }, description: "Send a message to my phone or browser (AppMage Link); the result says if it arrived", intents: ["send this to my phone", "put a note on my phone", "ping my phone"],
    examples: [{ cmd: "device send \"Buy milk on the way home\"" }], args: text("What to show"), positional: ["text"],
    to: (a) => ({ rpc: "ConnectedDevicesRpc.send", params: a }) },
  // The answer comes back to the conversation that asked (ConnectedDevicesRpc.send's threadId).
  ask: { surface: "assistant-only", reason: "The answer comes back to the conversation that asked; a terminal has none to receive it (os-cfg device send sends a note).",
    risk: "outward", sameAction: { "ConnectedDevicesRpc.send": "Reaches only the person's own devices, as notifications do; the command says outward so that help shows the text leaves this computer." }, effect: { effect: "outward", target: () => "device:own" }, description: "Ask me a question on my phone; the answer comes back to this conversation", intents: ["ask me on my phone", "ask me on my phone whether", "check with me on my phone"],
    examples: [{ cmd: "device ask \"Shall I book the 9:40 train?\"" }], args: text("The question"), positional: ["text"],
    to: (a) => ({ rpc: "ConnectedDevicesRpc.send", params: { ...a, ask: true } }) },
};

const commands = {
  status: { risk: "read", effect: { effect: "read" }, description: "My phone: online, last seen, battery when reported; what it can and cannot do yet; last sends", intents: ["check my phone", "is my phone online", "is my phone connected", "my phone's battery", "my phone's clipboard", "what can you do with my phone", "ring my phone", "did my phone get it"],
    args: z.object({ fresh: z.boolean().optional() }), to: (a) => ({ rpc: "ConnectedDevicesRpc.status", params: a }) },
};
for (const cap of DEVICE_CAPABILITIES) if (cap.now && cap.command && BY_COMMAND[cap.command]) commands[cap.command] = BY_COMMAND[cap.command];

export const DEVICE_CLI = defineCliGroup({
  namespace: "device",
  description: "My phone and browsers on my AppMage Account (AppMage Link): status, send a message, ask a question; what they cannot do yet",
  commands,
});
