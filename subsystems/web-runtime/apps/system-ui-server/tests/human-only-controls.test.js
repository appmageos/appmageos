// Human-only controls (os-ui-controller.md): an approval in our own UI ("Allow <computer> to
// sync?", an app's first-use permission, the Assistant's own Approve) is pressed by the person.
// The Assistant and stored automations are refused where the press is dispatched -- the
// server's UiControllerService and the page's UiController -- while a developer's own os-cfg
// keeps working. The lint fails when a client file calls an approval RPC the Assistant cannot
// call (agent: false) without marking its control.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { runAsAgent, currentActor } from "../src/server/helpers/agent-actor.js";
import { approvalAnswerProblems, humanOnlyProblems } from "./helpers/human-only-scan.js";
import { restoreGlobalsAfter } from "./helpers/restore-globals.js";
restoreGlobalsAfter(["document", "getComputedStyle"], after);

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../../..");

// agent: false RPCs a person's press reaches: the calling file must mark that control.
const HUMAN_GATES = new Set([
  "DesktopWindowRpc.triggerTransientAction",
  "AiAgentRpc.setThreadPermissionProfile", "AiAgentRpc.setThreadRunMode",
  // What the person and the Assistant said to each other is the person's to delete.
  "AiAgentRpc.clearHistory", "AiAgentRpc.deleteThread",
  "AiAgentRpc.deletePermissionProfile", "AiAgentRpc.duplicatePermissionProfile",
  "AiAgentRpc.savePermissionProfile", "AiAgentRpc.setDefaultPermissionProfile",
  "KeyringRpc.confirmOwnPassword", "KeyringRpc.revealSecret", "KeyringRpc.exportDatabase", "KeyringRpc.resetUnavailableDefault",
  // The answer to a program that asks for the keyring, and the import of exported passwords: the person's file and yes.
  "KeyringRpc.respondToPrompt", "KeyringRpc.readLoginImport", "KeyringRpc.finishLoginImport", "KeyringRpc.cancelLoginImport",
  "StorageRpc.releaseBackupRestore",
  // Settings > Cloud drives: remove a drive although files still wait for their upload.
  "StorageRpc.removeDriveAnyway",
  "AccountSyncRpc.approveKeyRequest", "AccountSyncRpc.declineKeyRequest", "AccountSyncRpc.requestKey",
  "AccountSyncRpc.startOver", "AccountSyncRpc.syncCode", "AccountSyncRpc.useSyncCode", "AccountSyncRpc.joinSyncedWifi", "AccountSyncRpc.removeComputer", "AccountSyncRpc.acknowledgeRecoveryCode", "AccountSyncRpc.setWifiAutoJoin",
  "AppPermissionsRpc.grant", "AppPermissionsRpc.revoke", "AppPermissionsRpc.forgetFile", "SitePermissionsRpc.forget",
  // Settings > Online Accounts: accounts that are not in the list count as removed, and their mails can be deleted.
  "AccountRpc.confirmAccountList",
  "AppStoreRpc.signIn", "AccountRpc.completeOAuthFlow", "AccountRpc.completeCliOnboarding", "AccountRpc.setAgentAccess",
  "SessionEndRpc.decide", "SupernetRpc.setPortalUrl", "CreationRpc.installUnsigned",
  // Recovery keys are seen, stored and typed by the person only (disk-encryption-and-home-storage.md D3).
  "RecoveryKeyRpc.take", "RecoveryKeyRpc.prepare", "RecoveryKeyRpc.discard",
  "DiskProtectionRpc.showRecoveryKey", "DiskProtectionRpc.makeNewRecoveryKey", "DiskProtectionRpc.turnAutomaticUnlockBackOn",
  "SystemRpc.resetPasswordWithRecoveryKey", "StorageRpc.addBackupRecoveryKey", "StorageRpc.attachBackup",
  "SystemRpc.changeMyPassword", "SystemRpc.setHomeLimit", "SystemRpc.updateUserPassword",
  // The photo everybody at this computer sees on the sign-in screen.
  "SystemRpc.setMySignInPhoto", "SystemRpc.removeSignInPhoto",
  // Settings > Display: Keep. Only the person sees whether the new scale is usable.
  "OSConfigurationRpc.rememberSignInScale",
  // The same question for a display change of the Assistant.
  "OSConfigurationRpc.answerDisplayQuestion",
  // Screenshot > My camera: only the person puts their camera into their own recordings.
  "CaptureRpc.setCamera",
  // Settings > Storage: another person's cache, and erasing what a deleted account left.
  "DiskRpc.clearAccountCache", "DiskRpc.eraseKeptAccount",
  // The installer key screen's Save to a USB drive (a person's press on the human-only screen).
  "InstallerRpc.listRecoveryKeyDrives", "InstallerRpc.saveRecoveryKey",
  // Installing AppMageOS: the person's own Continue / Install now / Set up this USB drive (coordinator, 2026-12-16).
  "InstallerRpc.createErasePlan", "InstallerRpc.createCoexistPlan", "InstallerRpc.createManualPlan", "InstallerRpc.createPortablePlan",
  "InstallerRpc.createReinstallPlan", "InstallerRpc.executePlan", "InstallerRpc.executePortablePlan",
]);

