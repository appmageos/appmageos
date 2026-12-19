---
title: os-cfg as an AI-agent automation platform
description: Vision and gap analysis for turning os-cfg from a manual dev tool into the primary interface AI agents use to discover, drive, and safely automate AppMageOS.
status: draft
date: 2026-08-25
guide: architecture
version: 0.1.0
last_updated: 2026-08-25
maturity: concept
---

# os-cfg as an AI-agent automation platform

> Project/task/document management and the token-efficient installed knowledge
> hierarchy are specified separately in [File-backed Projects and Agent
> Knowledge Platform Architecture](../../../specs/file-backed-projects-and-agent-knowledge-platform-architecture.md).
> That design makes `os-cfg projects` the canonical interface and encourages
> agents to inspect shipped source when generated schemas and concise runtime
> guides do not establish the behavior.

## Why this exists

`os-cfg` (see [OS UI Controller](os-ui-controller.md) for the underlying
transport/controller protocol) has been used all session, live, by an AI
agent (this one) to drive the disk installer end to end -- multi-screen
form fills, slider drags, disk selection, review/confirm -- entirely via
`os-cfg ui eval`/`batch`, plus `os-cfg rpc call` for direct backend calls
and `DesktopWindowRpc` for compositor-level window management. That
usage surfaced real, repeatable friction that a one-off CLI for human
developers never had to solve, and real quirks worth encoding once
instead of rediscovering every session (see
[[reference_os_cfg_ui_controller]] in the assistant's own memory for the
running list). This doc separates what already works today from what's
missing to make `os-cfg` the actual primary interface an AI agent uses to
operate this OS -- not a debugging side-channel.

## What already exists (grounded in current code, not aspirational)

- **UI automation**: `os-cfg ui surfaces` (list live WebViews by logical
  name + instance ID), `os-cfg ui wait-ready`, `os-cfg ui eval` (arbitrary
  JS with `document`/`window`/`app` locals, JSON-serializable return),
  `os-cfg ui batch` (named batches from `tests/ui/batches/`, installed at
  `/usr/share/appmage/ui-controller/batches/` on dev images, or an ad-hoc
  file path).
- **Batch semantics already agent-friendly in the right ways**: a batch
  never aborts and discards results on the first failing step -- every
  step's `ok`/`error`/`durationMs`/return `value` is recorded, and only
  the CLI's exit code (not the JSON) reflects overall pass/fail. Steps
  support `optional: true` (continue past expected failures) and
  `retries`/`retryDelayMs` (survive a step racing a still-in-flight
  render). This is the right foundation for "clear error surfacing
  without breaking through and doing the wrong thing" -- a step that
  can't find its target selector fails *that step*, visibly, instead of
  falling through to whatever selector matches next.
- **RPC surface is already self-describing at the code level**: every RPC
  method in `src/server/rpc/*.js` is declared with `@rpcMethod({
  description, schema })`, where `schema` is a real Zod schema (see
  `OSElevationRpc.js`, `InstallerRpc.js`, etc. for examples). Nothing today
  reads this metadata back out for discovery, but the data an agent would
  need to search/understand/validate-before-calling the entire RPC surface
  already exists in the source -- this is a wiring gap, not a documentation
  or annotation gap.
- **Direct backend control below the UI layer**: `os-cfg rpc call
  <Method> <json>` bypasses the UI entirely for anything that doesn't need
  visual verification, and `DesktopWindowRpc.listWindows`/`performAction`
  gives real compositor-level control (via `zwlr_foreign_toplevel_handle_v1`)
  independent of any single app's own window-management bugs -- demonstrated
  this session closing stale installer windows that had no in-app way to
  close themselves.
- **Reliability fix already landed**: `UiControllerService.findConnectedClient()`
  retries briefly and prefers the most-recently-updated registration,
  because a WebView's socket.io connection can flap under host load and
  `surfaces()` listing a connection doesn't guarantee it's still live one
  RPC call later. This class of flakiness (agent asks "is X ready", gets
  yes, then the next call against X fails) is exactly the kind of thing
  that erodes trust in an automation layer if left unfixed -- worth
  treating as a standing bar for anything added here, not a one-off patch.
