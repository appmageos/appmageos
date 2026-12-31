// The person's AppMage Account on this computer (Settings › Online Accounts). Signing in
// opens the portal in the browser; the person signs in and allows it there themselves (the
// Assistant can open that page, never fill it in or press Allow). No method returns a token.
//
// Several logins (account model 2026-12-07): a person may add more than one AppMage login. On a
// joined computer only a login from the computer's own account may join, release or remove it; a
// login from another account is personal only (store, sync and AI, billed to that account).
//
// Machine-level changes (joining this computer, its joining key, releasing it, leaving the account
// on sign-out, who may remote-login to it) need an administrator of this computer: an elevation
// token with the account.machine scope, then Root1's org.appmage.account.manage-machine
// (helpers/machine-account-admin.js). Personal sign-in needs no administrator.
import { BaseRpc, rpcMethod, z } from "../../../../user-session-server/src/runtime-kit/index.js";
import { signInOrigin } from "../helpers/account-sign-in-page.js";
import { ADMIN_REQUIRED, ADMIN_REQUIRED_MESSAGE, MACHINE_ACCOUNT_SCOPE, isComputerAdministrator, machineAdminApproval, requireMachineAdmin, rootAuthorizesMachineChange } from "../helpers/machine-account-admin.js";

// Remote login ids as the portal accepts them (OSPortal account/remote-login.js; AppMageAccountService).
const REMOTE_LOGIN_ID_RE = /^(joined|account-admin|member:[A-Za-z0-9_.@-]{1,64})$/u;

export default class AppMageAccountRpc extends BaseRpc {
  service() {
    return this.appServer.getService("AppMageAccountService");
  }

  async guard(callback, action = "call") {
    try {
      return await callback();
    } catch (error) {
      // Refusals go back as { ok: false } for Settings and the Assistant to show; never silently:
      // each one is logged with its code (ACCOUNT-leave 2026-12-08: a leave left no trace at all).
      const level = error.code && error.code !== "ACCOUNT_FAILED" ? "info" : "warn";
      this.log?.[level]?.(`AppMage Account ${action} refused (${error.code || "ACCOUNT_FAILED"}): ${error.message}`);
      return { ok: false, code: error.code || "ACCOUNT_FAILED", error: error.message,
        ...(error.code === ADMIN_REQUIRED ? { needsAdministrator: true, elevationScope: MACHINE_ACCOUNT_SCOPE } : {}) };
    }
  }

  /**
   * Whether this sign-in joins the computer. Only when it isn't joined yet and an administrator
   * approved it; asked explicitly (join: true) without approval it is refused, left out it signs
   * in for personal use only and says why the computer wasn't joined.
   */
  async joinDecision(input, context) {
    if (input.join === false) return { join: false };
    const here = await (await this.service()).machine().catch(() => ({ enrolled: false }));
    if (here.enrolled) return { join: false };
    const approval = await machineAdminApproval(this.appServer, context?.elevationToken);
    if (approval) {
      await rootAuthorizesMachineChange(this.appServer);
      return { join: true, joinApprovedUntil: approval.expiresAt };
    }
    if (input.join === true) throw Object.assign(new Error(ADMIN_REQUIRED_MESSAGE), { code: ADMIN_REQUIRED });
    return { join: false, joinSkipped: "needs-administrator" };
  }

  async signInWith(start, input, context) {
    const decision = await this.joinDecision(input || {}, context);
    // Where it started (the installer, Settings, the Assistant): the browser's end page says where
    // to go back to, and that window comes back to the front (helpers/account-sign-in-page.js).
    const origin = signInOrigin(context);
    // The installer's live session: "join the computer you install" (the live session never joins).
    const atInstall = input?.joinAtInstall === true ? { joinAtInstall: true } : {};
    const result = await start({ join: decision.join, joinApprovedUntil: decision.joinApprovedUntil, ...atInstall, ...(origin ? { origin } : {}) });
    return decision.joinSkipped
      ? { ...result, joinSkipped: decision.joinSkipped, joinNote: "Signed in for personal use only: joining this computer to the account needs an administrator of this computer." }
      : result;
  }