// agent: false RPCs that are not a person's approval, each with why.
const SHELL_PLUMBING = "shell/window plumbing called by code, not an approval; window actions have agent-visible equivalents";
const NOT_A_PERSONS_CONTROL = new Map([
  ["DesktopWindowRpc.updateTransientSurface", "the dock and surface client refresh a displayed surface without choosing an answer"],
  ...["getDraft", "saveDraft"].map(method => [`AiAgentRpc.${method}`, "the Assistant window keeps its own unsent text; nothing is chosen or sent"]),
  ["RealtimeAiRpc.holdVoiceEscape", "the voice overlay reserves and releases Escape while visible"],
  ["RealtimeAiRpc.relayVoicePill", "the overlay and applet exchange voice status and anchor geometry"],
  ["OSConfigurationRpc.claimDisplayQuestion", "one desktop surface takes the question; the answer is a control of its own"],
  ["KeyringRpc.endRevealGrant", "revokes the temporary grant during cleanup"],
  ["OsBrowserRpc.listLogins", "reads account metadata to populate Browser chrome"],
  ["OsBrowserRpc.loginOffer", "checks submission metadata before deciding whether to offer a prompt"],
  // These helpers render no controls. The actual buttons live in the shared login-decision
  // surface, whose human-only boundary is checked separately below.
  ...["fillLogin", "unlockLogins", "deleteLogin", "saveLogin"].map(method =>
    ["OsBrowserRpc." + method, "Browser login service adapter behind the human-only login-decision panel"]),
  ...["closeTransientSurface", "dismissTransientSurface", "interactTransientSurface", "registerTransientSurfaceHost", "reportTransientGeometry", "performAction",
    "setPreviewMirror", "clearPreviewMirrors", "reportWindowResponsiveness", "welcomeTourStep", "endWelcomeTour"].map((m) => [`DesktopWindowRpc.${m}`, SHELL_PLUMBING]),
  ["OsBrowserRpc.downloadSpace", "Browser and the desktop read the free space before a download starts; nobody presses it"],
  ...["answerApproval", "resumeToolApproval"].map((m) => [`AiAgentRpc.${m}`, "a person's approval: each place that draws one is checked by APPROVAL_CONTROLS below"]),
  ["AiAgentRpc.approvalDetails", "a read of what a waiting request does, shown before the person can approve it"],
  ["AiAgentRpc.reportViewing", "the Assistant window reporting what it shows"],
  ["SystemRpc.measureSound", "the open recording options read how loud the sound sources are; the switches that turn them on are ordinary options, and it approves nothing"],
  ["ThumbnailRpc.get", "a grid reads the small previews of the pictures on screen by itself; nobody presses it, and it answers only for files the caller may read"],
  ["DesktopWindowRpc.setPinnedAppIds", "the dock saving its whole pinned list after a pin, unpin or drag; approves nothing (hidden since 9e333fb6 so the Assistant pins one app with DesktopWindowRpc.setAppPinned)"],
  ["AiAgentRpc.listThreadPage", "a read of the person's own threads, hidden only to keep the Assistant out of its own history"],
  ["AppStoreRpc.fixWithAssistant", "hands a store review to the Assistant; approves nothing"],
  ["DesktopWindowRpc.welcomeTourAsk", "the welcome tour's chip asks the Assistant one fixed question; approves nothing"],
  ["DesktopWindowRpc.openOnOtherMonitor", "an app opens a second window of itself on another monitor (app SDK); approves nothing, and the Assistant has DesktopWindowRpc.placeWindow"],
  ["DesktopWindowRpc.reportTransientShown", "the overlay says that a question reached the screen; it carries no answer"],
  ["SessionEndRpc.appUnsaved", "an installed app's window reports that it holds unsaved work; approves nothing"],
  ["AccountSyncRpc.reconcile", "background sync step"], ["AccountSyncRpc.checkKeyGrant", "polls for a grant the other computer's person gave"],
  ["RemoteSignRpc.getLoginSign", "a read: the login page's line saying that a remote session shows it; the line takes no press"],
  ...["beginUpload", "appendUpload", "finishUpload", "abortUpload", "recoverUploads"].map((m) => [`FileManagerRpc.${m}`, "chunked upload plumbing: the Camera writing a recording the person made to disk; approves nothing"]),
  ...["beginAttachment", "appendAttachment", "finishAttachment", "readAttachment"].map((m) => [`MailRpc.${m}`, "file content in pieces between the composer and Mail's storage; the Assistant attaches by path (mail.composer.attach); approves nothing"]),
  ["ChatRpc.keepVoicePiece", "keeps on the disk what Chat's microphone has recorded so far; the Assistant records with chat.voice.record"],
  ["ChatRpc.saveVoiceNote", "stores what Chat's microphone recorded as a draft file; the Assistant records with chat.voice.record and chat.voice.stop; approves and sends nothing"],
  ["ChatRpc.discardVoiceNote", "deletes the file of a recording already taken out of the draft; the Assistant uses chat.voice.discard; approves nothing"],
  ["SystemRpc.getScannedPagePreview", "Scanner draws small pictures of the pages it scanned; nobody presses it, and it approves nothing"],
  ["AccountRpc.accountListWhole", "a read: whether the list of accounts is whole; approves nothing"],
  ["AccountSyncRpc.keyRequests", "a read of pending requests"], ["AppPermissionsRpc.listApps", "a read of the permissions list"],
  ["SitePermissionsRpc.list", "a read of the site permissions list"], ["SitePermissionsRpc.location", "a read of the approximate place given to allowed pages"],
  ["AppWindowOptionsRpc.reportWindow", SHELL_PLUMBING], ["AppWindowOptionsRpc.trayItems", "a read of the tray icons"],
  ["AppWindowOptionsRpc.quit", "the tray icon's Quit closes the app's window; approves nothing"],
  ["SitePermissionsRpc.request", "the desktop carrying a page's request; the person answers in the OS dialog, which the Assistant cannot press"],
  ["ChatRpc.requestOlderHistory", "history paging"], ["ChatRpc.repairConversationMetadata", "maintenance"],
  ["SystemRpc.reportFailedPrint", "the shell reporting that a print failed, which only shows a notification; no control reaches it, and it approves nothing"],
  ["NotificationRpc.receiveNotification", "notification plumbing"], ["MediaPlaybackRpc.report", "player state report"],
  ["AppStateRpc.getAppState", "view state"], ["AppStateRpc.setAppState", "view state"],
  ["DesktopAppRegistryRpc.prewarmResidentApps", "warm-start plumbing"], ["DesktopAppRegistryRpc.reportResidentWindow", "warm-start plumbing"],
  ["SessionEndRpc.claim", "the desktop claiming the session-end dialog (the answer is SessionEndRpc.decide)"],
  ["SessionEndRpc.register", "a window telling the session that it has unsaved work; no control reaches it"],
  ["SessionEndRpc.release", "the same window saying the unsaved work is gone"],
  ["SessionEndRpc.reviewed", "a window reporting the person's answer to its own unsaved-work question, which is itself human-only"],
  ["AuthRpc.unlock", "needs the person's password, which the Assistant never has"],
  ["InstallerRpc.windowClosed", "the installer window telling the server it closed (a notice that the install goes on); approves nothing"],
  ["SystemRpc.guessLocation", "an automatic approximate-location read that suggests a time zone; approves nothing"],
  ["AvailabilityRpc.checkMany", "Settings reading what applies on this system to grey out panels; approves nothing"],
  ["AiAgentRpc.saySystemSentence", "the voice session speaking a fixed system sentence; approves nothing"],
  ["SystemRpc.setUserPassword", "needs the new password typed by the person"],
  ["DiskRpc.format", "elevated: the person's polkit authentication is the gate"], ["DiskRpc.btrfs", "elevated: polkit is the gate"],
  ["OSConfigurationRpc.useLoginKeyboard", "the login screen's keyboard menu, before anyone is signed in (no Assistant there); approves nothing"],
  ["OSConfigurationRpc.displaysChanged", "the desktop page noticing that monitors changed; puts back the arrangement the person kept, approves nothing"],
  ["DesktopAppRegistryRpc.redeemLaunchTicket", "a page collecting what it was opened with, once, at its start; approves nothing"],
]);