- **Security today**: the entire controller protocol is gated behind
  `/usr/lib/appmage/development-mode` (`UiControllerService.enabled()`) --
  it does not exist at all as an attack surface on a release image today.
  Real RPC-level authorization for anything sensitive already runs through
  `OSElevationService`: a scoped token (`appId`, `windowId`, `scopes[]`,
  TTL, either passwordless via a specific PolicyKit rule or a real PAM
  password prompt) gated by an explicit `ALLOWED_SCOPES` allowlist, plus
  D-Bus/PolicyKit's own `subject.isInGroup("wheel")` checks at the daemon
  layer for the most dangerous actions (disk installer execution). Neither
  of these mechanisms currently has any special-case or bypass for
  `os-cfg`/agent callers -- an agent driving the UI through a button click
  goes through the exact same elevation/PolicyKit path a human clicking
  the same button would. That's the right default and should stay true as
  new capability is added, not be quietly special-cased away for agent
  convenience.

## How elevation actually behaves when os-cfg drives UI (answered directly)

There is no special case for `os-cfg`/agent callers anywhere in the
elevation path today -- an agent clicking a button through the WebView
controller triggers exactly the code path a human clicking the same
button would. What happens next depends on which of two real, distinct
authorization mechanisms the action uses:

1. **App-level elevation via `OSElevationService.requestElevation()`**
   (used for things like elevated app launches). `canAttemptElevation(user)`
   decides the branch:
   - If passwordless PolicyKit authorization applies to this user for
     `org.appmage.os.elevate` (`method: "polkit-nopasswd"`), the token is
     granted immediately, in-process, with no prompt at all -- an
     agent-driven flow sails through exactly as if it weren't gated.
   - Otherwise it calls out to a real PAM auth helper
     (`appmage-pam-auth`) over the session-agent socket, which surfaces an
     **interactive native prompt** for a real password
     (`method: "polkit-password"`).
2. **Daemon-level authorization via D-Bus/PolicyKit directly**, bypassing
   `OSElevationService` entirely (the pattern the disk installer's
   `ExecutePlan`/`ejectMedia` now use, after this session's fix: no
   Node-level elevation check at all, only `self.authorize(sender)` inside
   `appmage-installerd.py`, gated by the PolicyKit rule's
   `subject.isInGroup("wheel")`). For the live `appmage` account (already
   `wheel`), this authorizes with **zero prompt, ever** -- by design, since
   the live account has no password to give.

**The real, current gap**: whenever branch 1 lands on the interactive PAM
prompt, that prompt is a native dialog outside any WebView's DOM --
exactly the same class of surface as `window.AppMageDialog`. The UI Controller protocol only talks to WebView JS
contexts; it has no way to see, read, or type into a native window. An
agent-driven flow that hits this prompt does not fail cleanly -- it
**hangs**, indistinguishable from the UI simply not responding, until a
human notices and either supplies the password by hand or kills the flow.
This is a real dead end today, not a hypothetical: any RPC action that
isn't either passwordless-elevated or authorized by group membership at
the daemon layer is currently unreachable by an agent without a human
standing by. Closing it needs one of: (a) extending the passwordless
PolicyKit/wheel-group pattern to cover more of the actions an agent
plausibly needs (same trust boundary already used for the installer, no
new mechanism), or (b) a deliberate, explicitly-scoped "agent may supply
credentials/consent programmatically for pre-approved scopes" channel --
which is a real security decision, not a default to reach for casually,
and should be designed alongside item 6 below (agent authorization
boundary), not bolted on ad hoc.

## Agent authentication: scoped, time-limited, revocable grants (not a new mechanism)

`OSElevationService` already implements the right primitive for this,
just scoped to app elevation today: `grantElevation()` issues an
HMAC-signed token tied to a server-side `activeElevations` Map entry
(`elevationId -> {scopes, expiresAt, ...}`); `verifyElevationToken()`
re-checks that map -- not just the token's own signature -- on every use,
so both TTL expiry and `revokeElevation(elevationId)` take effect
immediately and live, not just on reissue. This generalizes directly to
"agent-gated os-cfg auth" rather than needing a new trust mechanism:

1. **New scopes for os-cfg's own capabilities** (`ui.drive`, `ui.eval`,
   `rpc.call.*` or finer-grained per-RPC-class scopes), checked the same
   way `ALLOWED_SCOPES` already works.
2. **An `agentId` field on the grant**, not just `subjectUserId` --
   today's model authenticates the human account, not the caller. A
   caller-supplied identifier (self-generated UUID, or operator-assigned
   name) lets revocation target one specific agent instance even when
   several agents/humans share the same OS account, instead of revocation
   meaning "log the whole session out."
