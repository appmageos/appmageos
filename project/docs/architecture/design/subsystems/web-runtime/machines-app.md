---
title: AppMageOS Machines V1 Specification
description: Backend and UI specification for Machines, with the verified agent-control contract, hardening decisions and honest coverage status.
guide: architecture
version: 0.3.0
last_updated: 2026-12-25
maturity: implemented
---

# AppMageOS Machines V1 — Backend + UI Implementation Specification

## Package ownership migration

Machines' canonical package is `apps/machines/`: manifest, layout, root and
existing child views/dialogs, private styles/assets, linked Markdown and tests.
Component command/state fields replace the automation-only Domain/Feature/
CommandRegistry. Preserve actual callback logic, runtime schemas, bounded
independent service/native verifiers and the existing human-command queue.
Collections remain on the real window; internal scopes/tabs are not URL routes.

The owning nine RPC classes and real MachinesService managers/stores
belong to that package. Preserve shared session-start policy (including lifecycle
subscriptions/auto-start), authorization and runtime validation. TaskRunner,
Root1, compositor, Incus provider/graphics/base adapters, terminal transport and native SurfaceHost remain shared OS
infrastructure. Shared OmniSearch resolves the exact qualified owning service;
it does not eagerly import the app or rely on an unqualified global alias.
No new action registry, proxy privilege or compatibility namespace is introduced.

The common SDK exposes existing async storage helpers, a backend-only compute
entry and optional native/PTY
surface adapters without copying implementations or eagerly loading those
adapters in every app. Migration evidence must cover real component helper
registration/human bindings, moved backend regressions, scoped source ownership,
owned native UI navigation and cleanup. Existing engine/download/privileged
qualification evidence remains separate; a package move does not requalify it.

**Product:** AppMageOS Machines
**Target:** AppMageOS 0.2+
**Implementation strategy:** Two sequential stages
**Stage 1:** Complete and verify backend/API/CLI
**Stage 2:** Build the Machines UI exclusively on the verified backend

---

# 0. Product Definition

Machines is AppMageOS's unified local compute and development-environment manager.

It manages:

* Podman OCI containers
* Incus system containers
* Incus virtual machines
* logical Environments
* composed Workloads
* individual Components
* shared Resources
* reusable Blueprints
* images
* consoles
* logs
* metrics
* lifecycle and background operations

It is **not**:

* a VirtualBox clone
* a Docker Desktop clone
* an Incus frontend
* a Kubernetes frontend
* a Proxmox-style host administration panel

Machines should hide underlying runtime complexity by default while retaining full inspectability for developers.

---

# 1. Canonical Domain Model

## 1.1 Environment

An **Environment** is the top-level logical ownership and lifecycle boundary.

Examples:

```text
Default
Development
Testing
AppMage
Client A
AppMage Trial
```

Every user automatically has:

```text
Default
```

Users may create more environments.

For V1 scopes:

```text
user
device
```

`group` and `organization` remain valid schema values but are not implemented in V1.

An Environment:

* contains Workloads;
* owns logically associated resources;
* provides aggregate lifecycle operations;
* has environment-level policies;
* may be deleted;
* deleting it deletes its managed Workloads and owned Resources after explicit confirmation.

Environment is **not** mapped one-to-one to an Incus project.

---

# 2. Runtime Ownership Model

Each AppMageOS user has:

```text
one rootless Podman runtime
+
one restricted Incus project
```

Incus restricted project:

```text
user-<UID>
```

Machines Environments are logical groupings within those runtime boundaries.

Normal users use:

```text
/var/lib/incus/unix.socket.user
```

They must never receive unrestricted Incus administrative access merely to use Machines.

Device-scope operations use AppMageOS elevation/root authority.

---

# 3. Workload

A **Workload** is a composed runnable system.

Examples:

```text
AppMageOS Development
AppBuilder Development
Local AI Stack
Ubuntu Test
PostgreSQL
AppMage Trial Session
```

A Workload may contain:

* one Component;
* several Components;
* mixed runtime types;
* Resources;
* dependencies;
* lifecycle policies.

Example:

```text
Workload: AppMageOS Development

Components
├── Builder             Podman
├── Documentation       Podman
├── Tooling             Incus container
└── Test OS             Incus VM

Resources
├── source mount
├── build cache
└── development network
```

---

# 4. Component

A **Component** is an individual runnable runtime unit.

Supported V1 types:

```text
podman-container
incus-container
incus-vm
```

Examples:

```text
Redis
PostgreSQL
Ubuntu Builder
Fedora Test
AppMageOS Test
```

Each Component has:

* stable UUID;
* Environment ID;
* Workload ID;
* runtime type;
* source/image definition;
* name;
* runtime identifier;
* lifecycle configuration;
* resources;
* dependencies;
* metadata;
* current state.

---

# 5. Resource

Supporting objects are Resources rather than Components.

V1 Resources:

```text
volume
mount
network
port
device
gpu
secret-reference
```

Resources carry ownership:

```text
environment
workload
component
external
```

Deletion semantics must respect ownership.

Never delete externally owned resources automatically.

---

# 6. Blueprint

A Blueprint is a reusable declarative Workload definition.

A Blueprint may define:

* one or many Components;
* Podman containers;
* Incus containers;
* Incus VMs;
* Resources;
* dependency graph;
* lifecycle configuration;
* parameters.

Applying a Blueprint creates a normal Workload.

After creation there must be no separate runtime orchestration path for Blueprint-created Workloads.

Manual and Blueprint-created Workloads use the same underlying model.

Users can:

```text
Create Workload manually
Save Workload as Blueprint
Apply Blueprint
```

Blueprints may later reference other Blueprints, but Blueprint composition is not required in V1.

---

# STAGE 1 — BACKEND

# 7. Backend Architecture Rule

There must be exactly **one Machines domain service**:

```text
MachinesService
```

It orchestrates specialized classes.

Do not create giant service classes.

Every logically independent responsibility must have its own class.

Suggested architecture:

```text
MachinesService
│
├── MachinesEventBus
├── MachinesStateStore
├── MachinesMetadataStore
│
├── EnvironmentManager
├── WorkloadManager
├── ComponentManager
├── ResourceManager
├── BlueprintManager
├── ImageManager
├── OperationManager
├── ConsoleManager
├── MetricsManager
│
├── PodmanProvider
├── IncusProvider
├── SystemdProvider
│
├── ComponentCatalog
├── ComponentSourceResolver
├── AppMageImageSource
├── IncusImageSource
├── OciImageSource
│
└── MachinesAuthorization
```

Individual helper classes should be split further when responsibility warrants it.

---

# 8. Absolute Async / Event-Loop Rules

Machines must be built as an asynchronous subsystem from day one.

Forbidden in all new Machines code:

```text
fs.readFileSync
fs.writeFileSync
fs.readdirSync
fs.statSync
fs.existsSync
execSync
spawnSync
child_process.execSync
Atomics.wait on main thread
busy loops
blocking sleeps
synchronous database APIs
```

Do not introduce hidden synchronous operations through helper libraries.

Use:

```text
fs/promises
async iterators
streams
AbortController
Promise-based network APIs
D-Bus async calls
REST APIs
WebSockets
```

Long CPU-heavy transformations must not execute on the Bun/Node main event loop.

Use:

* worker thread/process;
* native streaming tool;
* external already-running daemon API;

depending on the operation.

---

# 9. No Runtime CLI Wrapping

Normal Machines lifecycle paths must not shell out to:

```text
incus
podman
systemctl
journalctl
qemu-img
```

Use supported APIs.

## Incus

Use:

```text
Incus REST API
Incus restricted Unix socket
Incus WebSocket event APIs
Incus operation WebSockets
```

## Podman

Use:

