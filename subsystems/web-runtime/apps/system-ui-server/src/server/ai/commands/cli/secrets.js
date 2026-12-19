// The keyring and website logins (by name; a value never reaches the model) and
// commands as administrator: the Assistant's own, defined once with the rest (CliGroup.js). Neither
// is on os-cfg, so no new terminal path goes around the keyring's or polkit's own gates.
import { z } from "zod";
import { defineCliGroup, asksAgain } from "./CliGroup.js";

const SECRET = { surface: "assistant-only", reason: "Uses a secret by name inside the Assistant's own terminal jobs and pages, never seeing it; a person uses Wallet or the keyring prompt, whose gates stay theirs." };
const ROOT = { surface: "assistant-only", reason: "The Assistant's own way to run as root, asking for the administrator password each time; a person in a terminal elevates through the OS's own polkit prompt." };

export const SECRETS_CLI = defineCliGroup({
  namespace: "secrets",
  description: "The user's keyring and website logins (names only; values never shown to you)",
  docs: "agent.web-accounts",
  commands: {
    list: { ...SECRET, risk: "read", effect: { effect: "read" }, description: "List account metadata. Use currentSite for this site. For sign-in use secrets fill directly.", intents: ["which website accounts do I have", "my website logins", "what accounts do I have on websites", "my saved passwords", "which sites am I signed up on"], args: z.object({ currentSite: z.boolean().optional() }), to: (a) => ({ tool: "secret_list", args: a.currentSite ? { current_site: true } : {} }) },
    type: { ...SECRET, risk: "destructive", effect: { effect: "destructive" }, description: "Type a secret into a waiting terminal prompt", examples: [{ args: { jobId: "j3", name: "github-token", enter: true } }], args: z.object({ jobId: z.string().min(1), name: z.string().min(1), keyring: z.string().optional(), enter: z.boolean().optional() }), to: (a) => ({ tool: "secret_type", args: { job_id: a.jobId, name: a.name, keyring: a.keyring, enter: a.enter } }) },
    generate: { allowance: asksAgain("handles passwords"), ...SECRET, risk: "local-write", effect: { effect: "change" }, description: "Create and store a strong password (with site: a website login)", intents: ["create a password", "strong password", "make me an account with a new password", "sign up with a password"], examples: [{ cmd: "secrets generate wifi-guest --length 20" }, { args: { name: "Example shop account", site: "https://shop.example/signup", username: "asha@example.org" } }], args: z.object({ name: z.string().min(1), length: z.number().int().optional(), symbols: z.boolean().optional(), keyring: z.string().optional(), site: z.string().optional(), username: z.string().optional() }), positional: ["name"], to: (a) => ({ tool: "secret_generate", args: a }) },
    // A saved website password into the Browser page's password field(s), by name;
    // only on its own site, the person approving each fill. The value never reaches the model.
    fill: { allowance: asksAgain("handles passwords"), ...SECRET, risk: "local-write", effect: { effect: "change" }, description: "Use saved password directly in Browser. Ask which of several. Never guess from page text.", intents: ["use saved password", "fill my login", "sign me in", "fill in the password", "log me in with my saved password", "sign in with my saved login", "type my password", "paste my password from the clipboard", "use the password I gave you"], examples: [{ args: { name: "Example shop account" } }, { args: { name: "clipboard" } }], args: z.object({ name: z.string().min(1).optional(), tabId: z.string().optional(), field: z.string().optional(), keyring: z.string().optional() }), positional: ["name"], to: (a) => ({ tool: "secret_fill", args: { name: a.name, tab_id: a.tabId, field: a.field, keyring: a.keyring } }) },
    // The person's own password (a typed-... reference from their message, or the
    // clipboard) saved to Wallet as a website login, when they say yes to keeping it.
    keep: { allowance: asksAgain("handles passwords"), ...SECRET, risk: "local-write", effect: { effect: "change" }, description: "Save the person's typed (typed-...) or clipboard password to Wallet for a site", intents: ["save my password to the wallet", "keep that password", "remember this password"], examples: [{ args: { ref: "typed-1a2b3c4d", name: "Example shop account", site: "https://shop.example/login", username: "asha@example.org" } }], args: z.object({ ref: z.string().min(1), name: z.string().min(1), site: z.string().optional(), username: z.string().optional(), keyring: z.string().optional() }), positional: ["ref"], to: (a) => ({ tool: "secret_generate", args: { name: a.name, from: a.ref, site: a.site, username: a.username, keyring: a.keyring } }) },
    show: { ...SECRET, risk: "read", effect: { effect: "read" }, description: "Show the person a saved password in Wallet, unseen by you", intents: ["show me my password", "what's my password", "read me my password", "tell me my password", "see the password"], examples: [{ cmd: "secrets show \"Example shop account\"" }], args: z.object({ name: z.string().min(1), keyring: z.string().optional() }), positional: ["name"], to: (a) => ({ tool: "secret_show", args: a }) },
  },
});

export const ADMIN_CLI = defineCliGroup({
  namespace: "admin",
  description: "Commands as administrator (asks for the password)",
  docs: "agent.permissions",
  commands: {
    run: { ...ROOT, effect: { effect: "destructive" },
      description: "Run a command or short script as root",
      intents: ["as root", "sudo", "administrator"],
      examples: [{ args: { reason: "Restarts the printing service. Print jobs that are running stop and can be sent again.", argv: ["systemctl", "restart", "cups"] } }],
      args: z.object({ reason: z.string().min(1).describe("Shown to the person before it runs: in plain words and their language, what changes and whether it can be undone"), argv: z.array(z.string()).optional(), script: z.string().optional(), cwd: z.string().optional(), timeoutSeconds: z.number().optional() })
        .refine((a) => Boolean(a.argv?.length) !== Boolean(a.script), "Give argv or script, not both"),
      risk: "privileged",
      to: (a) => ({ tool: "run_privileged", args: a }),
    },
  },
});

