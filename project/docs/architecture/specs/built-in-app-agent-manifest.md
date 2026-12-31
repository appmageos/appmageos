---
title: Built-In Application Agent Manifest
description: Generated application maps and co-located guidance for deterministic agent operation.
guide: architecture
version: 0.2.0
last_updated: 2026-10-14
maturity: preview
---

# Built-in application agent manifest

## Frozen application structure and authoring contract

[Application Structure and Control](../design/subsystems/web-runtime/app-spec.md)
is the authoritative implementation specification. Apps own complete folders:
manifest, layout, `src/client/components/` including the root component, optional
backend, vendors, assets, linked Markdown docs and tests. Desktop shell is one
source package with separate login/lock/user/native surface contexts.

Use plain-JavaScript `command(metadata, execute)` and `state(metadata, read)`
fields on the owning component. ComponentBase manages registration, context,
execution bindings and cleanup through the single execution engine.
No required Domain/Feature/CommandRegistry subclasses, static capability arrays,
separate AI-description files or backward-compatibility authoring API.

Canonical app-local Markdown serves agents/humans/code generation; typed API
references are generated from code. Test/review plans live in app-local tests.
Generate runtime `BUILTIN_APPS` and discovery views from package metadata.
Preserve command/RPC-first execution, exact live incarnation, readiness,
verification, permission enforcement, events and Experience Runtime Bridge.
Migration progress and existing-source sequencing are tracked separately, not in a
second permanent authoring contract. No automatic qualification claim.

## Shared tab closure amendment (2026-10-13)

Shared tab search uses `openTabSearch`, separate from a document
editor's Find operation. Authored menu visible/disabled/checked predicates are
evaluated at read/render/dispatch through one small shared flag reader; a function
object is never coerced into “disabled”. Failed predicates fail closed. No new
menu registry, callback inference or app-specific menu rewrite is involved.

The existing shell tab model stays authoritative. Publish `pinned` in live tab
metadata and expose `app.tab.pin.set` and `app.tabs.close-scope` through the existing
UiController command path. Pin input is an exact tab ID plus explicit boolean;
verify live pin state. Preserve pins during derived metadata refresh; explicit
incoming pin values remain authoritative. Do not invent a second session store.

**Every app with tabs has the jobs `pin-tab` and `close-several-tabs`.** The generated catalogue lists both commands
for each app with `tabsEnabled: true`; a window with `tabsClosable: false` offers and lists no closing of several tabs.
One host check and one live check serve all of them, and an app's `tests/qualification.json` names them:

- Host: `subsystems/web-runtime/apps/system-ui-server/tests/shared-tab-jobs.test.js`. It takes the apps from the
  catalogue, so an app without a case there fails.
- Live: `just test-app-script {instance} {uid} system-ui-server/tests/live/shared-tabs.live.mjs <app id>`. Each app
  needs its own passing run.

A tab counts as closed once it is gone from the window, because some apps close it by a command that ends a moment
later. `closeTabUnattended(id)` is the Assistant's close of one of several tabs: it never waits for a person and
refuses a tab whose work would be lost. An app with a question of its own (a running program, text in a page)
overrides it.

Bulk close snapshots its anchor, original target IDs and pinned exemptions.
Close sequentially, never overlapping asynchronous dirty prompts. Agent execution
refuses dirty document targets before any close, requiring separate save/discard;
human execution retains existing dialogs. Cancel or replaced target stops the
batch. Never adopt tabs created during an await. Verify exact target absence and
anchor/pinned preservation. This uses [sequential promise composition](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Guide/Using_promises),
not blocking I/O. Shared planning/execution serves both paths; no Intent registry.

Duplicate Tab is disabled where there is no implementation, not an enabled dead
event emitter. Supporting apps retain their typed domain operation/content
verifier; the shell does not guess document/URL duplication. Text Editor's
measured missing handler is repaired under TASK507.

## File publication and worker outcomes