  @rpcMethod({ ownerApps: ["org.appmage.Settings"], permission: "system-only", risk: "read", everyday: true,
    description: "The person's AppMage Account on this computer: accountState (state 'joined-signed-in', 'joined-signed-in-other', 'joined-signed-out', 'signed-in-not-joined' or 'not-joined', with summary: answer with it; joining is the computer's and stays when the person signs out, leaving needs an administrator), signed in or not, the email, the plan with its machine seats, whether this computer is joined to the account (and why not, when a join was refused), each AppMage login here (logins[]: relation 'machine' = this computer's account, 'personal' = another account, personal use only; active = the one store, sync and AI use), and AppMage Cloud AI: the models the plan allows and how much of this month's AI allowance is used (ai.pool.used of ai.pool.free units, ai.pool.percentUsed percent, ai.pool.left left; 1 unit is about 1,000 tokens: answer with these numbers), and this period's AI usage per person (ai.usage.me: the person's units, share of the pool, by model, listening minutes, spoken characters; ai.usage.people and ai.usage.mostUsed: everyone, for the account admin only).",
    intents: ["am I signed in to my AppMage Account", "my AppMage Account", "is this computer still joined after I signed out", "which account is this computer joined to", "my pro account", "am I signed in to my pro account", "is this computer joined to my account", "what plan am I on", "how much AppMage Cloud AI have I used", "my AI allowance", "am I close to my AI limit", "how much AI do I have left this month", "my AI usage and limit", "who used the most AI", "AI usage per person in my account", "how much AI has each person used",
      // 2026-12-07 run 170113, g.today.usage.voice: answered "no record" from memory search.
      "how many minutes have I talked to you by voice this month", "how long have I used voice"],
    schema: z.object({}).optional(),
  })
  async status() {
    return this.guard(async () => {
      const out = await (await this.service()).status();
      // Settings words the lock on machine-level controls by this: "An administrator must unlock Settings".
      const administrator = await isComputerAdministrator(this.appServer);
      return { ...out, machineAdmin: { administrator, needsAdministrator: !administrator, scope: MACHINE_ACCOUNT_SCOPE } };
    });
  }

  @rpcMethod({ ownerApps: ["org.appmage.Settings"], permission: "system-only", risk: "read", everyday: true,
    description: "Whether this computer is joined to an AppMage Account (and which), and whether the person is signed in here, without asking the portal: state ('joined-signed-in', 'joined-signed-in-other', 'joined-signed-out', 'signed-in-not-joined', 'not-joined'), summary (say it as is), account, canLeave, portalLocked (the portal address can't change while joined), portalLeavePending (it left while the portal was unreachable; it tells the portal by itself). Joining stays when the person signs out; leaving needs an administrator in Settings, never the Assistant.",
    intents: ["is this computer joined to an account", "which AppMage Account is this computer in", "am I signed out but still joined", "why can't I change the portal address", "is this computer still in my account"],
    schema: z.object({}).strict().optional(),
  })
  async accountState() {
    return this.guard(async () => (await this.service()).accountState(), "state");
  }

  @rpcMethod({ ownerApps: ["org.appmage.Settings"], permission: "system-only", risk: "outward", check: "AppMageAccountRpc.status",
    description: "Add the AppMage Account: opens the portal's sign-in page in the browser, where the person signs in (or signs up) and allows AppMageOS themselves. With join it also asks to join this computer to the account, with no joining key: that needs an administrator of this computer (approved in Settings with their password; never by the Assistant). Left out, it joins only when an administrator approved it and otherwise signs in for personal use only. The result comes back to Settings by itself.",
    intents: ["sign in to my AppMage Account", "add my AppMage Account", "sign in to my pro account", "connect this computer to my AppMage Account", "join this computer to my account"],
    schema: z.object({ join: z.boolean().optional().describe("Also join this computer to the account (needs an administrator of this computer)"),
      joinAtInstall: z.boolean().optional().describe("Live session (installer) only: ask to join the computer AppMageOS gets installed on, when it first starts. The live session itself never joins.") }).strict().optional(),
  })
  async signIn(input = {}, context) {
    return this.guard(async () => { const svc = await this.service(); return this.signInWith((o) => svc.startSignIn(o), input, context); });
  }

  @rpcMethod({ ownerApps: ["org.appmage.Settings"], permission: "system-only", risk: "outward", check: "AppMageAccountRpc.status",
    description: "Add the AppMage Account from another device: returns a short code and an address (and a QR link) to open on a phone or another computer, where the person signs in and allows AppMageOS on the same consent page. This computer finishes by itself. For when this computer's browser can't be used (and the installer later).",
    intents: ["sign in on another device", "sign in to my AppMage Account with my phone", "show me the sign-in code"],
    schema: z.object({ join: z.boolean().optional().describe("Also join this computer to the account (needs an administrator of this computer)") }).strict().optional(),
  })
  async signInOnAnotherDevice(input = {}, context) {
    return this.guard(async () => { const svc = await this.service(); return this.signInWith((o) => svc.startDeviceSignIn(o), input, context); });
  }