```text
Libpod REST API
/run/user/<uid>/podman/podman.sock
Podman events stream
Podman stats stream
```

## systemd

Use:

```text
system D-Bus
user D-Bus
```

CLI invocation is permitted only for functionality for which the underlying platform provides no stable API.

Such exceptions must:

* be documented;
* be asynchronous;
* run outside hot paths;
* be cancellable;
* never become the primary runtime integration mechanism.

---

# 10. Event-Driven Runtime Model

Machines must not continuously poll Incus or Podman for lifecycle state.

Startup:

```text
MachinesService.start()
     ↓
initial reconciliation
     ↓
load Machines metadata
     ↓
read Podman state
read Incus state
     ↓
construct state model
     ↓
subscribe to event streams
```

Steady state:

```text
Incus events ────────┐
Podman events ───────┤
systemd signals ─────┤
Machines mutations ──┼── MachinesStateStore
operation events ────┘
                           │
                           ↓
                    MachinesEventBus
                           │
                ┌──────────┴──────────┐
                ↓                     ↓
               RPC                  os-cfg/UI
```

If an upstream event stream disconnects:

```text
disconnect
→ reconnect with backoff
→ perform one reconciliation snapshot
→ calculate delta
→ resume event stream
```

Missed events must never permanently desynchronize Machines.

---

# 11. Telemetry Exception

Do not use lifecycle polling.

Telemetry is allowed to be sampled when the underlying engine lacks push telemetry.

Rules:

* no telemetry sampling when nobody is subscribed;
* begin sampling on first metrics subscriber;
* stop on final subscriber disconnect;
* async reads only;
* adaptive rate;
* backpressure aware;
* default UI rate approximately 1 Hz;
* never allow metrics collection to delay lifecycle events.

Prefer:

```text
Podman streaming stats API
```

where available.

---

# 12. MachinesEventBus

Create a dedicated:

```text
MachinesEventBus
```

Responsibilities:

* normalized event publication;
* subscriptions;
* per-environment filtering;
* per-workload filtering;
* per-component filtering;
* sequence number;
* timestamp;
* source identification.

Canonical event envelope:

```json
{
  "sequence": 1234,
  "timestamp": "...",
  "type": "component.state.changed",
  "environmentId": "...",
  "workloadId": "...",
  "componentId": "...",
  "source": "incus",
  "payload": {}
}
```

Event categories:

```text
environment.*
workload.*
component.*
resource.*
blueprint.*
image.*
operation.*
console.*
metrics.*
provider.*
```

---

# 13. MachinesStateStore

Create:

```text
MachinesStateStore
```

This is an in-memory normalized view.

It contains:

* Environment intent;
* Workload intent;
* Component intent;
* Resources;
* runtime state;
* provider state;
* operation state;
* health state.

It is not the durable metadata store.

All state transitions must originate from:

* metadata mutation;
* provider event;
* operation event;
* reconciliation result.

---

# 14. Metadata Storage Decision

V1 uses **asynchronous file-backed metadata**.

Do not use SQLite in V1.

Reasons:

* metadata volume is tiny;
* runtime engines remain source of runtime truth;
* no relational-query-heavy requirement;
* human inspectability is valuable;
* simple backup/export;
* easier crash recovery;
* zero risk of accidentally introducing synchronous SQLite calls.

---

# 15. Metadata Storage Layout

Suggested:

```text
/var/lib/appmage/machines/
├── users/
│   └── <uid>/
│       ├── environments/
│       │   └── <uuid>.json
│       ├── workloads/
│       │   └── <uuid>.json
│       ├── blueprints/
│       │   └── <uuid>.json
│       └── metadata.json
│
└── device/
    ├── environments/
    ├── workloads/
    └── blueprints/
```

Permissions must isolate user stores.