The owning Files backend and background transfer worker share one unprivileged
atomic entry-publication helper. `refuse` uses Linux `renameat2` with
`RENAME_NOREPLACE`; `replace` has ordinary rename semantics, including type and
nonempty-directory errors. There is no stat-then-rename or silent no-clobber
fallback. Unsupported filesystem/kernel capability fails closed. The helper is
not setuid, is not a daemon or agent registry, and grants no access beyond the
session user's existing filesystem permissions. See the upstream
[renameat2 contract](https://man7.org/linux/man-pages/man2/rename.2.html).

Cross-filesystem transfers are separate copy/verification/removal work, never
silently implemented by the publication primitive. Background dispatch returns
an owned task ID, not completed file-operation success. Terminal per-path results
must distinguish published destinations, removed sources, failures and partial
outcomes. Missing sources, changed source data, cancellation, persistence or
finalization failures cannot be reported as successful completion. A transport
timeout during publication is `OUTCOME_UNKNOWN`, not permission to retry blindly.

Transfers use asynchronous filesystem work, retain pause/cancel and progress,
preserve symlink identity rather than dereferencing it, and do not recursively
delete newly created source entries. Owned installed fixtures must verify content
and both source/destination states. UI and agent verification consume the same
owning task outcome rather than only polling for a destination to appear.

## Cloud Sync popup contract

Application links use shared native-window readback after registry
launch/reuse, then dismiss only the originating popup. Missing, ambiguous or
replaced windows remain failures. This verifies native identity, not destination
readiness/view/folder; use the destination app contract for that. Files uses
`org.appmage.Files`, never `FileManager`. Human buttons and agent commands share
the path; launch failures stay visible. Cloud records/transfers are untouched.

### Background Operations popup

The Tasks popup is Background Operations, not project-management tasks. Its
borrowed `system_overlay` Feature must expose bounded opaque job identity,
local/system kind, observed status/progress and readiness without descriptions,
paths or arbitrary metadata. Canonical list/interaction failures stay unknown;
they cannot mean "No active operations". Backend events trigger canonical
refresh, and deactivation/destruction retire reads/listeners. Exact transient
dismissal uses the existing host contract, never a global close broadcast.

Pause/resume is not implemented for Root1 jobs and must not be advertised on
those rows. Later mutation coverage must bind exact job identity/status and
verify the owning backend effect; task model flags alone do not prove a worker
process stopped. Decision responses retain real elevation and typed interaction
ID/generation. Do not clear/remove real history merely to test. Read/navigation
coverage and process/decision mutation qualification remain separate gates.

The Feature exposes `desktop.tasks.state`, `.refresh`, `.job.control`,
`.history.clear` and `.interaction.respond`. Job operations bind ID, local/system
kind, start time and observed status, checked again by the owning RPC. They never
accept a caller-supplied PID. Backend readback verifies task-model state; process
termination/pause is not implied without separate producer/process evidence.
Local controls advertise only a real signal/callback mechanism. Signal/callback
failure must not first publish a paused/cancelled model. Root1 pause is absent.

TASK514 installed closure uses only an owned cooperative file-copy producer,
not PID signalling: a bounded nonzero source and empty private destination,
observed partial staging growth, semantic Pause followed by a stable staged
byte count, mounted Resume with renewed growth, then semantic/mounted Cancel
and owning terminal result plus stage removal/source preservation. Require free
space and no unrelated active job; restore unrelated history exactly and remove
only returned fixture task IDs. A completed copy before admission is a timing
block, not pause/cancel success. No native approval or global Clear History.

TASK515: checkpoint again before publication, including same-device moves.
Final source validation/publication and cross-device source retirement are a
noninterruptible commit phase. Existing pause/cancel capabilities are temporarily
unavailable; late requests fail closed rather than reporting optimistic state.
Controls return for remaining items. No new RPC or agent capability. A pause
before commit holds private staging even if all data bytes were copied, and
cancel removes that staging without publishing it.

A cooperative producer may publish `cancelled` while its confirmed
stop hook is being awaited. Treat that same task incarnation as cancelled
success, preserving its outcome metadata. Replaced objects/IDs/start times or a
different terminal outcome stay stale; failed/unconfirmed hooks still fail.
This does not weaken physical stop verification or admit persisted PID control.

Local durable history is also untrusted. Restore validates every
identity and bounds bytes/records before publishing anything. Corrupt JSON,
duplicates, controller-shaped properties and I/O failures stay unavailable and
must not be overwritten. Keep the service constructed for unrelated read-only
app consumers, but reject job inventory/mutations/persistence with typed
`STATE_UNAVAILABLE` until the file is repaired and the service restarted.
A genuinely absent file is a fresh store. Valid interrupted jobs become failed
on restart; persisted PIDs/callbacks are never resumed or used for signals.

History clear binds a SHA-256 revision of the exact terminal-task snapshot, not
an unbounded request payload or an instruction to clear whatever arrives later.
The UI and agent executor use that same snapshot; owning RPCs remove only its
bounded batches, preserve active/newly-arrived jobs and propagate partial failure.
Persistence is asynchronous, serialized and atomic; failure does not publish
successful removal. No task history is modified for installed tests without
explicit owned-fixture admission. A strict list option distinguishes unavailable
Root1 inventory from genuinely empty lists without breaking legacy best-effort
status consumers. Decision responses retain real elevation and backend generation,
check record/action again after approval, and never update a replacement popup.
Listener cleanup follows the owning socket/document lifecycle ([Node events](https://nodejs.org/api/events.html));
runtime file operations use the [asynchronous filesystem API](https://nodejs.org/api/fs.html#promises-api).

Features hosted outside their owning app may declare literal `ownerApps`,
`surfaceKind` and `surface` on the existing Feature object. Static extraction adds
those capabilities to that BUILTIN_APPS app's contract with their real source
and host surface. This does not launch/register a second app, import an unused
Feature into the app page, or imply the command is callable on the app window.
The agent must resolve its stated live surface and exact generation. Recording
stop/refresh are Screenshot capabilities hosted at `surfaceKind: shell`,
`surface: shell:panel`, matching Live UI identity rather than inventing a `panel`
surface kind. Ownership must
be explicit, validated against BUILTIN_APPS and never inferred from names.

Cloud Sync borrows the existing `system_overlay` ApplicationContract. Its
`activity`, `volumes` and `accounts` tabs are internal views, not URL routes.
State exposes exact popup identity, readiness, observed counts and bounded
drive/policy/home-sync IDs and enabled flags; never account credentials or
file contents. Coverage remains partial until installed mutation/launch jobs
are proven. Structured Storage RPCs remain the preferred domain path.

`desktop.cloud-sync.view.select`, `.refresh` and `.enabled.set` share the
human button executor. Every command locks requestId/generation in addition
to the controller incarnation. Pause/resume addresses a record kind plus its
observed opaque ID and expected prior enabled flag; missing, duplicate or
changed records fail explicitly. Verification rereads the authoritative
inventory and compares the requested record, never merely the mutation ACK.
This is a precondition/readback check, not backend compare-and-swap: unrelated
administrative writes may still race and must be reported as verification
failure rather than claimed atomicity.

Inventory RPC failures/malformed lists are unknown/error, never empty successful
inventories or "All Files Synchronized". New refreshes and popup deactivation
invalidate older replies. Backend events trigger the same canonical refresh,
not optimistic success. Recent-file presentation is bounded and stored labels
are rendered as text. Sync Now still reconciles only file sync, never backups;
completion must not be inferred from task admission. Actual transfer/account
jobs require authorized fixtures and remain separate qualification gates.

Promise aggregation preserves rejection ([Promise.all](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Promise/all));
the component's lifecycle epoch prevents late publication. Epoch invalidation
does not pretend to cancel an RPC already dispatched.

## Dock context menus retain their owning request

`desktop.dock.context.open` belongs to the existing panel ApplicationContract.
Select a mounted dock by applet ID plus its ephemeral dock instance ID, and an
actually rendered app ID. IDs are not translated labels or DOM positions. The
command uses the existing dock/desktop-root menu builder, not copied menu items.
The desktop builder is bound to an exact controller/generation, preserves the
origin requestId and rejects a changed builder before opening. Verify the exact
transient-host controller and mounted context-menu request/generation. Broadcast
admission is not success. A bounded deadline prevents late asynchronous builders
from opening after the command expires. Refuse an already-active user popup.
Shared `openTransientSurface` adds optional `requireIdle`, `expectedController`
and `notAfter` preconditions. They are rechecked after asynchronous anchor/host
lookup immediately before publication; legacy human requests omit them. Live
menu projection exposes existing action/record IDs and enabled/elevated state,
not private titles, script bodies or custom launch payloads.
Opening does not execute a menu item. Item operations require their own reviewed
execution/verification; owning RPC/Command remains preferred. Menu IDs derive
from existing action IDs, never label text. Human context events reuse the same
builder; no parallel desktop/dock application catalog is introduced.

## Bounded live-surface discovery

Quick Settings audio mutations must carry the active transient requestId/generation
in addition to the controller lock. A cached overlay WebView is not a popup
incarnation. Discover audio state/target through the shared feature contract;
operations use the existing SystemRpc/AudioEngine paths and verify authoritative
readback, not slider position. Volume is typed percent, mute is boolean; initial
volume range matches the human sliders (0–100). UI drag handling must coalesce
pending values and retain the final value, with no late writes after dismissal.
No microphone capture or wakeword changes are implied by gain/mute controls.

Panel overlay activation belongs to the panel's existing `openShellOverlay`
model, not a separate applet registry. Shared semantic execution must retain the
existing toggle behavior, propagate backend failures and verify the corresponding
transient host's actual state on an exact controller/generation. Highlight state
alone is insufficient. Hardware-changing applet operations remain owning RPCs
with normal permissions. `desktop.panel.overlay.toggle` implements this shared
path; host tests pass, installed qualification remains pending.

Desktop widget rendering clamps display geometry without mutating stored layout
records. Intentional drag/resize starts from displayed geometry and updates the
model through existing user paths. Lifecycle qualification must fingerprint the
full existing widget array (including duplicate IDs/order) and other layout
fields; per-ID maps and count-only checks are insufficient. Hydration/concurrent-save
preservation gaps remain open.
Automatic overlap presentation must likewise not mutate/save unrelated widget
or icon records. Explicit user layout commands remain durable operations.
Calendar default month/date is a presentation snapshot; only intentional
navigation/selection writes the existing model. Quick Links displays an empty
list without inserting `links:[]` into another user's saved record. Detached
renderer tests prove this invariant, not installed optional-content availability
or full semantic command coverage. Notes normalization remains separately pending.

Notes presentation is a weak per-record snapshot, not a persistence migration.
Closing a note archives its full record without automatically evicting older
archives. The gallery may show a bounded recent subset, but display bounds must
not become destructive storage retention. Future archive deletion needs an
explicit user operation; unrelated content must survive closing/restoring notes.

Dock pin mutations use the owning configuration service's strict read/locked
update boundary, not a cached/default-fallback read followed by a whole-list
client overwrite. Missing user files may inherit factory defaults.
Partial valid user files also inherit factory fields, while explicit empty
arrays override defaults. Display default materialization shares the save lock
and rechecks storage before writing; corrupt user files are not overwritten
merely to show a fallback display.
Malformed, oversized, inaccessible or symlinked user storage fails closed. The existing
display fallback reader remains distinct. File writes are atomic, and same-
process settings save/update callers share the canonical per-file queue.
This is not a cross-process CAS guarantee; stale whole-file clients and external
writers require separate version/conflict handling, not an invented success claim.
Exact `setAppPinned` may optionally name `beforeAppId` to place the target pin
immediately before an existing pin. A missing anchor is `STALE_TARGET`; self-
anchors or placement on unpin are invalid. This changes only the target app's
membership/position and preserves the relative order of all other pins.
Targeted Notes title/text setters require widget ID, workspace and selected
note ID (legacy child ID, or widget ID for a single note). A changed selection
fails `STALE_TARGET`; duplicate identities fail `AMBIGUOUS_TARGET`. Human inputs
and semantic setters use one canvas executor. Exact note state is opt-in through
a targeted state reader, never bulk desktop discovery. Setter verification is
explicitly UI model state, not a durable-write claim; installed tests must check
the owning settings RPC separately. Initial bounds are 512 characters for title
and 65536 for text, rejecting NUL. Targeted color/mode setters share the same
executor: colors yellow/blue/green/pink/neutral; mode note/todo. These verify UI
model state and refresh the existing mounted Notes renderer. Checklist commands
address an exact task ID in the selected note: create, set checked state, set
literal text and remove. Missing/duplicate targets fail; create rejects an
existing ID. Human controls share the same executor. Targeted state exposes a
bounded task list with total/truncation metadata, never bulk desktop content.
Verification reads exact task state, not merely the command result. These
checklist operations have passing shared-model/contract and installed VM tests. Entering checklist mode derives entries from current
plain text and preserves matching task identities/completion state; checking a
task alone must not reformat plain text. Archive restore uses
`desktop.widget.note.restore` with archived widget ID and current workspace.
It returns a newly allocated active widget ID, rejects missing/duplicate/stale
targets, and verifies saved content against the live restored record plus archive
absence. The existing gallery button binds this same command. Bulk archive
discovery includes bounded IDs/timestamps only, never titles/text. Host tests
pass. Installed default-VM round-trip coverage also passes for semantic restore
and the actual gallery button, preserving saved content and cleaning all owned
active/archive identities back to the original layout.
Derived checklist IDs stay stable across unchanged renders. A deliberate edit
materializes through the shared model path; legacy collections edit the selected
child without flattening or discarding siblings. Cached presentation invalidates
when relevant content or selection changes. Generic desktop listing still excludes
note content; targeted Notes command coverage is a separate gate. Widget markup
must escape record IDs and values for [quoted HTML attribute contexts](https://html.spec.whatwg.org/multipage/syntax.html#attributes-2),
not just text nodes. Benign quote fixtures test parsing without running scripts.

Notifications shares the `calendar` transient host, not an application route.
Its DND command must bind the controller and exact popup generations, use the
existing Notification RPC, and verify canonical state. Persistence/readback
precedes publication; failure must not update the human UI optimistically.
Bulk state exposes readiness, popup identity, DND and count only, not contents.
Bounded record discovery additionally exposes canonical notification IDs and
dismissibility, never titles/bodies. `desktop.notifications.dismiss` targets
one exact non-call ID through the shared human executor and verifies fresh backend
absence before changing the local model. Duplicate IDs fail explicitly. Replaced
card bindings are released before DOM replacement, and dynamic IDs are escaped
for quoted attribute contexts without changing stored semantic identities.
Other notification operations use their owning RPCs; DND slice qualification
does not qualify action/reply/dismiss/clear behavior or domain postconditions.

`desktop.notifications.clear` shares the human Clear All executor and removes
the canonical backend snapshot at dispatch. Its result identifies removed IDs;
verification checks their absence rather than requiring the entire list to stay
empty. Callers supply the exact `notificationIds` snapshot; the backend refuses
changed identities before deletion. Human bindings capture that snapshot at
click time. Fresh readback retains later arrivals. It is destructive to all records
present at dispatch; agent policy must not confuse it with owned single-record
dismissal. Host and safe installed synthetic-fixture parity passed.

Agent popover control uses the same borrowed shell application contract and exact
transient request/generation, not another registry. Its compact state exposes
confirmed assistant/avatar/wakeword flags and eligible phone-line IDs/policy
only; no account credentials, labels, prompts or provider configuration. Failed
reads mean unavailable readiness, never a guessed disabled state. Setting jobs
write only their owning leaf through existing RPCs and verify fresh canonical
readback; rendering does not imply persistence or wakeword recognition. Incoming
call policy affects only previously opted-in phone accounts, never grants agent
access, and requires the observed eligible-ID snapshot. Partial multi-line
failures remain failures and refresh observed state instead of claiming atomicity.
Human switches use the same commands. Launch jobs observe exact native window
identity before scoped popup dismissal; runtime app readiness and Settings
internal view are separate installed assertions. No broad dismiss-on-error.
Late settings events/replies cannot revive a hidden/replaced popup. Phone IDs
are bounded to 100 and require an actual opted-in service array. This work has
host synthetic failure/policy tests and installed avatar/launch parity evidence;
provider master-enable, microphone enable/recognition and real phone policies
remain separate installed gates. The whole Agent app/desktop is not qualified.
A fix covers a reproduced cold-start interaction: OsSystemOverlay owns initial
native mapping; avatar activation must not map/hide that same native surface or
reset its keyboard mode. Avatar input rectangles retain the existing region
manager. This is not a new native input-region architecture.

System Monitor overlay uses the same borrowed shell application contract:
`desktop.monitor.state` exposes readiness, exact popup identity, internal view,
bounded metric configuration and numeric snapshot fields (never process names).
`desktop.monitor.view.select` takes the active transient target and a declared
`performance|customize` view, sharing human tab callbacks and verifying the
same view/target. These are internal views, not routes. Settings mutation and
Task Manager launch share verified commands described below. Late metric subscription
responses must not revive a dismissed/replaced popup's state.
Host and installed state/view/human-binding checks pass. Actual
numeric metrics and CPU gauge parity were observed without changing settings.
Stored preference order/presentation fixes and configuration controls now have
host and installed evidence; launch/reuse passes.
The shared `DesktopMonitorModel` preserves known saved widget order,
deduplicates bounded IDs, accepts Boolean flags only, and derives translated
labels/icons from authored definitions rather than stored markup. Popup and
panel applet use the same projection; settings events are normalized too.
Reading never rewrites storage. Sampling intervals must match the owning
metrics RPC's 1000–10000 ms bounds. Host and installed preference reload/control
checks pass; adversarial input cases are host-only evidence.
Monitor configuration commands are `desktop.monitor.icons.set`,
`desktop.monitor.widget.visibility.set` and `desktop.monitor.widget.move`.
Each binds the exact popup target; widget operations use authored metric IDs,
Boolean `showApplet|showGraph` flags or `up|down`, never translated labels or
DOM positions. Human controls share the same candidate transformation and
executor. A write/readback failure must not publish or replace confirmed model
state. Verification compares persisted preferences and the requested field/order.
Cross-window configuration delivery is separately observed, not implied by a
local event emission. Existing localStorage remains the preference authority;
this does not introduce a new service or persistence backend. Installed checks
independently observed panel badge/icon changes and restored original raw storage
and both surface models. Boundary arrows stay disabled rather than being enabled
by a generic command binding.

A later change adds `desktop.monitor.task-manager.open` through the same borrowed
contract and mounted header button. Input is the exact transient target.
Launch/reuse remains owned by `DesktopAppRegistryRpc.launchApp`; its returned
window identity is observed before dismissal. Dismissal passes that target into
the existing transition-locked host callback, never an unqualified global close
event. Verification independently reads the exact native window/incarnation;
missing identity, ambiguity, replacement, cancellation and launch failure are
explicit failures. It does not claim operational application readiness from
window existence. Host checks and installed human/semantic launch/reuse pass;
the live test separately verifies operational app readiness and owned cleanup,
including human dwell beyond the focus-loss grace. Normal focus-loss dismissal may invalidate the popup
while an asynchronous launch is in flight; such a run fails honestly and may
already have launched a window, rather than retargeting another popup.

Calendar world-clock presentation validates up to 32 configured entries against
runtime Intl timezone support, ignores malformed entries, deduplicates valid
zones, and escapes localized labels. Invalid system zones fall back to the
runtime zone without rewriting persisted settings. This boundary has host
regression coverage and installed detached-renderer validation.

`desktop.calendar.panel.state` describes the passive calendar section's visible
Gregorian month/date, configured effective timezone and aggregate marker
availability. Days are not interactive controls; no month/day navigation is
invented. Use the existing Calendar application launch capability for interactive
calendar work. ISO civil dates are independent of localized glyphs; rendering
and marker requests use the same timezone-aware month model. Unknown/failed
marker data is explicit, not a fabricated zero event count.
Clock weather samples likewise belong to weak per-record runtime storage, not
layout configuration. Request location is captured without writing defaults;
zero coordinates remain valid. Responses for removed/changed records or malformed
weather are ignored. Existing persisted samples may be read without rewriting
them. Other widget content/render mutations require their own preservation proof.
The provider's [current conditions use periodically updated model data](https://open-meteo.com/en/docs),
so changing weather is not an intentional user settings change.

The semantic CLI accepts a `ui resolve` document directly, projecting only
execution target dimensions and omitting null optional identities. It requires
controllerInstanceId and positive generation; discovery metadata is not passed
as RPC execution input. Projection never re-resolves or silently retargets.

Window control has an additional native boundary: a UI controller generation
does not identify a compositor toplevel handle. Native snapshots carry
`nativeIncarnation`; window actions may supply `expectedIncarnation`, checked on
the Wayland dispatch thread immediately before issuing a request. A bounded
one-shot reply reports dispatch, never verified compositor post-state. Expired
queued requests are skipped; unknown timeout outcomes must not be blindly
retried. Independent compositor readback remains mandatory. This still
requires installed qualification and deterministic caller migration; legacy
human callers without a native lock remain permitted.

Static UI search/describe enumerates generated app commands, controls and states
alongside legacy batches. Lookup references are app-qualified
`<appId>:<commands|controls|states>:<semanticId>` to avoid cross-app collisions;
the returned capability keeps its original execution ID. CLI and Assistant use
one pure projection, not separate catalogs. Shell feature definitions in
`components/shell/*Feature.js` are statically extracted into the same UI shard's
`shellFeatures` with source/schema provenance and partial coverage. Lookup uses
`shell:<commands|states>:<semanticId>`; surface ownership remains `resolve-live`,
not inferred from a filename. These are not built-in applications or a separate
catalog.

Launcher grid activation uses `desktop.launcher.app.activate` with app ID and
the discovered result revision, rejecting stale/absent/duplicate identities.
The human grid button binds this same command. Normal owning launch RPCs remain
preferred for direct agent app launch. Verification checks the exact returned
window instance in tracked compositor state; native launches without that identity
are not declared verified. The mounted OmniSearch Apps-provider default action
has installed exact-window/readiness evidence; other provider effects
and secondary/elevated actions remain separately pending.
The current `handleOmniAction` path uses structured `OmniSearchRpc.executeAction`
but is not part of the revision-bound semantic result-command contract. Its
provider responses differ (app launch, clipboard text, domain effects), and a
generic `success` cannot verify every outcome. Until a shared outcome contract
is proven, agents discover the existing RPC and verify through the authoritative
owning subsystem; do not invent a public Intent registry or duplicate provider
callbacks into an agent catalog. Provider-returned clipboard text is not proof
of copy: the client awaits the existing permission-gated write, reports denial
or unavailability explicitly and retains the launcher on failure. Errors are
bounded codes in Live UI and a localized literal alert, not provider payloads or
private text. Positive native clipboard approval remains a separate human gate.
Launcher verification allows a bounded registration delay and honors the command
cancellation signal. Shared verifiers receive optional third-argument execution
context; old two-argument verifiers remain unchanged. Waiting never repeats launch.

`os-cfg ui surfaces --compact` requests `UiControllerRpc.surfaces` with
`detail: "compact"`. Listing preserves every instance, exact controller/window
identity, generation, readiness, current view/tab/record, route and Experience
session/project/entrypoint identity where present. It replaces command, control,
tab and menu inventories with counts; use `ui resolve` for a selected target's
capabilities. No listing resolves ambiguity or chooses a newest instance.
Default RPC/CLI output remains full for existing consumers. Both modes sort by
surface, window and controller identity. Unknown state remains explicit.

`ui wait-ready` polls compact registrations within its remaining time budget.
It locks the first observed incarnation even while loading; a replacement fails
`STALE_TARGET`, and ambiguity fails immediately. A timeout reports the last
readiness phase rather than equating DOM completion with operational readiness.

## Cached transient controls use two incarnation locks

Desktop app shortcut membership uses the existing Canvas Feature:
`desktop.shortcuts.state` discovers bounded app IDs in the current workspace;
`desktop.shortcut.app.present.set` resolves the authoritative registry and
sets/verifies persisted and mounted membership. Dock Add/Remove uses the same
executor. Ordinary DOM rerender is not a new live incarnation: guards check
contract retirement, controller generation, current workspace and cancellation.
This does not imply shortcut launch, file/drag or group coverage. Notification
details likewise keeps the existing RPC path; update details reaches the real
Settings `updates` internal view through its owning service/registry, not an
invented URL subroute. See the [UI controller contract](../design/subsystems/web-runtime/os-ui-controller.md)
for finite dock Close All snapshots and action/reply failure preservation.

A persistent shell controller does not identify the modal currently displayed
inside it. Screenshot borrows the existing overlay ApplicationContract, but
its mutations must additionally carry the active transient `requestId` and
`generation`. The host supplies a read-only identity callback; inactive or
replaced requests reject rather than operating a hidden or newer component.
Human bindings capture the current transient target through the same command
path. Discovery exposes that target with state. The controller/generation lock
and transient/generation lock are complementary, not parallel registries.
Owned fixtures refuse an existing active request and dismiss only their own
request. Screenshot capture accepts `copyToClipboard: false` to preserve user
clipboard state during agent/test work; human capture keeps copying by default.

## Verified exports must support no-replace creation

Capture/export commands creating a new user artifact must not rely on an
existence-check followed by replacement: another writer can create the target
between those operations. `FileManagerRpc.writeFileVerified` gains optional
`createOnly: true`. Its existing replacement behavior remains the default for
document saves. Create-only publication stages and fsyncs the bounded verified
bytes in the destination directory, then links the complete inode to the final
name without replacing an existing entry. A competing destination returns
`FILE_EXISTS`; there is no rename/overwrite fallback. Parent directory sync and
independent digest readback remain required. Camera must request create-only
publication for new photos/clips. Failed verification remains failure even if
an artifact was already published; tests own and clean that artifact explicitly.
See the [Node filesystem API](https://nodejs.org/api/fs.html#fspromiseslinkexistingpath-newpath).

## Non-interactive document loading

`OsAppShellBase.loadFile(path, { interactive: false })` returns a typed
document-read failure without opening or awaiting a native dialog. Human callers
retain their alert behavior by default. Failed loads must not append a tab or
schedule persistence. Invalid read content is an error, not an empty document;
a valid empty string is allowed. Semantic opens must use this mode to close the
metadata-check/read race.

## Architecture decision and implementation status (2026-10-04)

Quick Settings navigation is internal view state, not routing. The cached
component borrows its transient host's ApplicationContract; it must not register
a second controller or destroy the borrowed contract. `desktop.quick.view.select`
supports `main`, `power`, `wifi`, `bluetooth`, `language` and `pro-account`,
with live visibility and view verification.
Human Power/Back controls use that same executor. This navigational capability
never authorizes shutdown, restart, logout or suspend; those retain their owning
RPC permission/confirmation boundaries. Async scans reject results after
dismissal, cancellation or replacement navigation, never overwriting a newer
panel. Hardware/device operations remain incremental coverage gaps until
migrated and tested.

Launcher search/category are internal state in the transient-host contract.
The live snapshot carries result revision, query/category, loading/error state,
bounded app/result identities and available result action IDs (not private action
payloads). Replaced/dismissed searches cannot publish late results; query failure
is an error rather than verified empty success. Registry/search RPCs remain the
authoritative operation paths; launch/action binding migration is incremental.
Installed validation on 2026-10-04: `just test-desktop-live default 953 overlays`
passed Launcher query/category/state plus owned dismissal, Quick Settings
navigation and Calendar/System Monitor owned lifecycle. Constructor-path tests
cover the actual one-config component factory, not only prototype-only mocks.
Launcher launch/result actions and other desktop operations are not yet qualified.

Window lifecycle uses existing `DesktopWindowRpc.listWindows/performAction`, not
a second desktop command registry. Live tests create an explicit new window
instance and correlate its app/window identity with the compositor record.
Before every mutation, they recheck that record and the exact UI incarnation;
verification reads resulting compositor state instead of trusting dispatch.
Tests never close or mutate a pre-existing user window. These RPCs currently
lack a backend-enforced incarnation precondition; client rechecks do not close
that race and must not be advertised as atomic stale-target enforcement.

Dock pin/order mutation remains owned by `DesktopWindowRpc.setPinnedAppIds`.
Inputs are a bounded unique list of opaque application IDs, including external
app IDs. A successful acknowledgement requires completed settings persistence;
failed persistence must not update the service cache or broadcast optimistic
success. Verification reads persisted settings and mounted panel/dock state.

Widget lifecycle commands use the current workspace and exact widget ID.
Creation accepts only catalog types already installed; it delegates to the human
composer's existing creation helper. Removal delegates to existing removal,
including Notes archival behavior. These commands explicitly flush layout
persistence before acknowledgement; verification distinguishes persisted
membership from other unqualified widget-content operations. Commands never
select a newest/matching widget implicitly or disclose note/link contents.

The Media pilot validates **semantic UI automation**, not a separate agent-only
implementation or a promise to physically click every button. The approved
execution hierarchy remains:

```text
structured Command/RPC
  → shared application capability + semantic UI binding
  → raw UI automation only where no structured path exists
```

An agent discovers the generated app contract, resolves an operationally ready
live incarnation, executes a declared capability and checks its semantic result.
Human UI invokes the same domain handler. RPCs are preferred when they already
own persistence or OS behavior; semantic UI controls own navigation and
presentation state. A high-level job may combine both paths. Neither raw
selectors nor `eval` are required for the validated Media jobs.

**Evidence:** interactive default-VM tests selected Radio, searched for Mango,
clarified the ambiguous station, played Germany's MANGORADIO, changed the
visualizer, listed Indian stations via MediaRpc and switched to Radio Mirchi
Hindi. Playback was checked against AudioEngineRpc independently of UI dispatch.
After another agent restarted the session, the old live target was unavailable;
Media was reopened and a new incarnation resolved. This is representative
control evidence, not every-operation/every-app qualification.

| Shared layer | Current implementation | Remaining consolidation |
| --- | --- | --- |
| Feature-owned capability/state/events | `ApplicationContract`: validation, availability, bounded output/journal, deadline/cancellation, verifier and busy lease | Audit production bindings and cleanup against all shared helpers |
| App shell | `OsAppShellBase.attachApplicationContract`, menu `commandId`/typed input, disposal, live app context | Use component-owned helpers and automatic lifecycle binding; avoid per-app boilerplate |
| Components | `ComponentBase.bindCommand` and command-backed `DesktopComponentBase.button`, optional semantic descriptors, disposal and duplicate-ID guards | Migrate app bindings incrementally; installed/live parity remains per-app qualification |
| UI transport | Existing UiController exact target, readiness, commands/controls and generation checks; coalesced registration | Preserve operational readiness in CLI wait helpers, not just DOM readiness |
| Static generation | Source-derived declarations with provenance; package metadata generates BUILTIN_APPS | Extend extraction only for declarative shared bindings, never inferred callback semantics |
| Instance coordination | File-based requests/reports/reviews and exclusive reservations | Enforce admission in sync/restart tooling; cooperative files alone do not stop another agent restarting the VM |

The feature core and shell adapter are implemented. A complete base/component
migration is **not** claimed: existing low-level controls and callback-only
bindings still coexist. The next implementation pass consolidates these shared
layers before broad app conversion. Existing adapters are migration mechanisms,
not a reason to maintain two permanent capability systems.

### Shared-layer follow-up contract

Desktop coverage extends this same feature contract, not a separate catalog.
System-overlay state exposes the active component and its transient request ID
and generation, plus bounded cached-component readiness. Dismissal must specify
that exact transient identity and reject a replacement as `STALE_TARGET`, even
when a transition was pending. UI closure verification describes UI state only;
it must not claim backend/compositor acknowledgement. Window management, dock
configuration and privileged actions continue to prefer their existing RPCs.
Never expose arbitrary overlay props, conversation text or notification bodies
through generic desktop discovery. Panel identity and runtime applet instances
are separate from application identity and dynamic application tabs.
Desktop widget discovery derives from the existing canvas widget catalog and
layout. It exposes bounded IDs/type/workspace/geometry and installation state,
not sticky-note text or private quick links. Stored widgets, currently visible
widgets and installable widget types remain distinct. Discovery alone is partial
coverage: editing, persistence, timers, links and custom widget behavior require
their own command/state qualification before completeness is claimed.
Timer widget control uses explicit widget ID and workspace plus typed operations
for running, duration and reset. Human timer buttons and range input use the
same feature commands. Verification initially covers actual timer model/UI
state only, not acknowledged durable configuration persistence. Re-rendering
must release old bindings. Timer progression uses elapsed time, not the number
of refreshes; a UI refresh must never consume an unelapsed second.

The shared binding API is additive to feature API v1:

```js
component.bindCommand(element, { commandId, input, event, control, onError });
component.button(className, label, { commandId, input, control });
component.releaseCommandBindings(region); // before replacing region children
```

The component receives `config.applicationContract` explicitly (or owns an
attached contract). No global catalog is searched. `input` is JSON or a mapper
`({element,event,value,source}) => JSON`; `source` is `ui` or `agent`. Optional
`control` supplies stable presentation identity/role/operation, not another
executor. The adapter awaits the same contract execution and reuses its
verification. Missing verification stays unsupported. Rebinding and component
destruction remove listeners/subscriptions/registrations but do not destroy a
contract borrowed from the parent. Direct-bound elements are marked so delegated
markup binding cannot dispatch them again. Existing callback buttons remain a
migration path; new app capabilities use command-backed bindings by default.

Optional `onError(error)` observes human dispatch failures for UI presentation,
not execution or verification. It must be a function when supplied. Its own
throws/rejections are contained and logged; the semantic command remains failed.
Agent calls keep typed rejection and are not converted into observer success.
No observer means existing behavior is preserved. Do not expose raw backend
messages, private values or document contents through a generic error region.

1. Components declare typed commands and bounded state readers beside their
   callbacks. ComponentBase composes them through managed lifecycle.
2. Menus, hotkeys, helper-built buttons and markup bindings reference the same
   semantic command ID and typed input. They must not copy its executor into an
   agent handler. Markup and imperative rendering are both supported.
3. A simple control needs only a command reference and presentation semantics.
   Value-producing controls provide their input mapping; custom canvases/editor
   engines expose domain commands and explicit state rather than DOM internals.
4. Shared bindings derive enabled/visible/checked state where declared, propagate
   structured errors and dispose subscriptions with the owning component.
   Readiness includes loaded view data when an operation depends on it.
5. Existing `registerAgentControl` remains the low-level semantic-control adapter.
   Command-backed controls adapt their component definition rather than
   registering another executor. `bindCommand` and the command-object `button`
   overload are implemented with shared host regression tests. Supplying both a
   command control and a separate button descriptor is rejected as duplication.
6. Test shared behavior once, then each app's domain-specific supported jobs.
   Preserve localization-independent IDs, exact target/generation and independent
   verification. A successful command dispatch alone never proves the job.

### Media gaps discovered by interactive acceptance

- URL-based radio playback works, but loses station name/artwork/ID and marks the
  source as ordinary network media. Add a typed station-ID capability backed by
  the existing directory/resolver; retain radio/live semantics. Do not solve this
  with agent-written UI state or a second station catalog.
- Visualizer mode selection works and is verified, but native audio analysis is
  unavailable (`audioAnalysisAvailable:false`). Bars/oscilloscope are not proof
  of a real PCM-driven visualization. Reuse the existing AudioEngine boundary.
- VM restarts by another agent invalidate live UI targets. Reservations need
  tooling enforcement; do not silently retarget an in-flight operation.
- Open: instance transport fallback replaying nonzero-exit commands.
  This must be fixed before relying on non-idempotent automated test execution.

These gaps do not invalidate the shared architecture. They remain explicit
qualification work and must not be hidden by promoting Media to complete.

### Media decoder verification boundary

Media uses the existing AudioEngine service for background audio, including its
category/role and ducking policies. A private GStreamer worker supplies actual
bus state and position/duration queries and acknowledges pause, seek and rate
operations; no second audio service or BroadcastChannel command authority is
introduced. Its bounded JSON transport has deadlines and rejects concurrent
requests into one bounded, serialized queue. Native voice/notification/PCM paths are unchanged. Application state
alone cannot prove decoder seek/rate or audible output. Installed decoder and
failure tests are required before promoting this pilot to complete coverage.

## Purpose

Every built-in application and first-party system surface must have one compact
machine-readable manifest explaining what it is, how it opens, what structured
operations already exist, and where an agent should look next. The manifest is
mostly generated. It is not a second hand-maintained application registry.

For v0.2, generating a manifest for every `BUILTIN_APPS` entry is only the
starting point. The release requires an installed, verified control path for
**every supported user-facing capability of every built-in app**, not merely
the representative Settings/Terminal/Text Editor cases or a detectable launch
route. Structured Commands/RPCs may supply that path without one UI descriptor
per button; gaps require intentional semantic metadata or an explicit
unsupported capability record. Unknown callback behavior must never be
mistaken for full coverage. Experience uses the same discovery/target model
and structured Runtime Bridge, while machine-readable OS facts tell agents
the actual immutable/development profile and supported management boundaries.

The platform-wide `AgentSystemFactsRpc.getFacts` is deliberately not owned by
Settings or another app. `os-cfg system facts --json` is its CLI projection.
`AgentSystemFactsRpc.getFacts` is a global OS discovery RPC, not an
unowned app-domain method. Its generated contract must explicitly carry
`agentScope: global`; root/profile observations still come from the
current mount namespace and `/etc/os-release`, not a registry guess.
Operational availability is a separate observation from OS identity and
root profile. `PlatformRpc.getState` reads the existing bounded Root1
platform-capability state and is also global discovery; a missing or failed
response must remain unknown, not be backfilled from CLI help, the installed
source tree or static `BUILTIN_APPS` declarations. The system-facts result
routes an agent to this exact typed RPC only when a job needs hardware,
subsystem or machine availability, keeping the bootstrap compact.
The same global-discovery classification applies to the OS-wide Projects
workspace RPC, live `UiControllerRpc`, Experience session/Runtime Bridge
RPC and host `UpdateRpc`; none is a built-in app solely because an agent
can call it. `OSConfigurationRpc` is global shared shell/system settings
and explicitly owned by Settings for app discovery, as is the Settings
Updates panel's `UpdateRpc` dependency. `agentScope: global` is
provenance/discovery metadata only: raw UI eval, update restart, privileged
greeter settings and Experience project code retain their existing
runtime permission, validation and safety boundaries.
It reads `os-release`, the current mount namespace's root entry in
`/proc/self/mountinfo`, the boot's environment media (`live`, `portable`,
`installed` or `unknown`, from the availability resolver) and the runtime user's
XDG data root. Its `immutable-erofs`, `writable-development` and
`not-detected` labels are observations, not authorization decisions. Even a
writable dev root does not advertise `apt`/`pacman`, X11 or `sudo` as the
supported OS-management path. The installed agent bootstrap requests these
facts before app/OS work; Commands/RPC and Live UI remain the capability
truth for each operation. The mount parser follows the [Linux kernel's
mountinfo field contract](https://www.kernel.org/doc/html/latest/filesystems/proc.html)
instead of attempting a write probe. If multiple mounts are stacked at `/`,
the visible top entry is the one not hidden by another root entry's parent
chain; unresolved competing entries produce `unknown`, never a guessed
profile. What does not apply here, and why, is `AvailabilityRpc.list`
(`discovery.availability`). Agent discovery also points to the exact app contract, Action
catalog and Experience RPC surface rather than inferring availability from
source presence.

Retrieve one app without loading the whole catalog:

```bash
os-cfg contracts list apps --limit 30 --json
os-cfg contracts app org.appmage.Settings --json
os-cfg contracts describe rpc:OSConfigurationRpc.getSettingsPanels --json
```

## Frozen dependency order

Contract layers are completed and stabilized in this order:

1. **Commands:** the existing Commander tree is authoritative. Freeze command
   paths, arguments, options, descriptions and aliases before mapping apps.
2. **RPC:** extract decorated class/method identity, description, validation
   expression, ownership and source. Runtime validation remains authoritative.
3. **Application:** merge the built-in registry, component, launch route,
   owned commands/RPCs, source paths and co-located guidance.
4. **Static UI:** extract declarative app commands, menus, hotkeys, tab
   behavior, forms and controls after their shared base-class contract is
   finalized.
5. **Live UI:** overlay current surface instance/generation, visibility,
   enabled state, value and readiness. This is runtime state and is never baked
   into the build manifest.

Later layers reference earlier stable identifiers and may not duplicate or
silently rename them. An Action chooses and executes the best available path;
there is no separate public Intent registry between Actions and Commands/UI.

## Component authoring and shared execution

Commands are callable capabilities; Controls are UI bindings; Actions remain
planning/policy wrappers. No Operation/Intent registry is introduced.
The frozen source API is documented in
[Application Structure and Control](../design/subsystems/web-runtime/app-spec.md):

```js
setValue = command({
  id: "counter.set",
  description: "Set an exact counter value", risk: "local-write",
  inputSchema: { type: "integer", minimum: 0, maximum: 100 },
  verify(value) { return this.value === value; }
}, function (value) {
  this.value = value;
  this.updateDisplay();
  return { value };
});

readState = state({
  id: "counter.state",
  description: "Read current counter"
}, function () {
  return { value: this.value };
});
```

ComponentBase discovers marked fields after construction, binds the owning
instance and registers scoped capabilities. Direct component invocation and
agent dispatch use the same engine. Applications do not manually construct or
attach registry subclasses. Child instances compose through managed lifecycle.

Input/result schemas, bounded state/event journals, deadlines/cancellation,
availability, execution lease and verifier results remain engine responsibilities.
A command without verification is explicitly unverified; false verification is
`VERIFICATION_FAILED`. Cancellation does not imply rollback or permit uncertain
writes to be retried. State readers expose deliberate serializable summaries.

Buttons/forms/menus/hotkeys reference `commandId` and typed input; the shared
binding handles availability, error presentation and cleanup. UI callbacks that
implement business behavior must not create a second agent executor. Ordinary
rendering/layout/hover/helper code is not automatically an agent command.

### Media pilot feedback (incremental API review)

Record findings here before declaring the reference complete. A passing
scenario is not evidence of complete coverage.

| Finding | Classification | Response/evidence |
| --- | --- | --- |
| Function-valued menu disabled state was interpreted as truthy | Shared binding gap | Command references/availability moved into OsAppShellBase; regression tests and re-sync required |
| UI wait-ready returned loading app | Existing CLI readiness gap | Live scenario resolves operationally ready exact target; do not equate controller registration with app readiness |
| Media audio uses native AudioEngine daemon, video uses HTML backend | Verification boundary | Test actual backend acknowledgement, not a stub/model-only playing flag |
| Current-view selection does not imply library data finished loading | App state/readiness gap | Add explicit per-view loading/error state before claiming loaded-view success |
| Queue identity is currently an index | Domain concurrency gap | Queue mutations require queue revision + exact item identity; no stale index retargeting |
| Radio network/hardware/locale coverage cannot be inferred from local audio test | Qualification gap | Separate applicable tests; report blocked/unavailable cases explicitly |
| Library/playlist operations already exist as owning RPCs | Avoid duplicate API | Keep those RPCs authoritative, connect UI via feature-owned handlers only where needed |

`just test-media-live <instance> <uid> [synthetic|guest-fixture-path]` exercises
the installed semantic transport using the same IDs/schemas. It uses bounded
readiness resolution, exact generation assertions, state/event checks and
restores volume/repeat/shuffle/view settings. Synthetic audio refuses to
interrupt active playback. It does not prove audible speaker output or every
Media job. Fixtures are retained under a clearly named temporary directory
for failure diagnosis.

State definitions have `id`, `description`, `inputSchema`, `read`, optional
`subscribe`. Readers return deliberate, serializable summaries, not arbitrary
component/DOM dumps. Existing model events call a state definition's subscribed
listener; there is no second backend event pipeline or duplicate model store.
Bounded state queries supply large document/queue/library data on demand.

Component ownership applies to playback too:

```js
setVolume = command({
  id: "playback.volume.set", description: "Set playback volume", risk: "local-write", everyday: true,
  inputSchema: { type: "number", minimum: 0, maximum: 1 },
  verify(value) { return this.playback.state.volume === value; }
}, function (value) {
  return this.playback.setVolume(value);
});
```

This verifier proves application volume state, not audible output. Read bounded
playback state through a component-owned `state()` callback. Backend events use
the existing model subscription, not another AI-only event pipeline.

API v1 accepts a deliberately bounded JSON Schema subset: object properties,
required, additionalProperties:false; arrays/items/maxItems; strings/maxLength;
finite numbers/integers/minimum/maximum; booleans; enums. Unsupported keywords
fail definition validation rather than being silently ignored. Inputs/results
are bounded, serializable JSON. Default execution deadline is 10s, maximum 30s.
Deadline/cancellation does **not** roll back mutations or forcibly stop an RPC:
handlers must cooperate with AbortSignal; timed-out work retains its execution
lease until settled, preventing overlapping mutations. Never automatically
retry uncertain writes. Revisions are domain preconditions, not a global UI
revision invented for every app.

The UiController adapter exposes definitions as normal semantic commands;
state reads and event-journal reads are read-only commands in the same catalog.
`app.state.read` and `app.events.read` are adapter commands, not a parallel
agent catalog. An agent reads only a state that declares what it holds
([app specification](../design/subsystems/web-runtime/app-spec.md) §11.3.3). Execution uses existing exact window/controller/generation
resolution. Generation must still match after execution and verification;
there is no silent retargeting. Runtime state/read operations do not override
RPC authorization or imply permission to mutate.

Notifications include contract incarnation, monotonic sequence, state ID and
type `state.changed`; the transport additionally carries live target identity.
Subscriptions are opt-in. Journal retention is bounded; a stale cursor returns
`gap:true`, requiring fresh state. App close disposes all subscriptions and
bindings. High-frequency position updates are not journaled by default; read
position on demand. Reconnection invalidates the exact live target/cursor.
IDs/enums are locale-independent; accessible labels remain localized. Never
use translated labels or DOM position as command identity.

Generated static metadata must derive declarations and their source paths;
it must not infer semantics from handlers. WebMCP/MCP may adapt this core later,
without duplicate definitions or requiring experimental browser support.
WebMCP's tool/schema/cancellation model informs this API, but its current
[Community Group draft](https://webmachinelearning.github.io/webmcp/) is not
a stable WebKit dependency. Standard native HTML/ARIA states remain useful
control metadata, not proof of domain completion.

### Per-app migration and testing contract

Media is the reference pilot. Do not bulk retrofit apps
until the pilot passes review. Contributors migrate separate bounded app assignments, one at a
time, preserving its model/render behavior, consolidating duplicate agent-only
handlers, and reporting evidence for review.

Maintainers retain complex/shared-layer work and review every completion.
Workers must have disjoint allowed paths; shared API changes, generated output,
PM status and commits remain with the maintainers. Default-VM tests are serialized
with sync/restarts. An app assignment may begin source inventory/host tests while
waiting for shared-base acceptance, but must not freeze a private substitute API.

Every app migration includes a supported-capability inventory and risk-based
tests, **not just web automation**:

- shared/feature unit tests: schemas, availability, state, verification,
  cancellation, invalid input and subscription cleanup;
- backend/domain tests where touched: RPC validation/authorization, persistence
  read-back, concurrency, external failures and bounded workloads;
- component bindings: human UI and agent paths invoke the same capability;
- live integration: exact instance/readiness/generation, representative jobs,
  backend-driven updates, failure/reconnect and relevant lifecycle;
- app-specific tests: e.g. Media decoder/backend playback; editor engine
  revisions/undo; file operations atomicity; privacy/elevation boundaries;
- i18n checks and representative alternate locale/RTL where UI bindings change;
- existing relevant suites and deterministic contract generation/drift checks.

Use synthetic/local fixtures and isolated user files. Shared stubbed models are
unit evidence, not live qualification. Independent assertions are required
where a command and its verifier could share the same defect. Playback flags
do not prove audible output; screenshots do not prove persisted files. Report
skipped/unavailable hardware or backend checks explicitly. Record app-specific
bugs as tasks before fixing them. Only maintainer
review promotes coverage or task completion; no broad complete label based on
several passing scenarios. Keep source/deployed digests and failures with the
report. A meaningful regression or need for broad unrelated rewrites stops
that assignment. No OS rebuild is needed for this development pass.

## Route and internal state are different

An `OsAppShellBase` route is normally the application's launch/entry route.
Internal navigation remains application state; it must not be forced into the
URL model. Contracts keep these namespaces distinct:

- `routes`: real URL routes understood by `LayoutEngine`;
- `views`: internal panels or modes such as Settings `wifi`;
- `tabs`: static tab behavior; actual tab instances are live state;
- `records`: dynamic domain items only when they have meaningful identity;
- `controls`: stable semantic controls and their required state/value;
- `readiness`: whether the application, view and live controls are usable.

The frozen state vocabulary is therefore `route`, `view`/`panel`, `tab`,
selected `record`/`item`, and semantic `control`. For most
`OsAppShellBase` applications, `route` is only the entrypoint; all remaining
navigation and selection are internal live application state.

Thus Settings is `{appId:"org.appmage.Settings", route:"/settings",
currentView:"wifi", controlId:"wifi.enabled"}`. `/settings/wifi` is not
invented unless `LayoutEngine` actually declares it.

Settings is the representative internal-view case. A live
`settings.panel.open` semantic command takes a panel ID from the generated
Settings view list and remains bound to the exact window/controller/generation.
Its dispatch waits for that panel's own loading transaction and returns
`ready`, `locked`, or a typed failure; setting `currentView` or dispatching a
sidebar click alone is not semantic success. An admin-locked panel may be
successfully opened as a visible locked view without implying elevation or
permission to change it. Normal sidebar/URL entry behavior remains unchanged.

Calculator is a small non-document example: `/calculator` remains its launch
route while scientific mode, history visibility, current formula/result and
history records are internal state. Its co-located `calculator.evaluate`,
`calculator.clear`, `calculator.scientific.set` and
`calculator.history.set-visible` commands reuse the existing calculator
engine and view callbacks. An evaluation command accepts a bounded expression,
rejects invalid input before modifying display/history and verifies the exact
displayed formula/result. View-mode commands take booleans, are idempotent and
verify actual mode state. These are semantic capabilities, not invented URL
subroutes or a second expression parser; dynamic history entries are Live UI
records, not static controls. A history listing is a bounded live-state
snapshot, and selecting one requires its exact index/formula/result to still
match; a changed list fails stale. Clearing history verifies zero entries.
Installed behavior and the full Calculator job
inventory still require qualification before this app passes the 0.2 gate.

The registry/layout completeness invariant is source-checked: every shipped
first-party application `*-layout.js` must have exactly one route-bearing
`BUILTIN_APPS` entry and an existing component source. Desktop, login and lock
layouts are native/shell surfaces rather than applications; route-less tool
components such as Screenshot are valid registry entries without app layouts.
This catches the Calculator omission without creating another maintained app
list or counting external XDG applications as built-ins.

Text Editor is a document-tab case. Its `/text-editor` launch route does not
encode the active document. `text-editor.find` requires one live loaded tab,
uses the existing CodeMirror or TipTap search routine, bounds query/document/
match work, and verifies the active tab, literal query, search-panel state and
current match snapshot. If the tab changes before verification it fails stale;
large or highly repetitive searches fail explicitly before altering search
state. Ordinary keyboard Find and prior search behavior remain available.
File-content writes may prefer the owning file RPC or authorized direct
project-file edit; a Save menu dispatch alone cannot prove durable persistence.
The existing `org.appmage.text-editor.save` Action references `document.save`:
that ID must be a real live app command, not merely a static menu ID. For an
already-path-bound document tab, the semantic Save path must lock the tab and
path, require that exact path as a typed operation value/Action parameter
(visible in the approval preview), use the existing `saveFile` callback,
require its explicit write outcome,
read the file back through the owning FileManager RPC, and verify the same live
tab is clean. Untitled tabs must not open an unpreviewed Save As modal from
this command; they require a separate reviewed destination workflow. A
read-back mismatch or changed tab is failure, not a dispatched-save success.
Normal human Save retains its existing failure dialog; semantic Save reports
a typed failure without leaving an agent operation waiting on that modal.
The shared semantic-UI Action adapter must refuse a surface that lacks exact
window/controller/generation identity or belongs to a different owning app,
even if a coincidentally named command exists there. The Action's app owner
and exact live incarnation are preconditions, not hints for newest-window
retargeting.

Terminal's `org.appmage.terminal.new-tab` Action similarly targets
`terminal.new-tab`: that must be a live registered command, not only the
existing menu ID. It should call `TerminalPanel.newTab()` and verify the new
live session ID exists and is active on the same panel/incarnation. Dynamic
terminal sessions remain Live UI tabs, not static app routes or copied Action
catalog entries.
The immutable Action catalog is source-checked against generated app
contracts: every semantic-UI Action's target ID must belong to its declared
built-in app, and a command target must be extracted from an actual runtime
`registerCommand` call rather than a menu-only stable ID. A generated static
match is necessary but not installed qualification; the live generation and
post-state still need end-to-end evidence.

Shared RPC ownership may name more than one built-in app when those apps
actually call the same service. `FileManagerRpc` is used directly by Files,
Calendar, Photos and Wallet, and through `OsAppShellBase` document
methods by Text Editor, Office and Draw. Its explicit `ownerApps` metadata
lets per-app contracts reference the same existing typed RPC methods. This
is *discovery/provenance*, not a new permission grant, separate file API,
claim that every file operation is a supported workflow for every app, or
license to write immutable host paths. Runtime schema, Unix identity and
authorization remain authoritative; agents should request one focused RPC
description and verify the resulting user-owned file state.
Media's current local-file picker follows its resource-picker/playback path,
not direct FileManager RPC ownership; delegated app file paths must be
re-reviewed instead of preserving stale ownership metadata.
The singleton Assistant's `AiAgentRpc` similarly declares
`org.appmage.Agent` ownership, deriving its existing conversation,
thread, backend and approval RPC references into that built-in app's
contract. Dynamic thread/approval IDs are live user state; an approval
method in discovery is not permission for an agent to approve its own
tool request or proof that a submitted conversation turn completed.
`AppCenterRpc` likewise declares `org.appmage.AppCenter` ownership: its
provider/app ID operations derive into the app contract, while provider
identity, install/elevation requirements, asynchronous task results and
installed post-state remain runtime facts. An owned RPC is neither a host
package-manager shortcut nor a blanket permission to install apps.
Before an app can be reviewed as complete, a source-only ownership audit
must compare literal client RPC call sites (including statically imported
app-owned subcomponents) with the generated RPC/app association. This audit
reports unowned or undeclared method references with file/line provenance;
it must **not** infer ownerApps, permissions, supported jobs, or callback
semantics. Calls through dynamic dispatch and shared generic bases remain
explicit coverage unknowns until a source reviewer accounts for them.
The first audit exposed a real Calendar `.ics` launch bug: its client used
`FileManagerRpc.readFile` with the obsolete `path` key and called an absent
`CalendarRpc.importIcsStream`. Correcting this must reuse the currently
decorated `readFile({ filePath })` and `importIcs({ icsContent,
targetCalendarId })` contracts; neither the generator nor the audit may
publish the old call as a supported capability.
The source audit must distinguish an explicitly **global OS RPC** from an
app-owned domain RPC. Global scope is declared in the owning RPC source
(`static agentScope = "global"`) and is extracted into method metadata;
it is not inferred from class names or the absence of `ownerApps`.
Global calls may appear in many app clients without adding each app to
`ownerApps`. A domain RPC without global scope still needs reviewed
ownership. Global scope affects discovery/audit classification only;
Zod validation, caller identity, elevation/polkit and permissions are
unchanged. An RPC can have both global scope and focused app ownership
(for example Settings' System RPC references) without conflating the two.
For a multi-domain RPC class, an explicit literal `ownerApps` array on an
individual `@rpcMethod` overrides the class default **for discovery only**.
This avoids crediting every `SystemRpc` method to Print Queue or Scanner.
The same narrow ownership applies to Open With's MIME association flow and
Task Manager's metrics/process flow; neither application inherits unrelated
global desktop/system methods merely because it calls a shared RPC class.
The decorator's Zod schema, execution and authorization remain authoritative;
method ownership is not an agent permission or runtime validation bypass.
Installer's post-install reboot/power controls use the existing global
`DesktopSessionRpc`; this session action must be classified as global OS
control, not duplicated as an Installer-owned RPC. Its `requestAction`
admission does not prove that reboot/poweroff completed; destructive
actions remain subject to the existing session/polkit boundary.
Machines' workload-to-Blueprint UI must call the decorated
`MachinesWorkloadRpc.saveAsBlueprint({ id, blueprintName, scope })`, not the
obsolete `exportBlueprint` name. Machines' embedded console uses the same
current-user PTY RPC as Terminal; both apps explicitly own that shared
domain dependency in discovery, while PTY user isolation and bounded
input/output rules remain unchanged.
Phone's call UI uses the canonical `VoipRpc` per-user call state and
`AccountRpc` service default mapping; Settings' Phone/Online Accounts panels
also use those account and VoIP methods. Both RPC classes therefore declare
their reviewed first-party owners rather than being guessed from names.
Dynamic call/account IDs are live user state, not app routes or static
controls. A dial/answer/transfer/agent-attach admission must be verified
against the exact canonical call ID and state; external communication and
agent-media permissions are unchanged by discovery metadata.
Generated RPC entries must copy an explicitly declared decorator
`permission` string as source-derived metadata; omit the field when
not declared to keep the shard compact. Absence of a decorator
permission is `not-declared`, not evidence that the method is safe,
unauthorized, or globally callable: routing identity, capability checks,
polkit and higher-level Action approval still decide admission. This
metadata is documentation/discovery only and does not replace the runtime
`rpcMethod` permission check.
`ChatRpc` is an app-domain RPC: its literal client calls and decorated
methods are owned by `org.appmage.Chat`, not globally scoped. Source
ownership helps discovery but cannot collapse local message persistence,
provider queueing and recipient delivery into one success signal.
`ContactsRpc` is source-used by Contacts and four consumers of contact
identity (Calendar, Chat, Mail, Phone). It may declare those exact built-in
owners so each app can discover the same typed contacts methods, while
each app's supported-job review still narrows which operations it uses.
The source audit also found stale Contacts client calls for starring and
batch list assignment; those must call the existing decorated
`setFavorite` and `batchSetListMembership` methods. Contact create/edit
requires a separate model-level review before claiming complete coverage.
That review must bind the editor's local-only save to existing typed
`createContact` or `updateContact`, never publish its obsolete
`saveContact` string. The editor's free-text note is normalized to the
array schema; the organization field is preserved on both create and
update. A selected non-local source must fail explicitly rather than
silently creating a local contact. After saving, the aggregate contact
and requested fields need read-back before semantic success is claimed.
The human editor must show only the currently supported local destination;
editing a cloud-backed aggregate is a local override, not a write into
the provider address book. Its backing store still rejects an explicit
non-local target from programmatic callers.
The typed update schema is partial: omitted local fields must survive
`updateContact`. Only fields explicitly present in the validated payload
replace their corresponding local rows; an explicit empty array clears
that field. A one-field agent update must never implicitly erase name,
phones, emails, organizations or notes.
`MailRpc` is an app-domain surface used by the Mail window and store.
Its explicit `org.appmage.Mail` ownership derives typed mailbox, message,
draft/outbox and folder methods without inventing a new Mail control API.
Outbox acceptance and remote delivery must be verified separately; an
agent may never infer recipient receipt from a successful RPC dispatch.

Files is the folder-tab case: `/files` is the entry route, while the selected
directory and tab are live internal state. `files.navigate` should take a
canonical absolute directory path, call the existing `navigateTo`, and verify
that the same tab/path has completed its *own* `listDirectory` transaction.
The shared UI must not paint an old result after a newer path/tab wins. A
failed listing is an explicit failed load, not a successful address-bar change;
ordinary human navigation retains its existing error presentation.

## Semantic identity and live incarnation

Native window tracking currently extracts instance identity from the native
title before the AppMageOS app suffix. Shared native
create/title-notify and JS title updates must therefore retain that identity, including
singleton windows. Browser-visible titles may omit singleton metadata, but must
not erase the native identity. Do not infer a missing identity from app policy
or pick the newest app window. Host Rust/JS regression checks and installed
default launch/reuse pass, including actual human dwell, operational Task Manager
readiness and owned cleanup.

Semantic identity is durable across rendering and reconnects:

```text
appId + view/panel + optional tabId + optional recordId + commandId/controlId
```

Live identity is ephemeral:

```text
windowInstanceId + controllerInstanceId + generation + readinessPhase
```

`controllerInstanceId` is a transport identity, never a persistent identifier.
Resolution starts with semantic identity, must produce exactly one live target,
then locks execution and verification to its controller instance and generation.
Zero matches returns `TARGET_NOT_FOUND`; multiple matches returns
`AMBIGUOUS_TARGET`; insufficient readiness returns `TARGET_NOT_READY`; any
generation change returns `STALE_TARGET`. It is forbidden to choose the newest
matching surface for deterministic execution.
Every first-party controller, including desktop, panel and login surfaces that
do not extend `OsAppShellBase`, transitions from `loading` to `ready` only on
`ApplicationClient.onReady`/module initialization. Browser
`document.readyState === "complete"` is diagnostic transport metadata and does
not establish operational readiness. App-specific initialization may retain a
more precise readiness phase until its own required adapter or view is usable.

An exact controller target that disconnects and is replaced in the same
`surface + windowInstanceId` lifecycle also returns `STALE_TARGET` after the
new incarnation registers. A target with no live replacement returns
`TARGET_NOT_FOUND`; a different window is never treated as its replacement.

The installed per-user session registers these targets in production as well
as development. Authenticated same-user callers may resolve and execute only
registered semantic commands/controls through the bounded RPC; raw selector,
batch and `eval` dispatch remains development-only. The server audits exact
semantic target, ID, generation and verified outcome without logging operation
values. Domain RPC and polkit checks remain authoritative for privileged
effects. Cross-trust-boundary remote control requires additional consent and
application-scoped policy, not an implicit expansion of this local contract.
Each live registration exposes one normalized copy of commands, controls,
tabs, menus and selection state. It must not also return the original nested
registration payload: duplicating a menu-heavy app wastes model context and
creates two apparent authorities for the same live state.

Exact-target resolution is progressively disclosed. Its default compact
projection returns the locked identity/generation, route/view/readiness,
current tab/record, live command and control summaries, tab instances, and
only menu revision/coverage/count. Full menu entries are opt-in because one
menu-heavy application can otherwise consume thousands of tokens. A caller
that intends to use the opaque `app.menu.invoke` fallback requests menu state
explicitly; the server still re-resolves the token during approval/execution.
Diagnostic callers may explicitly request the full live registration. The
projection changes response size only, never target matching or generation
locking.

## Build-time generation

`just agent-catalogue` generates the application/static UI sources alongside CLI/RPC
sources (all in one file, `catalogue.json`) from canonical package manifests and helper-marked component source.
`BUILTIN_APPS` is a generated runtime projection, not a second editable registry.
Internal views use explicitly authored component/panel metadata, not invented
routes. RPC ownership uses package ownership and explicit shared-owner declarations.

Output is sorted, deterministic and installed as
`/usr/share/appmage/agent-contracts/catalogue.json`; `--check` rejects drift without writes.
App records contain identity/launch/component source, URL routes, distinct
views/panels, command/RPC references, Markdown doc references and explicit coverage.
Literal extraction never executes app modules or guesses callback semantics.
Unknowns remain `not-detected`, `partial`, `dynamic-only` or `authored-missing`.

Generation must understand package boundaries, linked docs and app-local tests.
Live readiness, values, tabs and runtime incarnations are runtime overlays only.
App-specific source and declared dependency fingerprints bind evidence; unrelated
app edits must not automatically invalidate every app's proof.

## Built-in Assistant parity with CLI agents

The built-in Assistant must not depend on a private application-control map.
Every Assistant turn loads only the read-only installed `agent.home` router
into its system context, alongside the user's configured assistant prompt;
it then uses the discovery tool for observed facts and one relevant topic.
The router also distinguishes authorized same-user direct project-file edits
from Projects coordination operations, matching installed `~/agents.md`;
the Assistant's existing file-tool grants still govern direct edits, and
Projects claims/revisions/doctor remain the shared-work path.
If the vendor guide is unavailable, a small fail-loudly-labelled fallback
directs it to facts/docs discovery rather than inventing OS conventions.
Its bounded read-only discovery tool reads the **same installed** generated
contract shards, routed docs manifest, observed OS facts and live
`UiControllerService` targets that `os-cfg` exposes. It lists summaries or
reads one exact reference; it does not preload all 779 RPC definitions into a
model turn. Its separate approval-gated semantic execution tool requires a
previously resolved exact `controllerInstanceId + generation` and invokes the
shared `UiControllerService.executeSemantic()`. The server's stale/ambiguous/
readiness and verification rules remain authoritative. A dispatched operation
without a supported semantic verifier is reported as **unverified**, never
as a completed user outcome; an owning RPC may be used for verification.
For structured RPC execution, Assistant must resolve an exact generated
decorated `RpcClass.method` reference and invoke the **same authenticated
`RpcRouter`** used by `os-cfg rpc call`, with the current request's identity,
runtime schema validation, permission check and typed context. Direct calls to
arbitrary Service methods are not equivalent RPCs and must not be advertised as
such. If the authenticated request context has ended or is unavailable, nested
RPC execution fails closed rather than manufacturing a privileged identity.
Arbitrary Service-method invocation is not the public agent-control contract;
Actions use authenticated router-backed RPC before semantic UI.
The Assistant does not get an installed raw selector/eval bypass or a second
Experience control path. Runtime Bridge operations remain normal RPC/Action
capabilities with their existing policy and exact-session identity.

## Canonical application documentation and test inventory

Each package has linked Markdown under `docs/`, with `docs/index.md` declared
in `app.json`. It explains purpose, vocabulary, workflows, safety, success
meaning, limitations and development/source guidance. It serves both agents and
humans. Generated API references describe routes/RPCs/commands/controls; do not
copy their schemas or inventories into authored guidance.

No `<Component>.agent.json` or separate JavaScript description module is part
of the application authoring contract. Static extraction emits compact doc
references/section indexes, not all Markdown in every agent response.
Website publication consumes canonical app-local docs without another handwritten
copy. General OS/architecture documentation remains under `project/docs/`.

App qualification plans, user-job review inventories and tests live in `tests/`.
They reference exact generated capability IDs and independently assert useful
outcomes. Supported/unsupported jobs and hardware/account/native-approval blockers
remain explicit. Moving guidance does not waive release requirements or fabricate
exhaustiveness: static extraction cannot prove that every human workflow is covered.

Share registration/validation/lifecycle/targeting tests rather than implementing
them per app. App-specific suites cover changed UI bindings, backend behavior and
owned end-to-end workflows. Migration acceptance and whole-app release
qualification are different claims; each report must identify its tested scope.

### Worker acceptance gates

#### Mandatory development acceptance gate (2026-10-04)

`just qualify-app <appId> --run --instance <name> --uid <uid>
--owner <worker> --request <request-id>` executes the
co-located `qualification` plan and records machine-readable evidence under
ignored `.runtime/app-qualification/`. `just qualify-app <appId>` validates
that evidence without rerunning tests. This is development-instance evidence,
not release-image certification. It never syncs, builds or grants permission.

Each executed check retains uniquely named private stdout/stderr evidence under
`.runtime/app-qualification/logs/<appId>/` (directories0700, logs0600), with its
path and SHA-256 in the result. Failed output is retained too; never rerun a
mutating test simply because its error was reduced to a digest. Logs are ignored
local evidence, never generated/public docs, and do not weaken pass/cleanup gates.

Plans reference the existing operation inventory and generated feature commands;
they are not a second app registry. Each supported job needs semantic, human
binding and independent-verification check references. Shared gates cover host
regressions, negative/error behavior, lifecycle, exact target and owned cleanup.
All generated feature commands must be accounted for. Unknown/missing mappings,
unsupported user jobs, failed/skipped checks, missing live proof and changed
source/test/plan digests reject completion. A bounded no-shell runner executes
explicit argv arrays; it does not execute strings from messages.

`just handoff report` rejects `ready-for-review` unless every declared
`completedApps` entry passes this gate. `working`, `blocked`, bug reports and
reservation requests remain available so a failing gate cannot deadlock repair.
Review still checks truthfulness: a passing script cannot prove an
author listed every unregistered UI operation or wrote a meaningful assertion.
Workers cannot silently exclude an existing supported operation to pass.

Assigned workers may reserve, app-only sync and test their explicitly granted
instance. No OS image build, other-instance access or reservation stealing.
Sync tooling serializes host preparation through one file lock; same-instance
test/sync exclusion remains mandatory. Independent machine tests can run in
parallel. Source changes during a gate invalidate its result.

Completion reports are submissions, not acceptance. A reviewer
must independently check all of the following before marking an app qualified:

1. An exhaustive source-reviewed user-job inventory, with every unsupported
   job explicit. Test safety restrictions do not excuse missing capabilities.
2. Exact generated execution and verification references, current owning and
   essential subcomponent digests, and no manufactured success from dispatch.
3. Relevant existing tests plus negative/no-op verification, malformed input,
   stale target/cancellation, lifecycle/disposal and bounded/private-state tests.
4. Actual human event binding through the shared executor, not merely a DOM
   marker proving a binding was attached.
5. Installed-instance scenarios using owned disposable fixtures and exact live
   identity/generation, with independent outcome readback and safe cleanup.
6. Bug tasks and documented remaining gaps reviewed by a maintainer;
   authored coverage and task status are not worker-owned completion switches.
7. Deterministic generation/check without drift and updated app guidance/specs.

`just agent-app-coverage` reports gaps; it is diagnostic and does not fail just
because coverage is incomplete. `just check-agent-app-prebuild-coverage` is the
existing fail-closed source/inventory gate. Installed release qualification
additionally requires `just check-agent-app-release-coverage <image>` with
matching artifact evidence. A development-VM pilot is useful acceptance
evidence but must not be mislabeled as an installed release-image result.
Automated consistency gates do not prove that a verifier or inventory is
truthful; maintainer source review and negative/live tests remain mandatory.
An unsupported **user-facing** job is a release blocker even when the author
claims exhaustive review. The only non-blocking exception currently frozen is
`nonJobCapability: true` on generic `app.menu.invoke` plumbing, when specific
verified jobs already cover the app's real menu outcomes. The checker rejects
that exception for any other semantic capability or an unnamed user goal;
an author cannot bury missing functionality in `unsupportedJobs` and pass.

With a person's confirmation the Assistant can do everything, so an operation has
one of three states, declared on the RPC method and nowhere else:

| State | Declaration | In the review |
| --- | --- | --- |
| Open | none | a job |
| Asks a person each time | `asksPerson` (os-ui-controller.md) | a job with `"asksPerson": true` (for an os command: the id of the method that asks). Its command, its card and its test cover it |
| Closed | `agent: false, closed: "question" \| "secret" \| "inner"` | an entry of `unsupportedJobs` with the same `closed`, the `methods` it speaks of and a reason. It does not block the app |

`question` is the answer to a question that was put to the person, `secret` a
secret's value, `inner` a step of our own pages. The checker compares each entry
with the declaration of the method, so a review can't call something closed that
the code only leaves out. `agent: false` without `closed` is missing functionality.
The first representative exhaustive source review is Calculator: its one
owning component implements expression evaluation, display clearing,
scientific/history view toggles, bounded history inspection, exact history
selection and history clearing. These are separate user goals but reuse the
same generated semantic commands and verifier contracts. The generic
`app.menu.invoke` fallback is accounted for as non-qualifying dispatch-only
menu plumbing; its View toggles are covered by the specific verified
commands, and window closing belongs to the global window lifecycle.
This source review can pass prebuild checks while installed-image results
remain missing, so it must not raise the all-app release qualification count.

`BUILTIN_APPS.agentCommandCategories` explicitly associates an app with
existing Commander command namespaces. The generator confirms each namespace
exists; the release checker refuses to count a global command against an app
unless it falls under that app's declared namespace. This is an association,
not a second command registry or proof that every command in the namespace is
appropriate for every app task. Command results and app state must still be
verified individually. Apps with no defensible association leave this field
absent instead of guessing ownership from names.
Likewise an RPC used as app execution/verification evidence must appear in
that application's generated RPC references and declare that `appId` in the
RPC's explicit `ownerApps`; a global method cannot be credited to an
unrelated application merely because it is callable.

The release checker derives the exact app roster from `BUILTIN_APPS` and
rejects an absent, empty, stale or malformed operation inventory. Its
`--prebuild` phase validates source review, generated execution/verification
references and tracked tests **without** demanding evidence from an image that
does not exist yet. The build invokes only this phase. After the packaged
image exists and installed scenarios have run, `--release --image <artifact>`
checks every local result under `dist/public/agent-control-evidence/` against
the actual artifact SHA-256, app/job/release identity, permission observation,
current source/contract digests and semantic post-state. These local results
are not Git image inputs and are not automatically published. The release
procedure must run the installed gate before tagging/publishing. Dispatch
success alone is insufficient.
An explicit unsupported record is allowed for a capability the app itself
does not support or optional hardware/provider availability, never as a way
to waive a supported app operation. A source-review assertion still requires
human/agent review of the app's user-facing behavior; the script must not
pretend static analysis proves inventory exhaustiveness.

`ui-fallback` is release-eligible only when it names a reviewed semantic UI
batch with exact live-target/readiness binding and an observable assertion.
Today's raw selector/eval batches are diagnostic and do not qualify. This
preserves [strict unique targeting and semantic locator practice](https://playwright.dev/docs/locators)
without making Playwright or CSS selectors the AppMageOS runtime API.

## Static UI contract

`OsAppShellBase`, `ComponentBase`, menu builders and form helpers expose the
declarative structures they already consume. The initial control descriptor is
deliberately limited to stable `id`, `role`, `accessibleName`, `operation`,
`valueSchema`, containing `view`/`panel`, `stateReader`, and optional
`verifier`. These are the canonical fields; do not add compatibility aliases. Initial
operations are `activate`, `set`, `select`, `toggle`, and `submit`.
Registration of a second connected element under the same stable ID is an
error. A component may replace its own binding when the old element has been
detached by a re-render (or re-register the same element), preserving live
control identity across ordinary view refreshes without hiding real ambiguity.
Live control discovery and dispatch must also exclude detached elements and
controls owned by a different declared internal view/panel. The old binding
may remain in a component map until refresh, but it is not an actionable live
target. A control that disappears before execution returns `CONTROL_NOT_FOUND`;
it is never clicked merely because its stable ID still exists in that map.

CSS classes, translated text and DOM position are extraction evidence, never
identity. Existing IDs, `data-action`, `data-testid`, ARIA and domain data may
suggest candidates, but only an intentional stable ID enters the frozen
semantic contract.

Menu models remain authoritative. An optional stable `id` makes an entry an app
command and its current visible/disabled/checked state becomes live state.
Refreshing the menu model may replace only menu-owned registrations; commands
registered by a component for its own structured behavior must survive menu
refreshes and be cleaned up only with the component lifecycle. The shared base
must not silently erase app-owned commands when a tab change recomputes menus.
The shared shell may also expose a **live-only** `app.menu.invoke` fallback over
its existing menu model. It accepts an opaque menu-entry token bound to the
current menu-model revision and exact live controller generation; it is not a
durable semantic ID and never derives one from a translated label, DOM
position, or callback source. A model refresh invalidates old tokens. Only
current visible/enabled leaf actions are invokable; dynamic function-generated
entries are reported as uncovered until an owner supplies a stable command.
Generic invocation reports dispatch only, not semantic success. A stable
app-specific menu ID with a verifier or a structured RPC remains preferred,
and the release gate cannot qualify a job from generic menu dispatch alone.
Semantic execution results are bounded contract output, not a dump of the
component callback return or complete Live UI registration. Shared execution
returns only compact before/after identity and selection fields, the command's
intentional result, and bounded verifier evidence. Menu-backed commands discard
their callback return by default because it may contain transient handles,
attachment tokens, document contents, or large component state; they report
dispatch plus authored verifier evidence instead. An app that needs a domain
result registers an explicit app command or RPC whose output is reviewed.
The built-in Assistant may invoke this opaque fallback only after the server
resolves the exact live target and token, then shows the bound entry name/path,
app/window and menu revision in a fresh per-invocation approval card. Model-
supplied labels or preview fields are never trusted. Approval cannot be made
persistent or bypassed by an `osCfg:auto` policy for this generic capability.
At execution, the same controller generation, menu revision, token, entry
name/path and actionability are rechecked; a mismatch fails closed. If a
server-derived preview cannot be produced, return
`APPROVAL_PREVIEW_UNAVAILABLE`. The callback dispatch still requires separate
semantic verification and cannot qualify an app job by itself.
Generated command IDs are deliberately namespaced (for example
`terminal.new-tab`); unrelated local object IDs are not promoted merely
because they occur near a callback.
Hotkeys may reference that same ID. Runtime tab instances expose ID, title,
selected and closable state without becoming permanent application contracts.
For apps declaring `tabsEnabled:true`, the shared shell also provides stable
`app.tab.select` and `app.tab.new` semantic commands. `select` receives a **live**
tab ID and verifies selected state; `new` is actionable only when the app has
supplied its existing add-tab callback and verifies a new live tab ID appears.
These IDs are scoped by `appId` and exact window/controller incarnation, not
one global tab registry. Static generation derives only the declared tab
capability; actual tabs and actionability remain Live UI state. The base does
not invent document-specific save/close semantics or bypass unsaved prompts.

Terminal is an explicit structured gap, not a generic menu problem: its
existing `terminal:input` socket path requires a window attachment token and
cannot be called by a third-party agent through `os-cfg rpc call`. A bounded
owned-session Terminal RPC may accept PTY input and return **write admission
only**; a separate bounded output/status snapshot must expose observation.
Neither proves that a shell command succeeded. Assistant approval must show
the exact proposed input/session rather than a generic "parameters withheld"
card, and no input bytes may enter structured logs. OS/user ownership and
runtime Zod validation stay with the existing Terminal RPC/service, not a
parallel agent terminal service.

Document-oriented commands must name their exact behavior: `new writer tab`,
`find text in the loaded structured writer document`, or `append plain-text
paragraphs` are distinct from arbitrary caret editing, format conversion, or
an on-disk save. A runtime command is actionable only when its document adapter
is loaded and must verify the same live tab/document generation. Read-only
search returns bounded match evidence, not the whole private document; editing
requires approval and reports state change separately from durable save. An
unsupported format or editor state must fail explicitly, never silently fall
back to pixel/DOM inference or claim that a dispatched event authored a file.
Writer previously serialized its parsed JavaScript document as JSON text even
for a `.docx` filename. The Writer `.docx` branch now uses the bundled editor
SDK's byte export (separate from the JSON state snapshot), requires a bounded
ZIP/OOXML-shaped result, writes bytes through a current-user FileManager RPC
with atomic/on-disk digest verification, and clears dirty state only after that
write. The semantic `office.writer.save-docx` command locks the selected
Writer tab/path/document version and re-reads the saved file digest during
verification. Native DOCX import is passed to the editor as `documentBuffer`
instead of flattening it to text; other formats retain their existing paths
and must not be silently relabeled or overwritten.
An untitled Writer tab also needs a deterministic path-bearing Save As
capability: the semantic value is an explicit absolute `.docx` path, not a
selector-driven file-picker click. The command must bind the exact selected
tab/document version, update the tab's path/title only after durable save,
and verify the new file digest. For the built-in Assistant, an approval card
must show the complete destination path and disclose possible replacement of
an existing file; this path-bearing save cannot inherit a wildcard/persistent
approval. Existing human Save As picker behavior remains unchanged.
Installed round-trip with a genuine DOCX remains required before release
qualification; unit mocks alone cannot prove editor/export fidelity.

For Media, local file selection is an interactive `OsAppShellBase`
`resource_picker` operation, not a `FileManagerRpc.showOpenDialog` capability.
Its returned absolute path is passed to the existing playback resolver and
the same selected source must be observed in playback state before an agent
claims success. “Show in Files” uses the authoritative
`DesktopAppRegistryRpc.launchApp` entry for `org.appmage.Files` with a local
parent directory; network URLs must not be converted into filesystem paths.
Neither operation creates a parallel file-management RPC catalog. For
headless agent jobs, an explicit known path and structured app/Media RPC is
preferred to driving a human file picker; readiness and playback state remain
the verification boundary.

RPC ownership is a discovery relationship, not authorization and not proof
that every method of an owning RPC class is exposed in an app's UI. Shared
domain services may explicitly list multiple built-in owners—for example
Wallet manages keyring databases/cards while Browser's password manager
uses selected keyring-card methods. Generated contracts must retain that
shared provenance; authored per-app guidance describes intended jobs and
secret-data safety without copying the generated RPC inventory. Runtime
Zod validation and existing permission checks remain authoritative.

Static JavaScript analysis may inventory literals and source references, but it
must not claim to understand arbitrary callback behavior. Complex behavior
uses an existing RPC/Action or a small explicit declaration at the shared UI
definition—not a second per-button documentation file.

## Commands, controls and Actions

A Command is callable application/subsystem behavior. A Control is a semantic
interactable live element. An Action is the existing policy/planning/
permission/execution wrapper. The frozen execution hierarchy is Command/RPC,
then semantic app command/control, then raw UI automation only as fallback.
There is no public Intent object.
`eval` is never a production contract.

## Experience projects

Experience uses the same model. `surface:experience_overlay` is a system
surface, not a built-in application. Each running target adds `sessionId`,
project identity/digest, entrypoint and runtime/surface generation. Project
builds generate their own static commands/entities; live entities and controls
come from the structured Runtime Bridge. Verification uses `runtime.getStatus`,
`runtime.getWorldState`, `runtime.getEntity` and correlated runtime events—not
DOM/canvas selectors, pixels or `UiController.eval`.

Every Experience event carries and is validated against its own `sessionId`;
where available it also carries project identity, entrypoint and runtime
generation. The temporary one-session policy is not part of the contract.

## Standards basis

### Media pilot validation boundary

Search is view-scoped: Music (including album/artist detail and genre names), Video, Radio and Playlists. Home/Queue explicitly report unsupported search. `workspace.search.set` normalizes the query, uses the same workspace handler as the human search field, waits for the current content load and verifies query/loading/error. `workspace.content` supplies bounded visible result IDs, query and readiness. It rejects a changed view (`STALE_VIEW`), reports load failure (`SEARCH_FAILED`) and honors command cancellation; dispatch alone is not search completion. Filtering does not rewrite playlist persistence or original item identity.

Playlist create/update/list/get/add/remove/delete/export/parse use the existing MediaRpc contracts first. UI selection/search uses the workspace contract; do not introduce duplicate agent-only CRUD implementations. Live pilot evidence includes owned temporary playlist CRUD, search/no-match/clear, export and parse; focused UI tests prove filtered-row playback maps to the original index. Real external radio availability and every native file chooser/browser-gated operation remain separate acceptance checks.

Media exposes feature-owned playback, workspace and queue commands/states. Queue index operations require an observed revision and reject stale queue targets. Current-view content is bounded and read explicitly, rather than serializing arbitrary component internals. Registration publication is coalesced so a feature's command additions do not flood the native transport with growing snapshots.

Native audio seek/rate verification reads the decoder's queried timeline, not a wall-clock estimate or an unhandled broadcast. HTML video uses the existing browser backend. User-file streams are authenticated and forwarded by the gateway to the session-owned MIME/Range handler; the gateway's private filesystem namespace is not authoritative for user media.

Live qualification on the default VM covers view/detail navigation, state/event reads, native audio playback/pause/seek/rate, playlist CRUD/export, revision-locked queue changes, and VP8 video playback/pause/seek/rate/fullscreen. This is representative evidence, not a claim that all codecs, subtitle formats, native dialogs, audible output or every built-in app are fully qualified.

Manifests use JSON Schema 2020-12. UI roles, names, values and states align with
[WAI-ARIA 1.2](https://www.w3.org/TR/wai-aria-1.2/) and the
[accessible-name algorithm](https://www.w3.org/TR/accname-1.2/). These semantics
benefit users and automation together.