  @rpcMethod({ ownerApps: ["org.appmage.Settings"], permission: "system-only", risk: "outward", check: "AppMageAccountRpc.status",
    description: "Sign back in to the AppMage Account the person used while trying AppMageOS from the USB drive (status().signBackIn names it; no secret is kept). Opens the portal's sign-in page in the browser with that account suggested; the person signs in and allows AppMageOS themselves. Personal sign-in only: it never joins this computer.",
    intents: ["sign back in to my AppMage Account", "sign in again with the account I used before installing"],
    schema: z.object({}).strict().optional(),
  })
  async signBackIn() {
    return this.guard(async () => (await this.service()).signBackIn(), "sign-back-in");
  }

  @rpcMethod({ permission: "system-only", agent: false, risk: "read",
    description: "Open Settings › Assistant, where AppMage Cloud's AI usage windows (5 hours, week, month) and when each resets are shown. The AI usage notification's View usage button.",
    schema: z.object({}).strict().optional(),
  })
  async openAiUsage() {
    return this.guard(async () => (await this.service()).openAiUsage(), "open-ai-usage");
  }

  @rpcMethod({ permission: "system-only", agent: false, risk: "read",
    description: "Open the AppMage Account's plan page on the portal in the browser, where the person can upgrade themselves. The AI usage notification's Upgrade button.",
    schema: z.object({}).strict().optional(),
  })
  async openPlan() {
    return this.guard(async () => (await this.service()).openPlan(), "open-plan");
  }

  @rpcMethod({ ownerApps: ["org.appmage.Settings"], permission: "system-only", risk: "local-write", check: "AppMageAccountRpc.status",
    description: "Stop offering to sign back in to the AppMage Account used while trying AppMageOS (status().signBackIn becomes null). Signing in later from Settings › Online Accounts still works.",
    schema: z.object({}).strict().optional(),
  })
  async dismissSignBackIn() {
    return this.guard(async () => (await this.service()).dismissSignBackIn(), "dismiss-sign-back-in");
  }

  @rpcMethod({ ownerApps: ["org.appmage.Settings"], permission: "system-only", risk: "local-write", check: "AppMageAccountRpc.status",
    description: "Stop waiting for a sign-in on another device (the code stops working here).",
    schema: z.object({}).strict().optional(),
  })
  async cancelDeviceSignIn() {
    return this.guard(async () => (await this.service()).cancelDeviceSignIn());
  }

  @rpcMethod({ ownerApps: ["org.appmage.Settings"], permission: "system-only", risk: "outward", check: "AppMageAccountRpc.status",
    description: "Sign this computer out of the AppMage Account (ends the sign-in at the portal and removes it from the keyring). The computer stays joined unless removeMachine is true (that needs an administrator of this computer).",
    intents: ["sign out of my AppMage Account", "remove my AppMage Account", "sign out of my pro account"],
    schema: z.object({ loginId: z.string().regex(/^[0-9a-f]{16}$/u).optional().describe("Which AppMage login (from status().logins); the active one when left out"), removeMachine: z.boolean().optional().describe("Also make this computer leave the account (only this computer's own account may)") }).strict().optional(),
  })
  async signOut(input = {}, context) {
    return this.guard(async () => {
      if (input?.removeMachine) await requireMachineAdmin(this.appServer, context?.elevationToken);
      return (await this.service()).signOut(input || {});
    }, "sign-out");
  }

  @rpcMethod({ ownerApps: ["org.appmage.Settings"], permission: "system-only", risk: "outward", check: "AppMageAccountRpc.status",
    description: "Leave the AppMage Account: this computer leaves its account (the portal frees its seat and forgets it) and leaves it here. Works signed in or signed out (the computer tells the portal itself); a login from another account never may. Needs an administrator of this computer's approval (in Settings, with their password; never by the Assistant). When the portal can't be reached it leaves here anyway and tells the portal later (portalNotified false, portalPending true). Afterwards the portal address can be changed and another account may join it.",
    intents: ["release this computer from my account", "leave the AppMage Account", "remove this computer from my account", "leave the account while signed out", "unjoin this computer"],
    schema: z.object({ loginId: z.string().regex(/^[0-9a-f]{16}$/u).optional().describe("Which AppMage login (from status().logins); the active one when left out") }).strict().optional(),
  })
  async releaseMachine(input = {}, context) {
    return this.guard(async () => {
      await requireMachineAdmin(this.appServer, context?.elevationToken);
      return (await this.service()).releaseMachine(input || {});
    }, "leave");
  }

  @rpcMethod({ permission: "system-only", risk: "read", everyday: true,
    description: "Who may remote-login to this computer from the AppMage portal, as which OS user and why: 'joined' (the person whose sign-in joined it), 'account-admin' (the account admin) and 'member:<id>' (reason 'granted': a member the admin gave access), each on or off. An entry with pending=true has no OS user yet and allows nothing until a user signs in here or one is chosen (setRemoteLoginUser). Only for this computer's owner or the account admin.",
    intents: ["who can remote login to this computer", "who can reach this computer remotely", "remote access to this computer"],
    schema: z.object({}).strict().optional(),
  })
  async remoteLogins() {
    return this.guard(async () => (await this.service()).remoteLogins());
  }