3. **Two layers, not one.** An os-cfg session grant is a coarse "may this
   caller issue UI/RPC commands at all" gate -- it does not replace the
   per-action elevation check underneath. A fully-granted agent still
   hits `OSElevationService`/PolicyKit on the specific dangerous action
   exactly as any other caller would, so a leaked or over-broad os-cfg
   grant doesn't itself become a skeleton key. Whether specific scopes
   get pre-approved passwordless authority (the same wheel-group pattern
   the installer already uses) versus staying interactively gated is a
   separate, deliberate decision -- not something this grant layer
   resolves on its own (see the interactive-elevation dead end above).
4. **Humans go through the identical grant, not a carve-out.** os-cfg
   today can't distinguish a human typing commands from an agent doing
   the same, so exempting humans reopens the exact ambient-access hole
   this design exists to close. The natural UX mirrors `sudo -v`: `os-cfg
   auth grant --scope ui.drive --ttl 1h` prompts once (interactively, or
   passwordless if the account already qualifies), caches the resulting
   token locally for the CLI to attach to subsequent calls, and it
   expires/revokes exactly like an agent's would -- same mechanism, same
   audit trail, different caller.

### Grant approval must be a human-only, structurally unautomatable step

A scoped grant is only as trustworthy as what approves it. The property
that made native dialogs a *problem* elsewhere in this doc
(the interactive-elevation dead end above) is the right
security boundary here: `window.AppMageDialog` renders outside any
WebView's DOM, so the UI Controller protocol structurally cannot see or
click it -- an agent has no path to interact with it no matter how
capable it is. A grant request (agent identity, requested scopes, reason,
TTL) surfaces exactly this kind of native consent prompt in the real
human's live session; only a human click drives `grantElevation()`.

Two things have to hold for this to be a real boundary and not theater:

- **No RPC-callable approval shortcut.** If an `ApproveGrant`-shaped RPC
  method exists on the same transport an agent's `rpc.call` scope can
  reach, the dialog is decorative -- the agent just calls that instead.
  Approval must originate only from the native dialog's own click
  handler wired directly into the daemon, the same way there is no
  "just confirm the password was right" RPC shortcut for the PAM prompt.
- **Depends on the interactive-elevation dialog problem actually being fixed first** -- an
  invisible/opaque consent dialog is worse than none, since whether that
  bug fails open or fails closed isn't yet characterized.

This has no equivalent for the OSPortal/cloud-fleet context (no local
human session to pop a dialog into) -- a remote agent's grant request
needs the same principle (approval structurally distinct from the
requester) realized as a portal-side admin approval surface instead, not
a local dialog.

## What would make an agent meaningfully more efficient than a human here

A human operating a GUI is bottlenecked by things that don't apply to an
agent at all, and today's `os-cfg` design still routes everything through
human-shaped bottlenecks even when driven by an agent. Worth calling out
explicitly, since none of this is "make the UI automatable" (already
true) -- it's "stop making the agent pay costs that only exist for human
perception/motor limits":

- **Declarative state-setting, not simulated interaction, wherever the UI
  is a thin view over real state.** Dragging a slider via synthetic
  pointer events to reach a target value is pure overhead when the
  underlying action is "set `strategy.useFreeSpaceBytes` to N" -- a
  direct `ui eval` already does this today ad hoc, but it should be a
  first-class, sanctioned pattern (a documented "state-setter" action
  type alongside click/type/etc in the controller vocabulary) rather than
  something an agent backs into by reading component source. Critically,
  it must still run through the same **client-side validation** the real
  UI enforces (e.g. the shrink-margin math fixed this session) -- a
  state-setter is a faster path to the same validated state, not a way
  to skip validation the UI would have applied.
- **Skip human-paced timers.** CSS transitions, debounce delays on text
  input, toast auto-dismiss timers, carousel intervals -- all exist
  purely for human perception and cost an agent nothing but wall-clock
  time today, since batches currently wait on real elapsed time /
  transition-end rather than being able to fast-forward past them. A
  "reduced motion / instant" mode already exists in most UI frameworks
  for accessibility reasons and is a natural hook to also drive agent
  speed, if this app's own components respect a similar flag.
- **Batch/fan-out across surfaces, not serialized one-at-a-time.** A
  human has one cursor; an agent operating several surfaces (e.g.
  checking three settings panels, or -- for fleet control, see below --
  the same action across many devices) has no reason to serialize those
  the way `os-cfg`'s current one-batch-one-surface model forces.