function hiddenRpcs() {
  const catalogue = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "project/agent-contracts/generated/catalogue.json"), "utf8"));
  return new Set(catalogue.sources.rpc.methods.filter((m) => m.agent === false || (m.asksPerson && HUMAN_GATES.has(m.id))).map((m) => m.id));
}

function clientFiles() {
  return execFileSync("git", ["ls-files", "subsystems/web-runtime/apps/*/src/client/*.js", "subsystems/web-runtime/apps/*/src/client/**/*.js"], { cwd: REPO_ROOT, encoding: "utf8" })
    .split("\n").filter(Boolean);
}

test("every client control that calls an approval RPC hidden from the Assistant is marked human-only", () => {
  const rules = { hidden: hiddenRpcs(), humanGates: HUMAN_GATES, notControls: NOT_A_PERSONS_CONTROL };
  for (const id of HUMAN_GATES) assert.ok(rules.hidden.has(id), // or asked on a card each time: the page's own control stays the person's
     `${id} is listed as a human gate but is neither agent: false nor asksPerson in the catalogue`);
  // PersonSteps only names these calls, to hear that the person's own press went through; it draws no control and calls none.
  const problems = clientFiles().filter((file) => !file.endsWith("settings/src/client/components/PersonSteps.js")).flatMap((file) => humanOnlyProblems(file, fs.readFileSync(path.join(REPO_ROOT, file), "utf8"), rules));
  assert.deepEqual(problems, []);
});