  @rpcMethod({ ownerApps: ["org.appmage.Settings"], permission: "system-only", risk: "read", everyday: true,
    description: "The devices on the person's AppMage Account (Quick Settings › AppMage Account): devices[] with name, kind (computer, phone, device), current (this computer), online, link ('direct' or 'relayed' over Supernet, when connected), connectedHere (an AppMage Link device with a live session on this computer), battery {percent, charging} only when reported, lastSeen, and actions (['remote-desktop'] for another online computer, opened at remoteUrl). total and online count them. sources.computers is 'portal' (every computer on the account), 'this-computer' (the portal did not list them for this sign-in) or 'none'; sources.devices is 'portal', 'this-computer' (devices trusted here) or 'none'. Read only; fresh=true skips the 15-second cache.",
    intents: ["my devices", "which of my devices are online", "list my computers and phones", "is my phone connected", "devices on my AppMage Account", "which computers are on my account"],
    schema: z.object({ fresh: z.boolean().optional() }).strict().optional(),
  })
  async devices(input = {}) {
    return this.guard(async () => (await this.service()).devices({ fresh: input?.fresh === true }));
  }

  @rpcMethod({ ownerApps: ["org.appmage.Settings"], permission: "system-only", risk: "privileged", check: "AppMageAccountRpc.remoteLogins",
    description: "Turn one remote login to this computer off, or on again: id 'joined' (the person's own, as the OS user who signed in), 'account-admin' (the account admin's) or 'member:<id>' (a member the admin gave access), from remoteLogins(). Changed at the portal; the person's choice, never turned on without asking. Needs an administrator of this computer (approved in Settings with their password; never by the Assistant).",
    intents: ["turn off remote login to this computer", "stop the account admin reaching this computer", "allow remote login to this computer again"],
    schema: z.object({ id: z.string().regex(REMOTE_LOGIN_ID_RE).describe("The entry's id from remoteLogins()"), enabled: z.boolean() }).strict(),
  })
  async setRemoteLogin(input, context) {
    return this.guard(async () => {
      await requireMachineAdmin(this.appServer, context?.elevationToken);
      return (await this.service()).setRemoteLogin(input);
    });
  }

  @rpcMethod({ ownerApps: ["org.appmage.Settings"], permission: "system-only", risk: "privileged", check: "AppMageAccountRpc.remoteLogins",
    description: "Choose which of this computer's OS users one remote login uses: for an entry still waiting for a user to sign in here (pending), or to change it. Only this computer's regular users; changed at the portal, by the computer's owner or the account admin, with an administrator of this computer's approval (in Settings; never by the Assistant).",
    intents: ["choose the user for remote login to this computer", "which user remote access uses on this computer"],
    schema: z.object({ id: z.string().regex(REMOTE_LOGIN_ID_RE).describe("The entry's id from remoteLogins()"), osUser: z.string().regex(/^[a-z_][a-z0-9_-]{0,31}$/iu).describe("One of this computer's users") }).strict(),
  })
  async setRemoteLoginUser(input, context) {
    return this.guard(async () => {
      await requireMachineAdmin(this.appServer, context?.elevationToken);
      return (await this.service()).setRemoteLoginUser(input);
    });
  }

  @rpcMethod({ ownerApps: ["org.appmage.Settings"], permission: "system-only", risk: "local-write", check: "AppMageAccountRpc.status",
    description: "Choose which AppMage login this computer uses for the store, sync and AI (billed to that login's account). Without loginId it goes back to the default: the person's login in this computer's account. Never changes which account the computer belongs to.",
    intents: ["use my other AppMage login", "bill AI to my personal account", "switch AppMage login"],
    schema: z.object({ loginId: z.string().regex(/^[0-9a-f]{16}$/u).nullable().optional() }).strict().optional(),
  })
  async useLogin(input = {}) {
    return this.guard(async () => (await this.service()).useLogin(input || {}));
  }

  @rpcMethod({ ownerApps: ["org.appmage.Settings"], permission: "system-only", risk: "outward", check: "AppMageAccountRpc.status",
    description: "Open the portal's sign-in methods page in the browser, where the person links Google to their AppMage login themselves.",
    intents: ["link google to my AppMage Account", "sign in to AppMage with google"],
    schema: z.object({}).strict().optional(),
  })
  async openSignInMethods() {
    return this.guard(async () => (await this.service()).openSignInMethods());
  }
}