- **Structured state over pixel/DOM reasoning wherever possible.**
  Already mostly true (`inspect` returns structured attributes, not a
  screenshot) -- worth keeping as an explicit design principle as new
  surface is added, rather than defaulting to screenshot-based
  verification just because it's easier to wire up.
- **Event subscription over polling**, where `rpc events` already exists
  but isn't yet the default pattern batches use for "wait until X
  happens" -- worth auditing whether remaining polling loops (e.g.
  install-progress polling) could subscribe instead.

## Deployment contexts this needs to work across

Today's actual setup is narrower than the end goal: `os-cfg` runs on the
**host**, reaching into a guest VM over QGA, purely for development. That
is not the target architecture -- it's the current stand-in for two real,
different deployment contexts this design needs to hold up under:

1. **An agent running *inside* AppMageOS itself**, as the logged-in user
   (or a dedicated service account), talking to the local per-user Bun
   session transport directly -- no QGA, no host, no dev-mode detour.
   This is the nearer-term target and what most of this doc already
   assumes; the `development-mode` gate needs to become a real capability
   boundary (see item 6) specifically because this context means the
   gate can no longer double as "only reachable from a trusted host
   during development."
2. **OSPortal (cloud) agents controlling fleets of enrolled devices
   remotely.** This is explicitly a *different* transport problem, not
   solved by anything above: today's controller protocol assumes a live
   local session transport per device, which doesn't scale to "act on N
   enrolled devices from the cloud." This needs a network-reachable,
   per-device-authenticated remote-control channel layered on the
   *existing* Supernet/OSPortal device-enrollment identity (the same
   `/public/machine/enroll` trust relationship already used for
   provisioning/management -- not a new identity system), with fan-out
   semantics ("run this workflow on every device matching X") and
   per-device consent/audit as first-class, not bolted on. Flagged here
   as a required design constraint on items 1-6 above (e.g. the audit-log
   and authorization-scope work in item 6 should be shaped so it extends
   to a remote/fleet caller, not redesigned twice) -- but the actual
   remote transport is real, separate, follow-on work, not something to
   half-build inside this task.

## What's missing, organized by the concrete asks

### 1. Workflow/script discovery

Today, finding out "what batches exist and what do they do" means `ls
tests/ui/batches/` and reading each JSON file's steps by hand -- there is
no `os-cfg ui batches` (list) or `os-cfg ui describe <batch>` (steps +
what it asserts + what surface/uid it expects) command. An agent
currently has to already know a batch's name and trust it, or read the
file itself out-of-band. Needed: a listing/describe command, and each
batch file should carry its own `description` and `expects` (surface,
minimum uid mode, preconditions) fields the way RPC methods already do.

### 2. Atomic scripts composing into workflows

Batches today are already atomic (one JSON file, one surface, one
purpose -- `login-appmage`, `open-quick-settings`, `close-active-window`).
What's missing is composition: no way to say "run
`login-appmage` then `open-quick-settings` then `quick-settings-wifi`" as
one declared unit with shared context (e.g. the uid resolved once, not
re-passed to each). A `workflow` concept -- an ordered list of batch
references (plus optional bare `ui.eval`/`rpc.call` steps for glue logic
between them) with the same "every step's outcome is recorded, one
failure doesn't discard the rest" semantics batches already have -- covers
this without inventing new step primitives.

### 3. Recording agent-discovered sequences for replay

Nothing today captures "what the agent actually did" as a reusable
artifact. Every multi-screen flow this session was driven by hand-written
inline JS/batches invented fresh each time, then thrown away. The
`UiControllerRpc.runBatch` transport already carries a fully structured,
ordered step list with real outcomes -- the natural capture point is
`os-cfg ui eval`/individual `batch` calls optionally appending each
executed step (code, selector, args, and its real result) to a session
transcript file, which a human or the agent itself can later curate down
into a named batch/workflow. This is explicitly "record, then promote to
a first-class script after review" -- not silent auto-promotion, since a
recorded trial-and-error session includes dead ends and wrong guesses by
definition.

### 4. Error handling that can't silently do the wrong thing