test("the lint catches an unmarked approval button and an unexplained hidden RPC", () => {
  const rules = { hidden: new Set(["AccountSyncRpc.approveKeyRequest", "NewRpc.secretThing"]), humanGates: new Set(["AccountSyncRpc.approveKeyRequest"]), notControls: new Map() };
  const unmarked = `rpc(m, p) { return this.shell.rpc(\`AccountSyncRpc.\${m}\`, p); }
    paint() { this.host.innerHTML = '<button data-req="allow">Allow</button>'; }
    act() { return this.rpc("approveKeyRequest", {}); }`;
  assert.equal(humanOnlyProblems("Card.js", unmarked, rules).length, 1);
  assert.deepEqual(humanOnlyProblems("Card.js", unmarked.replace('data-req="allow"', 'data-req="allow" data-human-only'), rules), []);
  assert.match(humanOnlyProblems("Other.js", 'shell.rpc("NewRpc.secretThing")', rules)[0], /NOT_A_PERSONS_CONTROL/);
});

// Every client file that answers an Assistant approval, and how its controls are written. A new one fails the test
// below until it is named here with its mark (approvalAnswerProblems).
const AGENT = "subsystems/web-runtime/apps/agent/src/client/components";
const OVERLAYS = "subsystems/web-runtime/apps/desktop-shell/src/client/components/overlays";
const APPROVAL_CONTROLS = {
  // A notification's buttons: which of them is an approval is known only when it arrives, so all are the person's.
  [`${OVERLAYS}/OsNotificationCenter.js`]: [{ control: /<button[^>]*data-notification-action[^>]*>/ }],
  [`${OVERLAYS}/OsSystemOverlay.js`]: [{ control: /<button[^>]*data-notification-action[^>]*>/ }],
  [`${AGENT}/OsAgentApp.js`]: [{ control: /<button[^>]*class="aga-(?:approve|deny)[^>]*>/, group: /<section class="aga-approval-banner[^>]*>/ }],
  [`${AGENT}/AssistantIsland.js`]: [{ control: /<button[^>]*data-voice-action="(?:approve|deny)"[^>]*>/, group: /<div class="aga-vc-approval-actions"[^>]*>/ }],
  [`${AGENT}/AgentMessageTimeline.js`]: [{ control: /\w+\.addEventListener\("click", \(\) => this\.callbacks\.on(?:Approve|Deny)/, group: /actions\.className = "aga-approval-actions";\n[^\n]*/ }],
  [`${AGENT}/AgentSubAgentsPanel.js`]: [{ control: /\w+\.dataset\.answer = "\w+"/, group: /li\.className = "aga-subagent-approval";\n[^\n]*/ }],
  [`${AGENT}/AssistantVoiceOverlay.js`]: "its buttons are the voice pill's, drawn by AssistantIsland.js",
};

test("every control that answers an Assistant approval is marked human-only, wherever it is drawn", () => {
  const problems = clientFiles().flatMap((file) => approvalAnswerProblems(file, fs.readFileSync(path.join(REPO_ROOT, file), "utf8"), APPROVAL_CONTROLS[file]));
  assert.deepEqual(problems, []);
  for (const file of Object.keys(APPROVAL_CONTROLS)) assert.ok(fs.existsSync(path.join(REPO_ROOT, file)), file);
});

test("the approval check catches a new place, an unmarked control and a control that moved", () => {
  const source = `el.innerHTML = '<button data-answer="yes">Yes</button>'; press(() => this.rpc("AiAgentRpc.answerApproval", {}));`;
  const places = [{ control: /<button[^>]*data-answer[^>]*>/ }];
  assert.match(approvalAnswerProblems("New.js", source)[0], /add them to APPROVAL_CONTROLS/);
  assert.match(approvalAnswerProblems("New.js", source, places)[0], /without data-human-only/);
  assert.deepEqual(approvalAnswerProblems("New.js", source.replace("<button", "<button data-human-only"), places), []);
  assert.match(approvalAnswerProblems("New.js", source, [{ control: /<a data-answer/ }])[0], /has no control/);
  assert.match(approvalAnswerProblems("New.js", "let a;", places)[0], /answers no approval/);
  assert.deepEqual(approvalAnswerProblems("New.js", "// this.resolveApproval(x)\nlet a;"), []);
});

test("the Assistant's tool calls run as the Assistant; a developer's do not", async () => {
  const { AgentToolRegistry } = await import("../src/server/ai/tools/AgentToolRegistry.js");
  const registry = Object.create(AgentToolRegistry.prototype);
  registry._execute = async () => currentActor();
  assert.equal(await registry.execute("os_semantic_ui", {}, {}), "assistant");
  assert.equal(await registry.execute("os_semantic_ui", {}, { actor: "automation" }), "automation");
  assert.equal(currentActor(), null);
});

function serviceWith(controls, commands = []) {
  return import("../src/server/services/UiControllerService.js").then(({ default: UiControllerService }) => {
    const service = Object.create(UiControllerService.prototype);
    const emitted = [];
    const socket = { id: "s1", emit: (event, payload) => { emitted.push(payload); queueMicrotask(() => service.pending.get(payload.requestId)?.resolve({ ok: true, generation: 1, results: [{ ok: true }] })); } };
    const target = { socket, appId: "org.appmage.Settings", surface: "app:settings", windowInstanceId: "w1", controllerInstanceId: "c1", generation: 1, readinessPhase: "ready", controls, commands };
    service.clients = new Map([["s1", target]]);
    service.externalTargets = new Map();
    service.generations = new Map([["app:settings\0w1", { controllerInstanceId: "c1", generation: 1 }]]);
    service.pending = new Map();
    return { service, emitted };
  });
}

test("the Assistant's press of a human-only control is refused before it reaches the page; a developer's goes through", async () => {
  const { service, emitted } = await serviceWith([{ id: "settings.sync.allow", humanOnly: true }, { id: "settings.sync.now" }]);
  const allow = { kind: "control", id: "settings.sync.allow", operation: "activate" };
  await assert.rejects(runAsAgent(() => service.executeSemantic({ appId: "org.appmage.Settings" }, allow)), { code: "HUMAN_ONLY", message: /click it themselves/ });
  await assert.rejects(service.executeSemantic({ appId: "org.appmage.Settings" }, allow, 1000, { actor: "automation" }), { code: "HUMAN_ONLY" });
  assert.equal(emitted.length, 0, "nothing was sent to the page");
  // The Assistant can still press an ordinary control, and the page is told who is pressing.
  await runAsAgent(() => service.executeSemantic({ appId: "org.appmage.Settings" }, { kind: "control", id: "settings.sync.now", operation: "activate" }));
  assert.equal(emitted.at(-1).actor, "assistant");
  // A developer's own os-cfg (no actor) still presses the approval.
  const result = await service.executeSemantic({ appId: "org.appmage.Settings" }, allow);
  assert.equal(result.ok, true);
  assert.equal(emitted.at(-1).actor, undefined);
});

test("the Assistant's sandboxed os-cfg is the Assistant too (its RPC context says so)", async () => {
  const { service } = await serviceWith([{ id: "settings.sync.allow", humanOnly: true }]);
  const { default: UiControllerRpc } = await import("../src/server/rpc/UiControllerRpc.js");
  const rpc = Object.create(UiControllerRpc.prototype);
  rpc.appServer = { getService: async () => service };
  const params = { target: { appId: "org.appmage.Settings" }, operation: { kind: "control", id: "settings.sync.allow", operation: "activate" } };
  await assert.rejects(rpc.executeSemantic(params, { actor: "assistant" }), { code: "HUMAN_ONLY" });
  assert.equal((await rpc.executeSemantic(params, {})).ok, true, "a person's own os-cfg sends no actor");
  const broker = fs.readFileSync(path.join(REPO_ROOT, "subsystems/web-runtime/apps/system-ui-server/src/server/ai/sandbox/AgentOsCfgBroker.js"), "utf8");
  assert.match(broker, /APPMAGE_ACTOR: "assistant"/, "the broker marks the os-cfg it runs for the Assistant");
});

test("raw batches give the Assistant no script or coordinates", async () => {
  const { service } = await serviceWith([]);
  service.rawAutomationEnabled = () => true;
  await assert.rejects(runAsAgent(() => service.runBatch("app:settings", [{ action: "eval", code: "return 1" }])), { code: "HUMAN_ONLY" });
  await assert.rejects(runAsAgent(() => service.runBatch("app:settings", [{ action: "clickAt", x: 1, y: 1 }])), { code: "HUMAN_ONLY" });
});

// The page's own controller: the same refusal where the click happens, for raw selector clicks
// (which no descriptor describes) and semantic controls inside a marked approval.
async function pageController() {
  const { UiController } = await import("../src/client/core/UiController.js");
  const approval = { matches: (s) => s === "[data-human-only]" };
  const make = (inside) => ({ clicks: 0, classList: [], attributes: [], isConnected: true, disabled: false, tagName: "BUTTON", textContent: "Allow", dataset: {},
    closest: (s) => (inside && s === "[data-human-only]" ? approval : null), getAttribute: () => null, setAttribute() {}, removeAttribute() {},
    getBoundingClientRect: () => ({ width: 10, height: 10 }), scrollIntoView() {}, click() { this.clicks += 1; } });
  const allow = make(true), now = make(false);
  const controller = Object.create(UiController.prototype);
  controller.commands = new Map(); controller.controls = new Map();
  controller.semanticState = () => ({});
  controller.isLiveControl = () => true;
  controller.controlState = ([id, entry]) => ({ id, ...(entry.element.closest("[data-human-only]") ? { humanOnly: true } : {}), state: { enabled: true, visible: true } });
  controller.controls.set("allow", { element: allow, descriptor: { id: "settings.sync.allow", operation: "activate" } });
  controller.controls.set("now", { element: now, descriptor: { id: "settings.sync.now", operation: "activate" } });
  controller.waitFor = async (step) => (step.selector === "#allow" ? allow : now);
  return { controller, allow, now };
}

test("the page refuses the Assistant's click on a human-only control, by selector or semantically", async () => {
  const { controller, allow } = await pageController();
  globalThis.document = { activeElement: null, body: {}, querySelectorAll: () => [] };
  globalThis.getComputedStyle = () => ({ display: "block", visibility: "visible", opacity: "1" });
  await assert.rejects(controller.runStep({ action: "click", selector: "#allow" }, "assistant"), { code: "HUMAN_ONLY" });
  await assert.rejects(controller.runStep({ action: "eval", code: "return 1" }, "assistant"), { code: "HUMAN_ONLY" });
  await assert.rejects(controller.executeSemantic({ kind: "control", id: "settings.sync.allow", operation: "activate" }, "assistant"), { code: "HUMAN_ONLY" });
  assert.equal(allow.clicks, 0);
  // A developer's click (no actor) still presses it.
  await controller.runStep({ action: "click", selector: "#allow" });
  assert.equal(allow.clicks, 1);
});

test("human-only state is published with each control and command", () => {
  const source = fs.readFileSync(path.join(REPO_ROOT, "subsystems/web-runtime/apps/system-ui-server/src/client/core/UiController.js"), "utf8");
  assert.match(source, /descriptor\.humanOnly === true \|\| isHumanOnlyElement\(element\)/);
  assert.match(source, /descriptor\.humanOnly === true \? \{ humanOnly: true \}/);
});

test("Browser protects login, permission and resubmission decisions even when reusing the same panel", async () => {
  const { OsBrowserTransientPanel: Panel } = await import("../../browser/src/client/components/OsBrowserTransientPanel.js");
  const panel = Object.create(Panel.prototype);
  const marks = new Set();
  panel.container = { dataset: {}, children: [{}], toggleAttribute(name, enabled) {
    if (enabled) marks.add(name); else marks.delete(name);
  } };
  panel.scrim = {};
  panel._panels = {};
  panel._renderProps = () => {};
  const original = globalThis.requestAnimationFrame;
  globalThis.requestAnimationFrame = () => 0;
  try {
    for (const kind of ["login-decision", "permission", "resubmit", "auth", "omnibox"]) {
      panel.activate({ props: { kind } });
      assert.equal(marks.has("data-human-only"), kind !== "omnibox", kind);
    }
  } finally {
    if (original === undefined) delete globalThis.requestAnimationFrame;
    else globalThis.requestAnimationFrame = original;
  }
});