**Ownership (2026-12-17).** `users/<uid>` belongs to that account, mode 0700. Root
makes it, empty, at login before the session starts ([how](../storage/user-home-persistence.md#1b-per-user-app-data-and-settings-decided-2026-12-16-03-release-gate));
otherwise only that account's own session creates it. An omitted uid means the calling
process's own uid, resolved with `??`, so root (uid 0) gets `users/0` and never `users/1000`. A process
asked to create another account's directory refuses (`FOREIGN_USER_SCOPE`). Found on a fresh portable
install: a root process resolved `getuid() || 1000`, made `users/1000` as root:root 0700 before that
account signed in, and every Box listing in that person's session failed with EACCES (Android, Windows,
Ubuntu and Arch in App Center). An install that already carries such a directory is repaired as root
once per login, before the session server starts (`appmage-home-data@<uid>.service` runs
`/usr/lib/appmage/appmage_machines_owner.py`). A root-made directory is given to the account without
following links. A directory made by another account is never adopted: it is moved aside to the
root-only `users/.foreign`. Box definitions stay in `/var` for every account class (user-home-persistence.md,
"Stays in /var for every class"); they never move into the home to work around an ownership fault.

User metadata must not contain secrets.

Secrets store only references to the appropriate AppMageOS credential/secrets authority.

---

# 16. Atomic Metadata Writes

Create:

```text
MachinesMetadataStore
```

Requirements:

* `fs/promises` only;
* schema validation before write;
* temporary sibling file;
* fsync where necessary;
* atomic rename;
* serialized write queue per entity;
* no global serialization when unrelated entities can proceed independently;
* revision counter;
* updated timestamp.

Example:

```text
environment.json.tmp
→ validate
→ write
→ flush
→ rename environment.json
```

Never edit JSON files in place.

---

# 17. Runtime Identity Recovery

Each managed runtime object receives durable Machines identity metadata.

Podman labels:

```text
io.appmage.managed=true
io.appmage.environment=<uuid>
io.appmage.workload=<uuid>
io.appmage.component=<uuid>
```

Incus config:

```text
user.appmage.managed=true
user.appmage.environment=<uuid>
user.appmage.workload=<uuid>
user.appmage.component=<uuid>
```

Therefore metadata corruption/loss does not make runtime objects invisible.

Machines must support reconciliation and orphan discovery.

---

# 18. Provider Interface

Define a common provider contract.

Example conceptual interface:

```text
listComponents()
getComponent()
createComponent()
updateComponent()
startComponent()
stopComponent()
restartComponent()
pauseComponent()
deleteComponent()

exec()
streamLogs()
streamMetrics()

listImages()
pullImage()
deleteImage()

listResources()
createResource()
deleteResource()

subscribeEvents()
reconcile()
```

Provider-specific features may expose capability descriptors rather than polluting the common interface.

---

# 19. PodmanProvider

Create:

```text
PodmanProvider
```

Use Libpod REST API.

Must support:

* discover existing containers;
* identify AppCenter-managed containers;
* identify Machines-managed containers;
* show unmanaged developer containers;
* images;
* volumes;
* networks;
* create;
* start;
* stop;
* restart;
* pause/unpause;
* delete;
* inspect;
* logs stream;
* exec;
* stats stream;
* events stream;
* ports;
* mounts;
* resource constraints.

Do not duplicate AppCenter's private container lifecycle implementation.

---

# 20. AppCenter Integration Rule

Machines does not become a third container source of truth.

Runtime truth:

```text
Podman + systemd
```

AppCenter remains:

```text
catalog/install experience
```

Machines becomes:

```text
runtime/developer infrastructure management experience
```

AppCenter-managed workloads must be identifiable through labels.

Machines should expose:

```text
Origin: AppCenter
```

and avoid destructive operations that would invalidate AppCenter intent without explicit confirmation.

Stage 1 should extract reusable Podman operations into a provider/service usable by both AppCenter and Machines where practical.

Do not rewrite AppCenter wholesale.

---

# 21. IncusProvider

Create:

```text
IncusProvider
```

Normal user operations use the restricted user socket.

Must support:

### Instances

* list;
* inspect;
* create;
* start;
* stop;
* restart;
* pause;
* resume;
* delete;
* copy/clone.

### Configuration

* CPU;
* RAM;
* disk;
* network;
* GPU;
* devices.

### Storage

* volumes;
* disks;
* snapshots;
* restore.

### Images

* remotes;
* aliases;
* download;
* import;
* cache;
* delete.

### Console

* VGA/SPICE console metadata/session;
* terminal console;
* exec.

### Events

* lifecycle stream;
* logging events;
* operation events.

---

# 22. Device Scope

Device environments operate through AppMageOS elevation.

Create:

```text
MachinesAuthorization
```

It determines:

```text
scope=user
scope=device
```

User scope:

* no elevation;
* only user's Podman;
* only user's restricted Incus project.

Device scope:

* requires elevation;
* use existing AppMageOS elevation/root broker patterns;
* operations are explicitly authorized.

Do not add normal users to `incus-admin`.

---

# 23. EnvironmentManager

Create:

```text
EnvironmentManager
```

Responsibilities:

* ensure Default Environment;
* create;
* update;
* rename;
* delete;
* list;
* scope;
* aggregate state;
* environment policies;
* environment deletion planning.

Deletion must first return a plan:

```text
3 workloads
8 components
4 volumes
2 networks
```

Only explicit confirmed deletion executes it.

---

# 24. WorkloadManager

Create:

```text
WorkloadManager
```

Responsibilities:

* create empty workload;
* create from Blueprint;
* update;
* duplicate;
* delete;
* start;
* stop;
* restart;
* lifecycle graph;
* dependency evaluation;
* aggregate health;
* aggregate metrics;
* save as Blueprint.

---

# 25. ComponentManager

Create:

```text
ComponentManager
```

Responsibilities:

* create Component;
* update;
* remove;
* provider dispatch;
* source resolution;
* dependency configuration;
* start/stop/restart;
* health;
* terminal/log/console attachment.

It does not directly implement Podman/Incus protocol logic.

---

# 26. ResourceManager

Create:

```text
ResourceManager
```

Resources:

* volumes;
* mounts;
* networks;
* ports;
* GPU/device assignments.

Must track:

```text
owned
shared
external
```

Lifecycle cleanup must respect ownership.

---

# 27. Dependency Model

V1 dependency model:

```text
after
requires
```

Optional readiness condition:

```text
started
healthy
```

No Kubernetes-style orchestration.

Start Workload:

```text
resolve DAG
→ start dependency wave
→ await provider events/readiness
→ start next wave
```

Stop Workload defaults to reverse dependency order.

Detect cycles during validation.

---

# 28. OperationManager

Create:

```text
OperationManager
```

Long operations:

* image download;
* image import;
* Blueprint deployment;
* VM clone;
* snapshot;
* restore;
* bulk environment deletion.

Operation model:

```text
pending
running
waiting
completed
failed
cancelled
```

Operations provide:

* ID;
* type;
* progress;
* status;
* message;
* resource relation;
* cancellation capability.

Integrate with existing TaskRunner where appropriate.

If existing TaskRunner dependency paths contain blocking synchronous code, refactor those paths before using them for Machines.

---

# 29. ImageManager

Create:

```text
ImageManager
```

It presents a unified source/catalog abstraction without pretending Podman and Incus images are the same object.

Categories:

```text
OCI image
Incus container image
Incus VM image
AppMageOS artifact
```

---

# 30. ComponentCatalog

Create:

```text
ComponentCatalog
```

Built-in V1 entries:

```text
Ubuntu
Arch Linux
Fedora
AppMageOS
```

Ubuntu:

```text
Incus container
Incus VM
```

Arch:

```text
Incus container
Incus VM
```

Fedora:

```text
Incus container
Incus VM
```

AppMageOS:

```text
Incus VM
```

AppMageOS Container will be added later.

---

# 31. Component Source Definitions

Component definitions must not hardcode engine-specific implementation throughout the service.

Example:

```json
{
  "id": "ubuntu",
  "variants": {
    "system-container": {
      "provider": "incus",
      "source": {
        "type": "incus-remote",
        "remote": "images",
        "alias": "ubuntu/24.04"
      }
    },
    "virtual-machine": {
      "provider": "incus",
      "source": {
        "type": "incus-remote",
        "remote": "images",
        "alias": "ubuntu/24.04",
        "vm": true
      }
    }
  }
}
```

Exact aliases should be discovered/verified rather than blindly hardcoded if upstream naming changes.

---

# 32. AppMageOS Image Source

Create:

```text
AppMageImageSource
```

AppMageOS VM image is not part of the base AppMageOS OS image.

Machines obtains an artifact descriptor from:

```text
os.appmage.online / OSPortal
```

Descriptor should contain:

```text
version
channel
architecture
artifact URL
format
size
SHA-256
signature
minimum Machines schema/version
release metadata
```

Flow:

```text
select AppMageOS
→ fetch descriptor
→ check cache
→ download asynchronously
→ verify digest/signature
→ import into Incus
→ create VM
```

Prefer publishing an Incus-ready artifact from AppMageOS build infrastructure.

Machines should not routinely run `qemu-img` itself.

---

# 33. OciImageSource

Create:

```text
OciImageSource
```

Supports standard OCI references:

```text
docker.io
ghcr.io
quay.io
etc.
```

Use Podman's API for pull and progress.

---

# 34. IncusImageSource

Create:

```text
IncusImageSource
```

Supports Incus remotes and cached images.

Machines should use aliases and fingerprints returned by Incus rather than inventing its own image identity.

---

# 35. BlueprintManager

Create:

```text
BlueprintManager
```

V1 Blueprint format:

```text
schemaVersion
id
name
description
version
parameters
components[]
resources[]
dependencies[]
lifecycle
```

Blueprint may reference:

* OCI image;
* Incus image;
* AppMageOS artifact;
* Compose definition where applicable.

Do not reinvent Docker Compose.

A Blueprint may import/reference Compose for OCI portions of a Workload.

---

# 36. Blueprint Validation

Before deployment:

* schema;
* unique component names;
* dependency cycle detection;
* source availability;
* resource validity;
* port conflicts;
* architecture compatibility;
* required capabilities;
* disk availability;
* unsupported GPU/device requests.

Deployment must be transactional where practical.

If halfway deployment fails:

```text
report failed step
offer retry
offer cleanup
```

Never silently leave unknown infrastructure behind.

---

# 37. ConsoleManager

Create:

```text
ConsoleManager
```

Responsibilities:

* open console session;
* close;
* authorize;
* track subscribers;
* reconnect;
* expose session descriptors.

For VMs, integrate the validated SPICE→WebRTC bridge.

Do not duplicate media logic inside MachinesService.

---

# 38. Machines Console Bridge

Retain/refactor the validated:

```text
machines-bridge
```

as a dedicated media process/daemon because graphics encoding should remain isolated from the main Bun event loop.

Target:

```text
Incus VM
→ SPICE
→ SpiceClientGLib
→ GStreamer
→ HW/SW encoder
→ WebRTC
```

Input:

```text
WebRTC DataChannel
→ SPICE InputsChannel
```

Audio:

```text
SPICE PlaybackChannel
→ GStreamer
→ Opus
→ WebRTC
```

Machines UI and future `/try` must consume the same console protocol.

---

# 39. Console Performance Rule

Media processing must never happen on MachinesService's JavaScript event loop.

Bridge crash must not crash:

```text
MachinesService
system-ui-server
desktop shell
```

Console sessions are independently restartable.

---

# 40. MetricsManager

Create:

```text
MetricsManager
```

Normalize:

```text
CPU
memory
disk I/O
network I/O
uptime
GPU when available
```

Aggregate:

```text
Component
→ Workload
→ Environment
```

Use subscriptions so inactive UI surfaces do not cause constant telemetry work.

---

# 41. Health Model

Canonical states:

```text
creating
starting
running
degraded
paused
stopping
stopped
error
deleting
unknown
```

Provider-native states map into these.

Retain provider-native state in details.

---

# 42. RPC Architecture

Use multiple RPC classes rather than one huge class.

Recommended:

```text
MachinesEnvironmentRpc
MachinesWorkloadRpc
MachinesComponentRpc
MachinesBlueprintRpc
MachinesImageRpc
MachinesConsoleRpc
MachinesOperationRpc
MachinesMetricsRpc
```

All RPCs delegate to MachinesService/managers.

RPC classes contain no business logic.

---

# 43. Event RPC / WebSocket

Provide Machines event subscription.

Support filters:

```text
environmentId
workloadId
componentId
event type
```

Console/media remains separate from normal Machines state events.

---

# 44. os-cfg

Machines backend is considered incomplete until fully controllable by `os-cfg`.

Structure:

```text
os-cfg machines environment ...
os-cfg machines workload ...
os-cfg machines component ...
os-cfg machines blueprint ...
os-cfg machines image ...
os-cfg machines operation ...
```

Every command supports structured JSON output where applicable.

Examples:

```text
os-cfg machines environment list

os-cfg machines workload create \
  --environment development \
  --name "AppMage Dev"

os-cfg machines component add \
  --workload <id> \
  --catalog ubuntu \
  --variant virtual-machine

os-cfg machines component start <id>

os-cfg machines blueprint apply appmage-development
```

---

# 45. Backend Verification Matrix

Before UI implementation, all must pass.

## Podman

```text
create
start
stop
restart
pause
delete
logs
exec
metrics
events
images
volumes
network
```

## Incus container

```text
Ubuntu PASS
Arch PASS
Fedora PASS
```

For each:

```text
create
start
stop
restart
pause
clone
delete
exec
logs
metrics
network
storage
snapshot
restore
```

## Incus VM

```text
Ubuntu PASS
Arch PASS
Fedora PASS
AppMageOS PASS
```

Plus:

```text
graphical console
keyboard
mouse
audio
restart/reconnect
```

---

# 46. Backend Recovery Tests

Mandatory:

* restart MachinesService while workloads run;
* restart user-session/system-ui backend;
* disconnect/reconnect Incus event stream;
* disconnect/reconnect Podman event stream;
* manually run `podman stop`;
* manually run `incus stop`;
* delete runtime component externally;
* modify metadata while runtime exists;
* runtime exists but metadata missing.

Machines must reconcile safely.

---

# 47. Event-Loop Stress Test

Before backend signoff:

Run simultaneously:

* multiple image downloads;
* two VM creations;
* container logs streaming;
* Podman metrics;
* Incus events;
* console session;
* `os-cfg` queries.

Measure:

```text
event-loop lag
RPC latency
memory
CPU
```

No significant UI/server starvation is acceptable.

Add event-loop lag monitoring during automated stress tests.

---

# 48. Stage 1 Completion Gate

Do **not** start the UI until:

1. Backend tests pass.
2. `os-cfg` can execute all core lifecycle operations.
3. Events propagate correctly.
4. Recovery tests pass.
5. AppMageOS VM creation works from downloadable source.
6. console works.
7. event-loop stress test passes.

---

# STAGE 2 — UI

# 49. UI Philosophy

Machines should feel simpler than the underlying technology.

Normal users should not need to understand:

```text
OCI
LXC
QEMU
Incus profiles
Incus remotes
Quadlet
virtio
SPICE
```

These remain visible in advanced details.

Primary terminology:

```text
Environment
Workload
Component
Blueprint
Container
System Container
Virtual Machine
```

---

# 50. Main Application Class

Create:

```text
OsMachinesApp
```

It should only coordinate top-level UI composition and backend subscriptions.

Do not make it a giant component.

---

# 51. UI Class Rule

Every meaningful UI unit is its own component class.

Suggested structure:

```text
OsMachinesApp

MachinesSidebar
MachinesHeader
MachinesTabBar
MachinesStatusStrip

MachinesHomeView
MachinesEnvironmentView
MachinesWorkloadView
MachinesBlueprintsView
MachinesImagesView
MachinesActivityView

MachinesWorkloadCard
MachinesComponentCard
MachinesResourceCard
MachinesBlueprintCard

MachinesComponentView
MachinesVmView
MachinesContainerView

MachinesConsoleView
MachinesTerminalView
MachinesLogsView
MachinesMetricsView
MachinesNetworkView
MachinesStorageView
MachinesSnapshotsView
MachinesDetailsView

MachinesCreateMenu
MachinesCreateEnvironmentDialog
MachinesCreateWorkloadDialog
MachinesAddComponentDialog
MachinesBlueprintDeployDialog

MachinesResourceMeter
MachinesStateBadge
MachinesOperationProgress
MachinesEmptyState
MachinesErrorState
```

Split further wherever responsibility becomes large.

---

# 52. No Monolithic Render Functions

Avoid:

```text
renderEverything()
renderMachinePanelWithEverything()
```

Each component owns:

* state subscription;
* rendering;
* cleanup;
* interaction.

All subscriptions must be released when component/tab closes.

---

# 53. Multiple Tabs & Workspace Navigation

Machines provides a unified, persistent tabbed workspace inheriting directly from `OsAppShellBase`.

* Standard OS titlebar with unified 32px height, stretch alignment, tab bar, and native window controls (`—`, `◻`, `✕`).
* The native `+` button in the chrome opens a new **Launchpad** tab.
* Any running or stopped component surface can be popped out into an independent, dedicated tab via `[ ↗ Open in New Tab ]`.
* Dedicated tabs feature a top-left quick-switcher dropdown next to the scope selector to easily switch between instances without closing or losing context.

Example Tabs:
```text
[ 📁 Development ]  [ >_ alpine-builder (Terminal) × ]  [ ⊕ New Tab × ]
```

---

# 54. Scope Combobox & 3-Column Architecture

The traditional sidebar is eliminated in favor of a clean, responsive **3-Column Canvas** paired with a permanent **Scope Combobox** positioned towards the top-left directly below the window titlebar.

### Scope Selector (Top-Left):
* `[ 📦 <Active Environment> ▾ ]`: Shows current environment with live health indicator dot, switching between `Compute Environments`, `Launchpad (Hub)`, and `Global Catalogs` (`Blueprints`, `Images`, `Activity`).
* Zero redundant breadcrumbs.
* Context-aware action controls positioned on the right of the header (`+ New ▾` for Environment view, Power/Fullscreen controls for dedicated surface tabs).

---

# 55. Launchpad View (New Tab)

Opening a new tab or selecting Launchpad from the Scope Combobox presents the **Machines Launchpad**:

* **Full-Width Layout**: Fluid CSS grid spanning 100% viewport width without artificial side gutters or scrollbar flicker.
* **Compute Environments Section**: Interactive environment cards displaying live CPU/RAM metrics, workload/component counts, and direct `Open →` actions.
* **Global Catalogs & Tools**: Direct exploration cards for `Blueprints`, `Images`, and `Activity`.
* **Instances & Quick Connect**: 1-click launch buttons directly into Terminal (`>_`), Logs (`▤`), or Metrics (`📊`) for active workloads.

---

# 56. Environment View — 3-Column Master-Detail Canvas

Selecting an Environment renders the flagship **3-Column Canvas**:

```text
┌────────────────────────┬─────────────────────────┬──────────────────────────────────────────────┐
│  Column 1: Workloads   │  Column 2: Components   │  Column 3: Live Details & Surfaces           │
│  (~240px)              │  (~280px)               │  (flex: 1 auto)                              │
├────────────────────────┼─────────────────────────┼──────────────────────────────────────────────┤
│ ❖ Workloads (Count) +  │ Filter [All Types ▾]  + │ Header: [● Comp Name] [Start/Stop] [↗ Pop]  │
│                        │                         │ Tabs: [📊 Metrics] [>_ Terminal] [▤ Logs]    │
│ ● Core Stack           │ [Kanban] Stack Overview │                                              │
│   2 instances · 2 run  │                         │ [ Live Active Surface Viewport             ] │
│                        │ ● postgres-db           │ [ Real XTerm.js / Live Telemetry / Logs    ] │
│ ○ Analytics            │   container · 10.0.3.10 │ [                                          ] │
│   1 instances · 0 run  │                         │                                              │
│                        │ ● ubuntu-dev            │                                              │
│                        │   incus-vm · 10.0.3.11  │                                              │
├────────────────────────┴─────────────────────────┴──────────────────────────────────────────────┤
│ Footer: CPU: 12% · RAM: 512 MB                                                                   │
└──────────────────────────────────────────────────────────────────────────────────────────────────┘
```

* **Column 1 (Workloads)**:
  * Lists all composed workloads in the environment.
  * Header contains `+ New Workload` action button.
  * Bottom status footer displays aggregated live CPU & RAM usage.
  * Clicking a workload selects it and populates Column 2.

* **Column 2 (Components)**:
  * Header contains an icon dropdown filter (`All Types`, `VMs Only`, `Containers`, `Running Only`) and `+ Add Instance`.
  * Top entry provides 1-click selection of the **Workload Overview**.
  * Lists all matching machines and containers with runtime type and IP address.
  * Clicking a component selects it and displays its live surface in Column 3.

* **Column 3 (Details & Live Surfaces)**:
  * **Workload Overview**: Displays bulk Start/Stop All controls, stack blueprint metadata, and component breakdown table.
  * **Component Inspector**:
    * Top bar with runtime type pill, IP, status dot, Start/Stop/Restart buttons, and `[ ↗ Open in New Tab ]`.
    * In-place surface switcher tabs: `[ 📊 Metrics & Specs ]`, `[ >_ Terminal ]`, `[ ▤ Live Logs ]`, and optional `[ 🖥 3D Display ]` for VMs.
    * Live viewport mounting real XTerm.js terminal, real-time telemetry graphs, live streaming logs, or interactive Spice/WebRTC 3D console.

---

# 57. Real Terminal Engine (XTerm.js & Linux PTY)

Terminal surfaces in Machines utilize the native OS terminal stack (`TerminalSurface.js`):

* Integrated xterm.js v5+ with `FitAddon` and true terminal styling matching `org.appmage.Terminal`.
* True Linux PTY streaming via `TerminalRpc.createSession` and `TerminalRpc.attachSession` executing `podman exec -it` or `incus exec`.
* Live bidirectional ANSI escape handling, resize geometry sync, and clipboard integration.

---

# 58. Dedicated Popped-Out Surface Tabs

Clicking `[ ↗ Open in New Tab ]` on any component promotes that live surface into its own tab:

* Full viewport terminal, console, metrics, or logs view.
* Top-left header displays the Quick Switcher combobox (`[ <Component Name> (<Surface>) ▾ ]`) enabling instant context switching to other instances.
* Right header retains live status badge, power controls (`Start`/`Stop`), and fullscreen toggle (`⛶`).

```text
Overview
Terminal
Logs
Resources
Network
Storage
```

---

# 60. VM Console UX

Console should dominate the VM view.

Layout:

```text
AppMageOS Test                      ● Running

[Console] [Overview] [Resources] [Network] [Storage] [Snapshots]

┌─────────────────────────────────────────────────┐
│                                                 │
│              LIVE VM DISPLAY                    │
│                                                 │
└─────────────────────────────────────────────────┘

CPU 18%   RAM 1.3 / 4 GB   GPU 12%

Stop   Restart   Snapshot   ...
```

Requirements:

* responsive fit;
* aspect preservation;
* keyboard focus indicator;
* pointer capture;
* release-pointer shortcut;
* reconnect indicator;
* full-screen/window expansion where supported;
* boot-from-power-on visibility;
* no separate native SPICE viewer window.

---

# 61. Container Terminal

Use the normal AppMageOS Terminal infrastructure when possible.

Provide:

```text
Open Terminal
```

and optional inline terminal tab if supported cleanly.

Do not implement another full terminal emulator unnecessarily.

---

# 62. New Menu

`+ New`:

```text
Environment
Workload
From Blueprint
Virtual Machine
System Container
Container
```

Context determines where the new resource is placed.

---

# 63. Fast VM Creation

Selecting:

```text
Virtual Machine
```

shows:

```text
Choose an operating system

AppMageOS
Ubuntu
Fedora
Arch Linux
Other
```

Then minimal form:

```text
Name
CPU
Memory
Disk

Create
```

Everything else under:

```text
Advanced
```

---

# 64. System Container Creation

Same OS-first experience:

```text
Ubuntu
Fedora
Arch Linux
Other
```

Then:

```text
Name
CPU
Memory
Disk
Create
```

---

# 65. OCI Container Creation

Simple:

```text
Image
Name
Ports
Environment
Volumes
```

Advanced:

* command;
* entrypoint;
* capabilities;
* devices;
* resource controls.

---

# 66. Blueprint UX

Blueprint catalog should feel like application templates, not YAML files.

Examples:

```text
AppMageOS Development
Complete AppMageOS build and test environment

Web Development
Node + PostgreSQL + Redis

Rust Development
Rust toolchain with persistent build cache
```

Click:

```text
Create
```

Show exactly what will be created.

---

# 67. Blueprint Deployment Review

Before applying:

```text
Creates:

Builder          Container
PostgreSQL       Container
Test OS          AppMageOS VM

Resources:
Source mount
Build cache
Development network
```

Only ask for Blueprint parameters that do not already have sensible defaults.

---

# 68. Manual Workload Composition

New Workload:

```text
Empty Workload
```

Then:

```text
+ Add Component
+ Add Resource
```

Users may mix:

* Podman;
* Incus container;
* Incus VM.

After configuration:

```text
Save as Blueprint
```

---

# 69. Images View

On top, the storage that virtual machines and system containers share, with **Make larger…**
(§86.2d). Below it a unified view grouped by category:

```text
Virtual Machine Images
System Container Images
OCI Images
```

Actions:

```text
Download
Import
Delete
Prune unused
```

Do not pretend all image formats are interchangeable.

---

# 70. Activity View

Show:

* current operations;
* completed operations;
* failures.

Examples:

```text
Downloading AppMageOS 0.2        73%
Creating Ubuntu VM               Complete
Restoring Development Snapshot   Failed
```

This integrates with TaskRunner rather than creating another OS-global task UI.

---

# 71. Event-Driven UI

No component may perform periodic lifecycle refreshes.

UI subscribes to backend events.

Examples:

```text
component.state.changed
operation.progress
metrics.updated
console.state.changed
workload.health.changed
```

When an app/tab becomes invisible, optional high-frequency subscriptions should be suspended.

---

# 72. UI Performance Rules

No:

```text
setInterval(refreshEverything)
mass DOM rebuilds
large JSON stringify/parse loops
blocking transformations
```

Use targeted state updates.

Virtualize large lists if necessary.

Console rendering is handled by `<video>` and browser media stack, not manual canvas copying.

---

# 73. Search / Command Integration

Machines should support a lightweight omnibox/search action.

Example search:

```text
ubuntu
```

results:

```text
Create Ubuntu VM
Create Ubuntu System Container
Ubuntu Test — Running
```

This can later integrate with AppMageOS OmniSearch.

Do not delay V1 for deep global OmniSearch integration.

---

# 74. Advanced Mode

Normal UI hides engine internals.

Advanced details may expose:

```text
Provider: Incus
Project: user-1000
Runtime name
Image fingerprint
Incus config
Podman labels
IP
MAC
storage IDs
```

Expert users should never feel locked out of underlying details.

---

# 75. Errors

Errors must say:

```text
what failed
why
what can be done
```

Bad:

```text
Failed to create machine
```

Good:

```text
Ubuntu VM could not start because KVM acceleration is unavailable in this environment.

You can:
• use a System Container instead
• enable nested virtualization
```

---

# 76. Capability-Aware UX

Use PlatformCapabilityService.

If:

```text
KVM unavailable
```

disable VM creation with explanation.

If:

```text
GPU unavailable
```

show:

```text
Software graphics
```

rather than failing creation.

If Incus unavailable:

show remediation/provisioning state.

---

# 77. Destructive Operations

Environment deletion:

```text
Delete Development?

This removes:
3 workloads
7 components
4 managed volumes

External resources will not be removed.
```

Never rely on vague confirmation text.

---

# 78. Device Scope UX

Normal users see user Environments.

Administrators may switch:

```text
My Environments
Device
```

Device tab requires elevation for mutating actions.

Do not mix device infrastructure casually into normal personal views.

---

# 79. Default Built-In Experience

After first launch:

```text
Environment: Default
```

Blueprint catalog contains at minimum:

```text
Ubuntu
Arch Linux
Fedora
AppMageOS
```

These may initially be simple one-component Blueprints/component presets.

---

# 80. V1 AppMageOS Experience

User should be able to perform:

```text
Machines
→ New
→ Virtual Machine
→ AppMageOS
→ Create
```

Machines:

```text
downloads image if absent
verifies it
imports it
creates VM
starts it
opens Console
```

User sees:

```text
UEFI
Plymouth
greeter
AppMageOS desktop
```

without leaving Machines.

---

# 81. V1 Developer Experience

A developer must be able to:

```text
create Environment
create Workload
add PostgreSQL Podman container
add Ubuntu system container
add AppMageOS VM
mount source tree
configure network
start workload
open terminal/log/console tabs
save workload as Blueprint
```

without editing config files manually.

---

# 82. UI Verification

Must test:

* multiple open tabs;
* multiple VM consoles;
* logs while console active;
* VM creation while another is running;
* rapid tab switching;
* app minimize/restore;
* app close/reopen;
* service restart;
* failed provider connection;
* event reconnect;
* long image download;
* large log stream.

No event-loop/UI starvation.

---

# 83. Accessibility

Use AppMageOS standard accessibility conventions.

All controls:

* keyboard reachable;
* clear focus;
* accessible name;
* meaningful status;
* no color-only status information.

Console must have explicit keyboard-focus state.

---

# 84. Final V1 Exclusions

Do not implement yet:

* AppMageOS system-container runtime;
* Kubernetes management;
* Incus clustering;
* multi-host scheduling;
* cloud provisioning;
* GCP pool orchestration;
* `/try` website;
* Blueprint marketplace;
* community sharing;
* full Compose visual editor;
* organization/group environment UI;
* HA/live migration;
* automatic autoscaling.

Architectural hooks may exist, but these cannot expand V1.

---

# 85. Final Acceptance Scenario

V1 is complete only when the following works entirely through the backend first and then through the UI:

```text
Create Environment: Development

Create Workload: AppMage Development

Add:
• Redis — Podman
• Ubuntu — Incus system container
• Fedora — Incus VM
• AppMageOS — Incus VM

Configure:
• volumes
• source mount
• memory/CPU
• dependencies

Start Workload

Observe:
• real-time state
• metrics
• logs

Open:
• Redis logs
• Ubuntu terminal
• Fedora console
• AppMageOS console

Restart AppMageOS

See entire VM boot

Save Workload as Blueprint

Stop Workload

Restart Machines backend

Verify all runtime state reconciles correctly

Start Workload again

Delete Environment

Verify all owned runtime resources are cleaned correctly
```

No polling-based state refresh.

No synchronous Machines code.

No Incus/Podman CLI wrapping in normal paths.

No duplicate runtime source of truth.

No event-loop starvation under concurrent operations.

---

# Implementation Order

## Stage 1 — Backend

Implement in this order:

1. domain schemas;
2. file metadata store;
3. event bus/state store;
4. provider interfaces;
5. Incus provider;
6. Podman provider;
7. managers;
8. image sources/catalog;
9. Blueprint engine;
10. console manager;
11. metrics;
12. RPCs;
13. os-cfg;
14. AppCenter provider integration;
15. recovery/reconciliation;
16. stress/performance tests.

**STOP.**

Return complete Stage 1 test report.

Do not build UI until Stage 1 passes.

## Stage 2 — UI (Finalized Architecture)

The Machines application UI provides a modern, high-performance virtualization and container management workspace adhering to AppMageOS design standards.

### 1. Launchpad (Startup Hub & Workspace Launcher)
- **Centered Hero Grid**: An office-style centered hub (`max-inline-size: 1040px; margin: 0 auto;`) providing a stunning first impression on startup.
- **Compute Environments**: Cards showing active workload counts, total component counts, and real-time live health dots with instant drill-down.
- **Global Catalogs & Tools**: Cards linking to Blueprints, Images, and System Activity audits.
- **Instances & Quick Connect**: Live component cards across all environments offering one-click access into dedicated Terminal, Live Logs, Metrics Telemetry, and 3D Display.
- **Cleaned Navigation**: Dedicated "+ New" button houses environment creation, keeping the launchpad body purely exploratory.

### 2. Context Bar & Universal Header
- **Scope Selector Combobox**: Unified dropdown switching between Launchpad, Environments, Blueprints, and Images.
- **Permanent Default Workspace**: The "Default" environment is auto-created and guarded against deletion. Custom environments feature a contextual delete trigger backed by `AppMageDialog.confirm`.
- **Streamlined `+ New` Action Button**: Houses the 4 primary creation entities:
  1. *Virtual Machine*
  2. *Application Container*
  3. *System Container*
  4. *Environment / Workspace*
- **Zero-Leakage Labels**: Implementation tech is cleanly abstracted away from user menus (e.g. "Application Container", "System Container", "Virtual Machine" instead of "(Podman)", "(Incus OS)", or "(Incus KVM)").

### 3. Flagship 3-Column Workspace Canvas
- **Column 1 — Workload Stacks (240px)**: Lists logical application tiers with live health indicators and stack controls.
- **Column 2 — Components (280px)**: Displays instances belonging to the active workload with runtime type badges, IP addresses, and state pills.
- **Column 3 — Inspector & Live Viewport (Flex)**: Comprehensive details, quick restart/reset triggers, and inline tabs for Terminal, Logs, Telemetry, and 3D Display.

### 4. Dedicated Edge-to-Edge Component Tabs
- **Full-Window Surfaces**: Any component can be popped out into a dedicated tab (Terminal with xterm.js, Live Logs, Telemetry charts, 3D WebRTC console).
- **Header Suppression**: Suppresses the top Scope Selector in dedicated tabs to maximize usable screen real estate.
- **Precision 1px Edge Alignment**: Configured with 1px padding on the window chrome and flush `.oas-workspace` bounds for seamless tab-to-viewport transitions.

### 5. Native OS File Chooser & Dialog Contracts
- **Elimination of Raw Browser Dialogs**: All destructive actions (deletions, baseline resets) route through `AppMageDialog.confirm` and `AppMageDialog.alert`.
- **Native File Picker**: Local file paths in image attachment and VM ISO boot media wire into `showFileSelectorDialog("open-file", ...)` via the system `resource_picker` modal.

### 6. 3D Hardware Acceleration & Native Embedded SurfaceHost Console
- **Local Console (Zero-Flash Native SurfaceHost)**: Replaces browser-local streaming with direct Wayland compositor embedding via the platform [SurfaceHost Architecture](../../../specs/surface-host-embedded-window-architecture.md). Machines allocates an unmanaged DOM slot, and `SurfaceClaimManager` intercepts `appmage-spice-viewer` during `view_pre_map_signal` with a single-use token. The native SPICE display is reparented into the DOM slot's translation node with hardware clipping (`limit_region`), zero first-frame flash, 0% CPU rendering suspension on tab switch, and native input/popup capture.
- **Remote /Try Console (SPICE WebRTC Streaming)**: Retains the hardware-accelerated GStreamer/WebRTC peer connection pipeline strictly for remote browser access and external web sessions where native Wayfire compositor embedding is not physically available.
- **virtio-vga-gl with SPICE GL**: Full 3D guest rendering via host DRM render node (`/dev/dri/renderD128`) for 60 FPS guest graphics.

---

# Required Engineering Discipline

Every individual domain unit must be a separate class.

Every provider must be isolated behind an adapter class.

Every manager must have one clear responsibility.

RPC classes contain no business logic.

UI components contain presentation/controller logic only, never runtime engine logic.

No synchronous I/O.

No synchronous subprocess calls.

No lifecycle polling loops.

No giant service.

No giant UI component.

No duplicate runtime source of truth.

No unnecessary new daemon when an existing AppMageOS service can own the responsibility.

The dedicated console/media bridge remains separate because media encoding must not share the main application event loop.

Machines should be architecturally boring underneath and extraordinarily simple to use on top.

---

# 86. Agent Control Contract and Hardening Record (2026-10-12)

This section records what is implemented and verified after the agent-control hardening pass. It supersedes any earlier checked box
in the audit tracker; the tracker is evidence history, this section and the generated contracts are current.

## 86.1 One executor for human and agent

`apps/machines/src/client/components/OsMachinesApp.js` owns the window and its
plain `command`/`state` fields. The automation-only Domain/Feature/CommandRegistry
has been removed. The shared component lifecycle registers those fields once;
header, scope menu, tab bar, views, dialogs and agents use the same executor.
There is no parallel agent handler, intent catalog or app registry. Real
collections (`environments`, `workloads`, `components`, `blueprints`, `resources`,
`images`, `operations`) remain on the window and are re-read from the owning
RPCs after mutation. State events patch health; structural events coalesce reads.
Canonical linked app guidance lives in the package's `docs/`, while test-only
job inventories live in `tests/qualification.json`. The package move preserves
prior job definitions but marks their source review partial/stale: it is not
automatic exhaustive app or release requalification.

- `machines.state` reports readiness and which collection failed to load. A failed collection is an error state, never an
  empty list; `machines.refresh` retries.
- Destructive commands need `confirm:true`. The human views confirm first, then run the same command with `confirm:true`.
- Every mutating command has an independent verifier that reads the owning service (not the window's copy). A verifier that
  fails is `VERIFICATION_FAILED`, not success. Long provisioning and image pulls are verified only as *accepted*
  (record exists and is not in error, operation running or completed); completion is read from inventory.
- Terminal input is a command (`machines.terminal.input.send`) with the same contract as the Terminal app's own: it runs
  text in the component's shell as the user, needs `confirm:true`, requires the terminal to be open and connected for that
  component, returns no output, and is verified only as accepted by the Terminal service. Reading terminal output stays a
  Terminal-service concern.
- Graphical console controls are commands verified from the native viewer's own status (`status` control reply), never from
  the request: autoscale, fullscreen (only the window system's confirmed state counts, not the requested flag), grab release,
  screenshot (server-chosen file in the per-user `$XDG_RUNTIME_DIR/appmage/spice-shots` directory, read back as a regular
  file with a PNG header and the reported size) and reconnect. A key combination is verified only as queued on the SPICE
  inputs channel (the viewer's `combos_queued` counter and `last_combo`); that the guest acted on it is not observable and is
  reported as `not-observed`. Pointer capture is the native viewer's own SPICE grab: the viewer reports it from the
  `mouse-grab`/`keyboard-grab` signals (`grab_active`), and `cursor-capture.set` is verified only by that readback, so a
  capture SPICE does not confirm fails verification. In native mode the capability bar's cursor toggle runs the same command;
  the browser pointer lock applies to the WebRTC fallback only. The HUD pin keeps the fullscreen capability bar visible; it is
  a presentation state of this window (not a native window pin) and is verified from the view, bar and rendered button. There
  is no Machines search UI, so there is no search command.

## 86.1a Only the busy machine refuses

An app runs one command at a time (`COMMAND_BUSY`). Commands that change one machine or the machines of one workload are taken out
of that (`overlaps: true`), because stopping one can take ten seconds and everything else would be refused so long.
`machineAlone` (`OsMachinesApp.js`) keeps the machines a command works on. A second command for one of them is refused with
`COMPONENT_BUSY` before anything is sent. It does not wait: a click that takes effect long after it was made surprises people.
Work that goes on in the service after 12 seconds keeps its machines until its operation is no longer running.

This list is per window. For another window or `os-cfg` the service has its own rules: it refuses while a machine is made,
reset or remade (leases), and does changes of hardware, devices and ports one after another (`ComponentManager.inTurn`). A
start and a stop from two windows are not held apart. Tabs, scopes and everything that makes or deletes environments, blueprints and images still take turns.

## 86.2 Backend decisions

| Area | Decision |
| --- | --- |
| Environment deletion | A non-empty environment is refused (`ENVIRONMENT_NOT_EMPTY`); there is no implicit cascade. |
| Component deletion | The record is removed only after the engine instance is confirmed gone. Only an authoritative provider not-found (HTTP 404 or an error envelope carrying 404) skips engine deletion; an ambiguous lookup (transport failure, empty answer, error envelope) or a failed deletion keeps the record and returns the error. Start and restart never re-provision on an ambiguous lookup. |
| Engine listing | A failed listing is *unknown*, never empty: components keep their last state flagged `unknown`, and nothing is reaped. |
| Storage boundary | Entity type, opaque id (`^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$`, no `..`), scope and uid are validated in `MachinesMetadataStore`. Device scope fails closed at two layers: `ScopeGuard.assertUserScope` runs first in every manager operation that could touch an engine instance (so no provider is called before a denial), and the store refuses device-scope mutation (`DEVICE_SCOPE_FORBIDDEN`) until a privileged path is designed; `Root1ClientService` existence is not authorization. RPC schemas use the same id and a `user|device` scope enum. |
| Sizes | The requested `sizeString` is authoritative and derives the byte count; an unsupported size is rejected. A disk `sizeString` is preserved and reaches the engine; memory limits no longer fall back to the 2 GiB default. |
| Network mode | `bridge|host` is stored on the component intent and reaches the container engine; other values are rejected. |
| Security options | `security` is strict: an unsupported choice such as `privileged` is rejected, not downgraded. The dialog no longer offers it. |
| Environment policies | Lifecycle defaults and quotas are persisted and read back. Quotas are stored intent; the service does not enforce them. |
| Image list | `MachinesImageRpc.list` answers `{ images, unread }`. When one engine doesn't answer, the images of the other stay and `unread` names the missing kinds; the page, `machines.inventory` and `os-cfg machines image list` show it. It fails only when nothing asked for could be read. |
| Ports | A port of an app container or system container is bound to `127.0.0.1` unless `openToNetwork` was chosen. Incus passes ports on to a VM only in NAT mode, which can't be limited to this computer, so a VM with ports is refused (`VM_NO_PORTS`) and is reached at its own address. |
| Access to this computer | Folders, USB devices, a device file, `networkMode: "host"` and an open port are asked about on every route (`ai/permissions/MachineAccess.js`), and the window asks the person for the last three. A blueprint can't hold any of them (`BLUEPRINT_NO_ACCESS`). |
| Image pulls | `MachinesImageRpc.pull` returns the running operation immediately. Cancelling aborts the engine request; a cancelled operation is never relabelled completed or failed. |
| Blueprints | Export writes dependencies by component name and keeps ports. Apply validates the environment, resolves dependencies in two passes (any order), rejects dangling dependencies and undeclared parameters before creating anything, and substitutes `{{name}}` placeholders. |
| Image sources | `incus-remote` sources use a local fingerprint or alias when present, otherwise pull from the configured remote named by `source.remote` or an alias prefix (`images:`). Remotes come from explicit Incus client configuration (`INCUS_CONF`, `~/.config/incus/config.yml`) first; names it does not define are looked up once, read-only, from the installed client's built-in defaults (`incus remote list --format csv` run without a shell, with a throwaway private `INCUS_CONF`, a 5 s timeout and a 64 KiB output bound). This is the one place Machines runs the Incus CLI, for client metadata only; every runtime effect uses the daemon API. An unknown remote is refused and no URL is hardcoded. |
| Provider results | Hardware and lifecycle updates return `providerApplied` (and `providerError`); a stored intent that the engine did not accept is visible. |
| Default environment | System-owned: identified by its flag, never by the name `Default`, and not claimable by callers. |
| Events | Broadcast events carry `sequence`, `environmentId`, `workloadId`, `componentId` and `payload` at top level; `data` keeps its historical meaning. |

## 86.2a Console RPC boundary (M-019)

`MachinesConsoleRpc.startNativeSession`, `requestSession` and `startSession` take only an owned user-scope `incus-vm`
`componentId` (strict schemas). The runtime name and SPICE socket are derived on the server; a caller-supplied `vmName`
or `spiceSocket` is rejected, and `ConsoleManager` refuses any VM name or socket path other than the derived one. The only
caller in the repository, `MachinesConsoleView`, already sent just the component id.

The console bridge signals on a unix socket in a private folder of the account (`machines-bridge/signaling_socket.py`),
never on a network port.

## 86.2b Native viewer boundary (M-020)

`appmage-spice-viewer` accepts only a plain `.png` file name for screenshots and writes it with `O_EXCL|O_NOFOLLOW` into a
private directory it verifies it owns; the RPC no longer takes a path. `send-combo` replies an error when the display is
inactive or the combination is unknown (it used to reply ok), and `status` carries `fullscreen_confirmed`,
`window_state_seen`, `display_active`, `combos_queued` and `last_combo`.

## 86.2c A machine keeps its disk

A virtual machine or system container keeps its disk when it stops. A throwaway one is an explicit choice when it is
made (`throwaway` in its record). Stopping it erases it, so stop refuses
(`THROWAWAY_STOP`) and only delete, which always asks, ends it. Reset is for throwaway machines and is refused for one
that keeps its disk.

Until 0.3.0 the create dialog marked every new machine as one that Incus erases at stop. `ComponentManager.keepDisks`
corrects those when Machines starts and at every listing. A machine it couldn't correct yet is not stopped.

## 86.2c.1 What replaces something is on the disk first

Closing the ports of an app container, Reset and a change to a Box make something new in place of something old. The old one is
deleted only through `deleteReplaced` (`managers/Replaced.js`), which first has everything written to the disk (`sync`) and stops
when that fails. `tests/replaced.test.js` fails on any other place that deletes an instance.

| Step | What is checked before the old one goes |
| --- | --- |
| Close the ports, machine running | The new one is on the disk, has the same volumes and program, was started, and the engine says `running`. Whether the program in it answers is not checked. |
| Close the ports, machine stopped | The same, but it is not started: the program of a person never runs without being asked for. |
| Reset | The new one is on the disk. It is started only after the old one is gone. This is the exception: the person agreed to lose what is in the old one. |
| Change to a Box | The image of the new container is on the disk. The container itself is made after the old one is gone, because a Box is found by one fixed name. Nothing of the person is in it (its files are in the home volume). If this is cut off, the Box stays `pending`, and a retry makes the container. |

The result of the write-out is checked for the file system that holds Podman's store. For Incus, whose files only root can see, a
`sync` of everything runs; it reports no error of a single file system.

Podman notes `removing` for a container before it deletes its first file. After a restart of the computer Podman finishes such a
deletion itself. When only Podman or the session server ended in the middle, the note stays and Podman can't read the container
any more. `settleCopies` (`managers/OpenPorts.js`) reads the note: the other one of a pair that carries the label `io.appmage.replaces` is then the machine, and
the deletion is finished. The image that closing the ports keeps is deleted only when the old container is there with all its
files.

## 86.2d Shared storage

Virtual machines and system containers share the Incus pool `default`, a btrfs file system in one sparse file.
`managers/MachineStorage.js` is the only code that reads or changes it.

| Question | Answer |
| --- | --- |
| How large may it be? | What it holds now, plus the free space of the disk, less the low-space reserve (`lowSpaceThreshold`), in whole GiB. Counted from the content, not from the file, which can only be larger, so the limit is on the safe side. |
| How does it grow? | `PATCH /1.0/storage-pools/default` with the new `size`: Incus enlarges the file and the file system while machines run. It is success only when the new size is read back. A pool on its own disk or partition is refused. |
| Who may? | Whoever may manage machines (the Incus socket decides). `MachinesResourceRpc.growStorage` is `local-write`, and an allowance for the Assistant asks each time. |
| Does an image fit? | Asked before a record or a download exists. The size comes from the installed client (`incus image list <remote>: <alias> --format json`), for its built-in remotes only, with a throwaway configuration and an 8 s deadline. Together with the list of remotes (86.2) this is all the client is used for. Twice the download size in the pool is a low estimate: it stops what has no chance and lets a doubtful one try. |
| And when it isn't known? | Never refused. The engine's "no space left on device" becomes `NO_SPACE` with a sentence a person can act on, in `IncusProvider`, for every request and operation. |

Open: an account that may not reach the Incus socket has no machines of its own yet. That is planned after 0.4,
with a restricted project for each account and its own limit in this storage.

## 86.3 Verification status

Host: `tests/machines-agent-control.test.js` (contract, human entry points, events, shadowing guard, inventory/script
agreement), `tests/machines-backend-fixes.test.js` (regressions that fail on the previous source), and the existing Machines
suites. Installed: `just test-machines-live <instance> <uid> [--pull <ref>] [--cancel-pull <ref>]` creates only owned,
uniquely named fixtures, uses an already-cached image (it never downloads without an explicit budget flag), restores the
inventory exactly, and prints qualification evidence only after cleanup. Jobs it could not run are listed as blocked with the
reason. Installed evidence is development-instance evidence, not release-image certification; see the audit tracker for the
current run record.

## 86.4 Alpine presets

The supported Alpine Incus presets (catalog VM and system-container variants, Create VM, Create System Container and
Pull Image dialogs) select `images:alpine/3.24`, the release measured as available for both `virtual-machine` and
`container` on the configured `images` remote; `alpine/3.20` is no longer published there. Labels, `reference` and `alias`
agree in every location, and `tests/machines-alpine-presets.test.js` fails if a preset drifts back or the dialog fallbacks
disagree with the catalog. OCI Alpine entries (`docker.io/library/alpine:*`) are unchanged and existing user records are
not migrated. The installed qualification takes its VM fixture from the catalog preset
(`just test-machines-live <instance> <uid> --vm-preset alpine`), so the proof covers the input the dialog forwards rather
than a hand-typed image.