The existing batch semantics (no selector match -> that step fails
explicitly, doesn't fall through to a different element) are the right
foundation, but the specific failure mode worth guarding against
explicitly is **acting on a stale document** -- e.g. filling a field that
looked present in a batch written against one screen, but the app has
since navigated and a same-selector element now means something
different (a real risk once agents start composing multi-screen
workflows without a human watching every step). Worth adding: an optional
per-batch/workflow "fingerprint" precondition (e.g. expected `document
title` or a specific marker element) checked once at the start of each
batch, failing loudly if the surface isn't in the state the script
assumes, rather than proceeding to click/type against whatever is
actually on screen.

### 5. Third-party app control

Everything above is scoped to first-party WebViews that embed
`UiController` voluntarily. Third-party GTK/Wine/Waydroid/Flatpak apps
have no equivalent hook. Out of scope for `os-cfg`'s current
WebView-controller transport; would need a separate mechanism (likely
AT-SPI/accessibility-tree-based, since that's the standard
toolkit-agnostic automation surface on Linux, or compositor-level
input-injection as a blunter fallback) -- flagged here as a real,
distinct gap rather than folded into this design, since the two need
different transports and different security models.

### 6. RPC surface discovery

No `os-cfg rpc list` / `os-cfg rpc describe <Method>` exists. Since every
method already declares `description` + a Zod `schema` via `@rpcMethod`,
this is close to free: a discovery command can import each `*Rpc.js`
module, walk its decorated methods, and print name + description +
the schema's shape (Zod schemas can self-describe their own shape closely
enough for this without hand-maintaining a parallel spec). This directly
answers "how does an agent search/understand/accurately call the entire
RPC surface" -- the metadata already exists, it just isn't exposed.
Validating params against the real schema *before* sending (client-side)
also turns "RPC parameters are invalid" (a real error this session hit,
from `reviewCoexistPlan()` stripping a required field) into something
catchable before the call, not after.

### 7. Security model for agent-driven calls

No new bypass should be introduced. The right framing, made explicit:

- **Nothing an agent calls through `os-cfg` should be able to do
  anything a human operator, acting through the same UI/RPC surface,
  couldn't also do.** The controller protocol drives the same buttons,
  the same RPCs, under the same elevation/PolicyKit checks -- an agent
  is a caller with the logged-in user's own authority, not a higher-
  privileged one.
- Today's `development-mode`-only gate is correct for where this is at
  right now (dev/CI/agent-assisted-testing use), but is a blanket
  on/off switch, not a capability boundary. Before any of this reaches a
  release image or an agent operates on a real user's live system
  unattended, it needs the same kind of explicit, scoped, auditable
  consent `OSElevationService` already has for elevation -- e.g. an
  agent-specific elevation scope (mirroring `ALLOWED_SCOPES`) rather than
  ambient access to every RPC once development-mode is on.
- Audit trail: `UiControllerRpc.runBatch`'s structured per-step results
  are already close to an audit log; formalizing "every agent-issued
  batch/rpc call, successful or not, is durably logged with what surface/
  method/params/result" turns this from debug-console output into
  something a user could review after the fact ("what did the agent
  actually do to my system").

## Suggested shape of the work (not committed to yet -- for the follow-up task)

Roughly in dependency order:
1. RPC discovery (`os-cfg rpc list`/`describe`) -- lowest effort, highest
   immediate value, no new protocol.
2. Batch/workflow discovery (`os-cfg ui batches`/`describe`) and workflow
   composition (ordered batch references + glue steps).
3. Fingerprint/precondition checking on batches, to prevent acting on a
   stale/unexpected surface state.
4. Session transcript capture for `ui eval`/`batch`, with an explicit
   "promote to a named batch" step (human- or agent-reviewed, never
   automatic).
5. Formal audit log for agent-issued calls, and a real agent-scoped
   authorization boundary distinct from the blanket development-mode gate
   -- required before any of this operates unattended on a non-dev image.
6. Third-party (non-WebView) app control -- separate research spike, not
   bundled into the same implementation pass as 1-5.
7. Declarative state-setter action type + a "reduced motion/instant" mode
   batches can request, so agent-driven flows stop paying human-perception
   costs (timers, transitions, simulated drag paths) for state changes the
   UI would validate identically either way.
8. Close the interactive-elevation-prompt dead end: extend the
   passwordless-PolicyKit/wheel-group pattern to cover more agent-
   plausible actions, or design an explicit, scoped credential/consent
   channel for the rest -- paired with item 5's authorization-scope work,
   not solved independently.
9. Design the authorization/audit work in item 5 so it extends cleanly to
   a remote/fleet caller (OSPortal cloud agents operating on enrolled
   devices via the existing Supernet identity), even though the actual
   network transport for that is separate, later work.

## Related

[[os-ui-controller]] documents the underlying transport/controller
protocol this builds on and should be updated (it currently says
"Arbitrary JavaScript evaluation is not part of the protocol," which is
now wrong -- `ui eval` exists and is in active use).
