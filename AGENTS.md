# AppMageOS: Agent Instructions

Welcome to the AppMageOS repository. You are an AI agent assisting in the development of a next-generation, immutable, AI-first, web-native Linux distribution.

This file is the definitive guide for how you should operate, write code, and manage the workspace.

**Note: `GEMINI.md` is symlinked to this file. Always modify `AGENTS.md` directly.**

**Troubleshooting or driving any first-party app's UI (installer, desktop
shell, Settings, panels/overlays)? Use `os-cfg ui` (§13) — inspect and act
on the live DOM/JS state directly, don't infer from logs or screenshots when
the surface is reachable.** This is a default tool, not a last resort.

Do not build an OS image without explicit permission from the person you are
working for: it is slow and uses a lot of disk and CPU.

## 1. The OS Vision (Context)
Before executing any task, understand what we are building:
*   **Immutable Core:** Production and live images run directly from a disk-backed read-only EROFS root. The root filesystem is never copied to RAM. `systemd-sysext` manages immutable root filesystem extensions. There is no traditional package manager (`apt`, `pacman`) for the host. Development images use a normal writable ext4 root for fast synchronization and testing.
*   **Systemd Absolutism:** Everything is managed by `systemd`. No init.d, no alternative network managers.
*   **Wayland Only:** We do not use X11. The compositor is Wayfire (wlroots-based).
*   **Web-Native Shell:** No GTK/Qt/KDE for the core DE. The UI is a WebKitGTK-based web-native desktop shell leveraging the system's explicit-sync Wayland rendering engine.
*   **Boxes:** Machines owns per-user Linux, Android (Waydroid) and Windows (Wine) Boxes. Reserve system extensions for host capabilities.
*   **First-Class Cloud:** Object storage and remote mounts are handled via `rclone`.
*   **Remote Multi-User:** We support simultaneous multi-user Wayland sessions via custom WebRTC streaming (PipeWire + GStreamer + webrtcbin + custom Wayfire plugin).

## 2. Directory Structure & Navigation
Maintain strict adherence to this directory structure:
*   `project/`: documentation and project-wide definitions.
    *   `project/docs/`: The central documentation hub, partitioned into `user/`, `developer/`, `architecture/` and `ai-agent/` guides. Must use YAML frontmatter.
    *   `project/workflows/`: repeatable processes that are followed step by step (see "Workflows" below).
    *   `project/agent-contracts/generated/`: the generated agent capability catalogue.
*   `subsystems/`: platform capabilities and `web-runtime/` — the web-native application runtime, desktop shell, App Center, and default OS web applications.
*   `mkosi.conf`, `mkosi.repart/`, `mkosi.profiles/`, `mkosi.extra/`, `mkosi.initrd*`: mkosi image definitions — base packages, partition layout, per-profile overrides, and files overlaid onto the built image (including the compositor config for Wayfire).
*   `scripts/`: Build, sync, and device-management tooling, driven through the `Justfile`.
*   `dist/`: Ephemeral directory for compiled OS images (a symlink to build output outside the repo). Do not commit files here.

Bugs and feature requests are tracked as GitHub issues; see `CONTRIBUTING.md`.

## 3. Working on Applications and Platform Rules

### Existing application workflows and platform UX

Before modifying any application, trace the existing user workflow, component hierarchy, shared platform controls, command bindings and app-specific guidelines. Integrate changes into those same surfaces. Reuse the platform and app components for navigation, menus, dialogs, forms, tasks and feedback. Do not invent parallel workflows, one-off controls or unrelated launchpad panels. Extend the shared component when a capability is missing. Verify the real entry points, interactions, narrow and wide layouts and translated labels on a live instance before claiming UI completion.

### First ten minutes, live session first

A new person's first contact is the live USB session, then the installer, the
first login and first use. Any change touching startup, the live session, the
installer, the login screen, the Assistant or the network must meet
[First-Run Experience and Connectivity](project/docs/architecture/specs/first-run-experience-and-connectivity.md):
- **Connectivity:** use the one connectivity signal and the Assistant
  readiness state. Never add your own online check.
- **Retries and waits:** pause while offline and wake on reconnect. Every
  wait has a deadline.
- **Errors and success:** never show raw errors or claim success early, and
  translate every message.
- **No silent substitutes:** never fall back to a weaker substitute or start
  a large download without saying so.

Answer its review checklist (§7) in your report, and check the change on a
live boot of the dev image, not only an installed system.

### Application structure and control contract

Read [Application Structure and Control](project/docs/architecture/design/subsystems/web-runtime/app-spec.md)
before creating or migrating an app. Each app owns its manifest, layout,
`src/client/components/` including its root component, private backend if any,
vendors, linked Markdown docs, tests and assets. Use plain-JavaScript
`command(metadata, execute)` / `state(metadata, read)` component fields with
shared lifecycle/execution bindings. No mandatory app-local Domain/Feature/
CommandRegistry or separate AI-description file; no parallel compatibility API.
The specification is the required architecture, not proof that all migration
tooling is already implemented.
App Markdown is canonical in the owning `docs/`; general OS/architecture docs
remain in `project/docs/`. Public publication must ingest app docs without a
second handwritten copy. Individual-app sync must derive its scope from package
descriptors and honor instance/source reservations; do not improvise copying.

### Installed apps: one sandbox, one permission list

An installed app (`.appmage`) can use only what the person allowed.
- **Sandbox:** `app-runtime/AppSandbox.js` is the only code that writes an app's unit, the same for
  every app. It starts empty and lists what an app may reach. No per-app exceptions; a backend has
  no network, the host fetches the sites the person allowed. Its window fetches through the backend.
- **Permissions:** `permissions/AppPermissions.js` is the only vocabulary. New ones ask first
  (`prompt: true`). One granted without a question opens no path for data to leave and changes no
  setting.
- **Identity:** tokens come only from the gateway. The same uid is not proof of being the person's
  session; ask for the session's secret too.
- A change to any of this needs an entry with its reason in
  `project/agent-contracts/sandbox-reach.policy.json`; `node scripts/check-sandbox-reach.mjs` (build
  and `just sync`) fails otherwise. If an app needs more, report it; don't open it for one app.
  Details: [app spec](project/docs/architecture/design/subsystems/web-runtime/app-spec.md) §11.1.

### Agent capability catalogue: one generator, one file

What agents can find and run (os-cfg commands, RPC methods, app commands, guides)
is generated from code by **one** command, `just agent-catalogue` (`--check` in
the build and `just sync`), into **one** file,
`project/agent-contracts/generated/catalogue.json`. Scripts and tests read its
`sources` through `scripts/lib/agent-catalogue-sources.mjs`. Never add a second
generator, shard file, search index or hand-written capability list; extend the
catalogue instead. After changing RPC decorators, app commands or os-cfg
commands, run `just agent-catalogue` and `git add` the result. See
[Agent capability catalogue and full coverage](project/docs/architecture/design/subsystems/ai-abstraction/agent-capability-catalogue-and-full-coverage.md) §4.1.

### os-cfg and the Assistant's `os` tool never diverge

Every `os-cfg <group> <command>` that an agent may use is the same command, with the
same name, flags, risk and result, in the Assistant's in-process `os` tool, and the
reverse. Both are built from one definition: never hand-write a second command list,
alias table or "agent subset" for either side. A new os-cfg group or command lands
with its tool equivalent in the same change. The parity test against the catalogue's
`cli` source (`tests/os-cfg-os-tool-parity.test.js`) is strict: there is no known-gaps
list, and any drift fails it. `scripts/check-cli-single-definition.mjs` (build and
`just sync`) fails on a command or pack written outside the specs. The one definition is a `CliGroup` spec
(`system-ui-server/src/server/ai/commands/cli/`); a command that must stay on one side
says so in its own spec with a reason, never in a separate allow-list. This drift must
not happen again: once `os-cfg studio` had no in-process equivalent, so the Assistant
shelled out, hit approval cards and failed to make a video.

### Paths are declared, never guessed

An RPC or os-cfg input that names a file or folder declares it (`paths: { "attachments[].path": "read" }`,
app-spec §11.3.1), nested ones too; one that names a web address declares `destinations`. Permission
checks read that declaration and check the real location; `just agent-catalogue --check` fails on an
undeclared path input, and on an open input (`z.any()`, `z.record()`) without `destinations`. An input that only
stores or shows text is declared `none`, so noting a link asks nothing.

The risk class is always that of the operation that finally runs. An RPC that runs another operation is added to
`WRAPPERS` in `ai/permissions/RealOperation.js`; an input that names a program to run is called `command`,
`exec`, `argv` or `script`. `tests/real-operation-class.test.js` compares each wrapper with the direct call on every
route, and `tests/everyday-requests.test.js` holds common requests free of questions. A change that is also sent to
invited people is outward (`ai/permissions/Sends.js`).

A result counts as read by the Assistant unless its operation declares `returns: "own"`: a finished run answers only
with our own words, numbers, ids, names of apps and settings, and what it was given. Never declare it for a result that
can hold a title, a name or a text somebody else wrote.

### What ends by itself says who renews it

A token, key, certificate, lease or permission with an end is listed in
`project/agent-contracts/lifetimes.policy.json`: what it is, how long it lasts, and who renews it or why it may end.
Name its length with TTL, LIFETIME, EXPIRY, VALIDITY, LEASE, ROTATE_AFTER, VALID_DAYS, MAX_AGE or
TICKET_MS, so that `scripts/check-lifetimes.mjs` (build and `just sync`) sees it; it fails on one without an entry.
Something a person counts on, such as a joined computer, never ends because of a date alone.

### Untrusted text is rendered through the shared helper

Text from a model, the network, a file or another program reaches the page only through `escapeHtml`
or `renderUntrusted` from the client core (app-spec §11.3.2). No app parses markdown or builds HTML
from such text itself, and no first-party page loads a remote picture on its own: `remoteImageHtml`
shows a button that a person clicks. Pages carry a content policy: no event handler attributes
(`onclick="…"`, `onerror="…"`), no inline scripts outside `index.html`.
`scripts/check-client-html-sinks.mjs` and `scripts/check-page-policy.mjs` (build and `just sync`)
enforce it; a deliberate exception carries `// html-ok: <reason>`.

### Addresses, launches and file routes

- **An address only says what to show.** A page reads its address through
  `launchParameter()`/`displayParameter()`, and only names listed in
  `system-ui-server/src/client/core/LaunchParameters.js`. What an app is opened to do (a command,
  a file, a recipient) goes through `DesktopAppRegistryRpc.launchApp`, which delivers it with a
  one-time launch ticket ([app-spec.md](project/docs/architecture/design/subsystems/web-runtime/app-spec.md),
  "Launch addresses and launch tickets").
- **A route that returns a file declares it.** Register it with who may call it, who controls the
  bytes and its fixed content type. Anything not declared as a first-party asset is sent inert.

`node scripts/check-shell-bridge.mjs` (build, `just sync` and the full tests) fails on a client
that reads anything else, a route, event or gateway path without its record, a view, message handler or
listener that breaks the rules in §9.A, and a file-opening command `just sync` does not deploy.

### Every entry of a session declares its audience

A caller is the person's own surfaces, the login screen or an installed app
(`user-session-server/src/shared/audience.js`; the kernel and the token say which, never the
request). What a caller may use is declared where the entry is:
- **RPC:** `permission` in `@rpcMethod` (installed apps), and `loginScreen: true` when the page
  before sign-in needs it; such a method is also listed in `LOGIN_METHODS`.
- **Event sent:** a line in `shared/event-topics.js`. An event reaches an installed app only as an
  answer on its own connection or under a permission it holds. A page listens only for events
  that something sends.
- **Event accepted:** `audience` in `INBOUND_EVENTS` (`session/main.js`).
- **HTTP route:** `access` in its record.

Anything undeclared is the person's alone, and `scripts/check-shell-bridge.mjs` fails the build on it.
Never keep a second list of what a role may call.

### A missing account is not a removed account

The list of online accounts can be unreadable or damaged, and `getAccount()`/`listAccounts()` also leave
out an account whose owner can't be told at the moment. Whatever deletes, stops or hides something
because an account is gone asks `UserAccountService.accountState(id)` and does it only for `"removed"`,
never for `"unknown"` or without an answer, or acts on the `online-accounts-changed` event with the action `removed`.

### Agent docs and finding things: one home per fact

- **Common agent guide** (`project/docs/ai-agent/`, installed at
  `/usr/share/doc/appmage/ai-agent`, listed in its `manifest.json`): one short
  topic per area of the OS (desktop, data, machines, Studio, Projects,
  experiences, avatar, …). It covers what the area is for, when to use it, the
  rules an agent must know, and links to the app's own guides. No detail.
- **App guides** (each app's `docs/`): the detail, for people (`index.md`,
  `usage.md`) and for agents (e.g. Studio's `workflows.md`).
- **Commands and their inputs**: only in code, so in the generated catalogue.
  No guide lists them; guides point to `caps <area>` / `os-cfg <category> -h`.
- **Reading them**: one command opens all three kinds:
  `docs show agent.studio` (a topic), `docs show org.appmage.Studio/workflows`
  (an app guide), `docs show guide:user/projects/index` (a user guide). In the
  Assistant that is `os docs show`; elsewhere it is `os-cfg docs show`.
- **Nobody edits a prompt when adding docs.** The Assistant's base prompt reads
  the installed `manifest.json` each turn and lists every topic, one line each.
  `~/agents.md` (from `/etc/skel`) and the topic `README.md` point to
  `os-cfg docs list` and never list topics by hand.
- **Building an app**: add or extend a common topic that links its guides, and
  add a `manifest.json` entry for a new topic. If the app holds things a
  person names (VMs, tasks, videos), give it an OmniSearch provider with
  `static ownThings = true` and a `ref: {kind, app, id}` on each result. The
  launcher search, the Assistant's `find` and the per-turn `[Named here]` line
  then all find them.
- `node scripts/check-agent-runtime-docs.mjs` (build and `just sync`) fails on
  a link that doesn't open, or a paragraph copied between a topic and an
  app/user guide.

## Workflows
Some processes must be followed identically every time, with no room for improvisation. These live in `project/workflows/`, indexed at `project/workflows/WORKFLOWS.md`, and are specified by `project/docs/architecture/specs/workflow-system.md`.

*   **Automatic trigger:** if a user request matches one of the phrases below, load that workflow file **before** acting on the request — do not improvise the process from general knowledge.
    *   "update the changelog" / "add a changelog entry" → `project/workflows/changelog.md`
    *   "check translations" / "fix translations" / "add translation tokens" / "translation coverage" → `project/workflows/translation-management.md`
    *   "build the image" / "build a dev image" / "rebuild the image" / "build-os" → `project/workflows/image-build.md`
    *   "drive the installer" / "drive the ui" / "automate the desktop" / "run a ui automation job" / "click through the ui for me" → `project/workflows/ui-automation.md`
*   **Manual trigger:** the user can also name a workflow directly (e.g. "changelog", "image-build", "ui-automation").
*   **Execution rule:** once loaded, follow the workflow's steps exactly, in order. If a step's expected result doesn't match, halt and report — do not skip, reorder, or substitute judgment for a failed check. If the workflow itself looks wrong for the situation, raise that as a discrepancy and update the file deliberately; don't quietly deviate in the moment.
*   Release policy (versioning scheme, changelog vs. release-notes split, build IDs, yanking) is documented in [`project/docs/architecture/specs/release-engineering.md`](project/docs/architecture/specs/release-engineering.md).

## Specs state requirements plainly
A spec that implements a request opens with that requirement in plain words, as a product fact
("Encryption is off by default in 0.3.0 because ..."). Never quote or attribute a person in files,
docs, code comments or commit messages. Anything an agent adds beyond the request (a requirement, a
mechanism, a rejected option) is marked as an addition. If a design goes further than the request or
gets more complicated than it, say so plainly **before** building it. When a design feels complicated,
compare it with the stated requirement first: a background job comparing files between accounts was
once built for "keep the downloads and run them from one place"
([shared application storage](project/docs/architecture/specs/shared-application-storage.md)).

## Private names check
`node scripts/check-private-names.mjs` (run by `just sync` and the build) fails when a file contains a
name from a local, untracked list of names that must not appear in the repository. When the list is
absent (as in a fresh public clone) the check skips with a note.

## OSPortal URL
There is exactly one place the OSPortal URL is ever resolved: `OSSupernet.getPortalUrl()`. Never hardcode an OSPortal/artifact URL, never read `APPMAGE_PORTAL_URL`/`APPMAGE_SUBSYSTEM_UPDATE_URL` directly, and never give a privileged daemon or build script its own independent default for it — pass it down from something that already called `getPortalUrl()`, or require it as an explicit, fail-loudly-if-missing input. See [`project/docs/architecture/specs/osportal-url-resolution.md`](project/docs/architecture/specs/osportal-url-resolution.md) — this exists because that rule was once violated in four separate places at once with nothing surfacing the drift until it was hunted down by hand.

## Privilege Elevation & Root Execution
Root decides. Every `org.appmage.Root1` method declares one authorization class in the Root1
authorization table, and Root1 enforces it: the caller's kernel UID, its administrator role, and a
password that a root-owned verifier checked. A process that runs as the person (session server,
session agent, shell, app) may filter and shape a request; it is never the party that states that a
person approved it or that an account is an administrator. A new method without a class fails
`just sync` and the build.
`scripts/check-root1-authorization.py` (build, `just sync`, `scripts/test-all.sh`) checks it. A method
that names a stored record resolves it and checks its owner before it reads or changes anything.

Never shell out to `sudo` for a privileged operation. Privileged work goes through `appmage-rootctl` (an unprivileged D-Bus client) calling `org.appmage.Root1` (`appmage-dbus-server.py`, a root-owned system service), which checks every method against its authorization table (`appmage_dbus_server/authorization.py`) — not through `sudo`, which has no `NOPASSWD` rule for these operations and will always fail with "a password is required." The RPC layer's `verifyElevationToken(...)` check is a first-line convenience gate; Root1's table is the enforcement boundary. See [`project/docs/architecture/specs/privilege-elevation-and-root-execution.md`](project/docs/architecture/specs/privilege-elevation-and-root-execution.md) before adding any new privileged RPC method or D-Bus method — it has the full chain and a checklist. A password is checked by PAM through `appmage-pam-auth`, never by comparing hashes; a check is for the caller's own account and wrong answers are counted (`helpers/own-password.js`, Root1's `elevation.py`). This exists because `SubsystemService.run()` once had exactly this dead `sudo -n` bug.

**Secret and Assistant-control files are registered.** A file that holds a token, key, cookie or
anything that steers the Assistant gets its path from the user-data path helpers
(`protectedStore()` in `system-ui-server/src/server/helpers/user-data-paths.js`) with a protected
kind. The Assistant's sandbox and file checks are built from that registry.
`scripts/check-protected-places.mjs` (build and `just sync`) enforces it.

**Every store of a person's data is classified.** A folder or file our code keeps in a person's data,
settings, cache or state folder is listed in the same file: `registerProtected(..., "private", ...)` when it
holds the person's own content (messages, calls, history, previews of their files), another protected kind when
it holds a secret or steers the system, else `registerOpen()` with the reason. The same check fails on a store
in neither list, in JavaScript, Rust, Python and shell code. The Assistant and installed apps reach private
content through the owning app's commands, never through its files.

## Structured Logging Standard & Invariants
Raw `console.log`, `console.warn`, `console.error`, and `print` are strictly prohibited across production services, RPC classes, client components, and scripts. All code must follow the unified structured logging contract:
- **Server Services & RPCs**: Extend `BaseService` / `BaseRpc` / `BaseClass` from `runtime-kit`, or use `Logger.getLogger("component-name")`.
- **Client UI Components**: Extend `DesktopComponentBase` for OS RPC/UI helpers, or `ComponentBase` for generic UI. Both take one config object (`super(config)` first) and supply `this.log`; generic `ComponentBase` does not supply `rpc()`. App-shell subclasses use `OsAppShellBase`'s documented options signature. See the app specification.
- **Plain Client Helper Classes**: Define a class-level getter `get log() { return this._log || (this._log = new window.Logger(this.constructor.name)); }` (or `static get log()` for static methods) without polluting `Object.prototype`.
- **Automated Validation**: Static invariants are enforced via `subsystems/web-runtime/apps/system-ui-server/tests/no-raw-console-in-prod.test.js`.
See [`project/docs/developer/runtime/structured-logging-guide.md`](project/docs/developer/runtime/structured-logging-guide.md) and [`project/docs/architecture/specs/structured-logging-standard.md`](project/docs/architecture/specs/structured-logging-standard.md) for full patterns, telemetry forwards, and secret redaction rules.

## Async-First Execution & Zero Blocking Synchronous I/O Contract
Synchronous I/O (`fs.readFileSync`, `fs.writeFileSync`, `fs.statSync`, `fs.mkdirSync`, `fs.existsSync`, `spawnSync`, `execSync`) on hot request, RPC, and rendering paths blocks the Node/Bun event loop and causes UI micro-stutters and frame drops on the Wayland desktop shell.
- **Mandatory Async I/O**: All runtime services, RPC methods, gateway handlers, storage managers, and background workers must use asynchronous, non-blocking APIs (`node:fs/promises`, `await writeJsonAtomic()`, `await readJsonSafe()`, `await ensureDir()`, `await fsyncDir()`).
- **Atomic Concurrency**: Use `withFileLock(path, async () => ...)` for state files instead of blocking execution loops.
- **Exceptions**: Synchronous operations are permitted only in CLI scripts executing once prior to daemon handoff or in unit test setups. All production runtime code must be 100% async.

## 4. Documentation & Research Standards
*   **Mandatory Research:** We are targeting the bleeding edge of the 2025/2026 Linux landscape. Before implementing any feature, you MUST research online for the latest tools, configurations, and best practices. Never rely solely on outdated knowledge for Wayland or systemd implementations.
*   **Synchronous Documentation:** You must document everything *as you build*. Do not ignore documentation. As architecture evolves or new constraints are discovered, update the corresponding `project/docs/architecture/` markdown files immediately to ensure they remain the absolute source of truth.
*   **TLS always:** Every connection that leaves the machine uses TLS with certificate verification. There is no switch to turn it off. `scripts/check-security-denylist.mjs` and, for Rust clients built without TLS, `scripts/check-rust-tls.py` (build and `just sync`) fail on code that does; an account's server address goes through `accounts/accountPrivacy.js`, mail through `accounts/MailConnection.js`.
*   **A yes is said, never assumed:** Code that acts on an answer about permission (a person's, a policy's, a reviewer's) compares it with the answers that allow, never with the ones that refuse: an answer can also be "not asked", and new ones are added. The same deny-list check fails on `answer !== "deny"` and its other forms.
*   **Formatting:** All markdown files in `project/docs/` MUST contain valid YAML frontmatter (`title`, `description`, `guide`, `version`, `last_updated`).

### Documentation source

General OS/architecture documentation lives in `project/docs/` (`user/`,
`developer/`, `architecture/`, `ai-agent/`, `assets/`). Under the app contract,
canonical app guides live in the owning app's `docs/` and must be ingested by
the publication pipeline, not maintained as duplicate handwritten copies in
`project/docs/`. That ingestion is part of the migration; do not claim it
already works or delete source guides before it is implemented. The public
website is built from these files by the maintainers; a contribution only edits
the Markdown.

*   **Preview locally** (Silverbullet read-only viewer): `just docs` (opens http://localhost:3000).
*   **Screenshots**: to regenerate user-guide screenshots from a running dev VM, run
    `QGA_SOCKET_PATH=/tmp/qemu-ga-<instance>.sock python3 scripts/capture-dynamic-region-screenshots.py`.
    If the socket is stale, check `ls -lt /tmp/qemu-ga*.sock` and pass the working path explicitly.

## 5. Build Automation & Scripting (`Just`)
*   **The Orchestrator:** We use `just` as our command runner. Do not manually string together complex bash commands (like `mkosi` or Docker builds) during task execution.
*   **First setup:** on a fresh clone run `./scripts/bootstrap.sh` once (container runtime, `just`, QEMU/OVMF, `.runtime`, the pinned builder image), then `just build-os dev`.
*   **Agent Workflow:** Always type `just` to see available commands. If a task requires a new repetitive workflow, do not just run it in the shell—create a new recipe in the `Justfile` and write supporting scripts in the `scripts/` folder.
*   **Idempotency:** Any script you write (e.g., `bootstrap.sh`) must be idempotent so it can be run multiple times safely.
*   **Git-declared image inputs:** Development and release builds consume only paths declared in the Git index. Modified tracked files are included from the working tree, but a brand-new file is excluded until `git add <path>` declares it. Ignored files never enter an image. `just build-os` fails if any non-ignored untracked file exists, so add legitimate source or ignore genuine local state. Release builds additionally require every declared change to be committed and the worktree/index to be clean. Staging is not permission to commit; never commit without explicit approval.

*   **Root installs only what is signed:** anything root downloads and then installs, merges, mounts or boots passes through `appmage_dbus_server/signed_artifacts.py` ([release-engineering.md](project/docs/architecture/specs/release-engineering.md) §7.4.1). `scripts/check-root-downloads.py` (build, `just sync`, `scripts/test-all.sh`) enforces it. A new `mkosi.version` needs a new number in `mkosi.release-sequence`.

## 6. Coding & Development Rules
*   **No Reverting:** Do not revert changes unless explicitly asked or if a change causes a critical failure.
*   **Empirical Validation:** Do not assume a script or config works. Use the `scripts/check-os.sh` or the Dev VM to validate changes.
*   **Git Hygiene:** Propose draft commit messages. Use conventional commits (e.g., `feat:`, `fix:`, `docs:`). Do not commit without explicit permission.
*   **Visual Aesthetics & Responsiveness:** All custom UI surfaces (login shell, desktop dock, launcher, panels) must be fully responsive, scaling dynamically to arbitrary resolutions. Interactive elements must feature distinct hover highlights, active presses, and fluid micro-animations.

## 7. Dev Instance Workflow (VMs and real hardware)

**This section is the summary. The full model, every command, and the rule for extending this tooling live in one place: [`project/docs/architecture/specs/dev-instance-tooling.md`](project/docs/architecture/specs/dev-instance-tooling.md) — read that before improvising anything VM/hardware-related.**

*   **`just` is the only path.** Never hand-roll a `qemu-system-x86_64` invocation, a one-off SSH/QGA script, or a throwaway screenshot tool. If a capability is missing, add it to this surface (`scripts/just/`, `scripts/lib/`) in the same change, wired into `just` — never left as a bare script.
*   **Do not rebuild the OS during interactive debugging.** `just build-os` is slow. Test directly in a running instance first, then surface the fix back to the host configs. Never rebuild unless explicitly requested.
*   **A dev/test machine is an "instance," `type: vm` (local QEMU) or `type: hardware` (a real machine over SSH — e.g. a laptop on the bench).** Every command takes an explicit `--instance <name>` — there is no implicit default instance to accidentally hit the wrong machine.
    - `just instance create --name <n> --type vm [--image-kind dev] [--installer] [--headless]`
    - `just instance create --name <n> --type hardware --host <ip> [--user root] [--port 22]`
    - `just instance start --name <n>` / `just instance stop --name <n>` / `just instance delete --name <n> [--force]` / `just instance list`
    - `--headless` (type=vm only): real GPU acceleration via a host DRM render node (`egl-headless`), no SPICE/VNC viewer needed — use this for scripted/automated work. Omit it for an interactive session a human will actually watch (gives `spice-app`, GL-accelerated).
*   **Resolve the session UID on each machine.** Never hardcode it: a live VM user and an installed system's first user have different UIDs. Use `loginctl list-sessions` / `id -u <user>` through `just run`.
*   **Run commands, copy files, and fetch logs — one path for both VMs and hardware:**
    - `just run --instance <n> -- <command...>` — picks QGA (type=vm) or persistent auto-reconnecting SSH (type=hardware) automatically. Plain shell exec, deliberately **not** routed through this OS's own RPC surfaces (`os-cfg rpc call ...`) — use those directly only when the RPC surface itself is what's under test.
    - `just write --instance <n> <guest_path> <host_path>` — copies a local file into the guest instance via QGA (type=vm) or persistent SSH (type=hardware).
    - `just pull --instance <n> <guest_path> <host_dir>` — the reverse: copies a guest file or whole folder onto the host (rsync over the persistent SSH connection, so a re-run copies only changes; QGA fallback is single-file only). Use it to back up instance state (e.g. Studio projects) before a VM is wiped.
    - `just logs --instance <n> [unit] [--follow]` — don't hand-type `journalctl` through `just run` from scratch each time.
    - **Never use direct SSH or scp commands.** Always use `just run`, `just write` and `just pull`.
*   **Logging in after a reboot or logout — do it yourself, don't wait for a human:** `just instance login --instance <n> [--user <u>] [--switch]` drives the real login screen (native greeter bridge, real PAM) with a password the user stored once on this host via `just instance set-login-secret --instance <n> --user <u>` (kept in git-ignored `.runtime/dev-login/<instance>/<user>`, mode 0600; streamed over stdin, never in argv/logs/output). It is idempotent (succeeds immediately when that user is already logged in) and returns only once the desktop surface is ready. It refuses when another user is logged in; `--switch` logs them out first through the OS's own logout (their unsaved work is lost — only use it when the switch is the task). Never open, print, copy or move the secret file; if `login` reports no stored secret, ask the user to run `set-login-secret` themselves. Run it after every reboot, `dev-reset-to-live`, compositor restart or plugin swap that drops the session.
*   **Live UI surface inspection & automation**: Use `os-cfg ui eval <script.js> --surface <surface> [--uid <uid>]` or `os-cfg ui surfaces` through `just run --instance <n> -- os-cfg ui ...` to inspect the live DOM, components, and state without guessing.
*   **Live sync changes from host to VM**: `just sync --instance <name>` (full) / `just sync --app-only`/`-a` (fast, app-code-only, no compositor restart). Prefer this over manually copying files and restarting services by hand — it's the only path that reliably updates the writable dev root and `/etc` factory materialization, handles active subsystem sysexts, transpiles RPC `.mjs` files, and restarts guest services in the required order.
*   **Pull configurations from VM back to host**: `just pull-config` — pulls only the reviewable Wayfire source config. Runtime settings, hardware snapshots, credentials, caches, and generated wallpapers are deliberately never imported; port an intentional default change directly to `system-ui-server/src/server/defaults`.
*   **Screenshots**: `just screenshot <name>` (Wayland capture via `grim` inside the guest, works regardless of interactive/headless). **Known gap**: not yet `--instance`-aware — with more than one instance running, pass `QGA_SOCKET_PATH=/tmp/qemu-ga-<instance-name>.sock` explicitly rather than trusting auto-detection. `just capture-screenshots` (`scripts/automate-app-screenshots.py`) drives full RPC app-launch/navigate/screenshot sequences into `project/docs/assets/user-guide/` — same known gap.
*   **Guest file inspection**: `just run --instance <name> -- cat <path>` (read), `ls -lh <path>`, `rm -rf <path>`, `mv <src> <dest>`. Use `just write --instance <name> <guest_path> <host_path>` for copying files into instances.
*   **`just sync` does not cover every `mkosi.extra` file** — it pushes an explicit allowlist (`scripts/sync-all.sh`). Extend that allowlist when a system file needs live sync; don't work around it by hand.
*   **Development filesystem model:** `/etc` is an ordinary writable directory backed by `/var/lib/appmage/etc`. AppMage-owned configuration is staged in `/usr/share/factory/etc` and applied by `appmage-etc-sync`; machine-owned configuration is preserved. `/usr` is directly writable in the dev image. If a host sysext is active, `just sync` automatically unmerges it for the update and restores it before restarting services.
*   **Resetting the installer test cycle**: `just dev-reset-to-live` (guest tool: `appmage-dev-reset-to-live`, dev profile only) returns the VM to a pristine live/installer baseline.
*   **Growing a persistent instance's disk/`/var` on demand**: `just grow-vm-disk <size> [--instance <name>]`. Every fresh instance overlay already gets `+20G` of headroom by default (`APPMAGE_VM_DISK_HEADROOM` to override); use this to grow further for heavier testing. No-op for `--ephemeral` boots.
*   **Session server performance & service profiling**: `just profile-session-services measure` (measures live CPU, memory, thread counts, I/O rates) / `just profile-session-services bisect` (automated bisection across all 40+ services against core baseline) / `just profile-session-services isolate <Service...>` / `just profile-session-services reset`. See [`project/docs/architecture/specs/session-service-performance-profiling-and-bisection.md`](project/docs/architecture/specs/session-service-performance-profiling-and-bisection.md).
*   **Debugging a silent boot failure** (emergency mode / hang with no visible cause): `just vm-debug-boot --instance <name> [--break <systemd-target>]`, then `nc -U /tmp/vm-debug-serial.sock`. Reach for this when a normal instance shows nothing useful on its log — the shipped kernel cmdline is deliberately silent, the initrd emergency shell has no root password, and the default serial backend is write-only, so there's normally no way to see *or* interact with an early-boot failure at all. `vm-debug-boot` boots the same disk headless with a real bidirectional serial backend and a verbose cmdline; `--break <target>` additionally drops into a passwordless root shell right before that target would be reached.

## 8. Containerized Building & Testing (Docker)
Because the host OS (e.g., Ubuntu) may lack specific development library versions (like `gtk4-layer-shell` or `webkitgtk-6.0`) or pkg-config setup required by the target OS, always use the cached local Docker builder image `appmage-shell-builder` for compiling and running test suites:
*   **On AppMageOS or any computer with only Podman**, work in the development container: `just dev-container` (guide: [Develop on AppMageOS](project/docs/developer/building/develop-on-appmageos.md)).
*   **Container images are named with their registry** (`docker.io/library/…`), because Podman has no default one; `node scripts/check-container-images.mjs` checks it.
*   **Builder provenance:** Run `scripts/ensure-shell-builder.sh` before direct Docker invocations. It validates the Dockerfile-derived label and rebuilds from the digest-pinned Arch base and dated Arch Linux Archive snapshot when necessary. `just sync` and `scripts/build-os.sh` do this automatically.
*   **All build output goes into `.runtime`.** `.runtime` is a plain folder created by `./scripts/bootstrap.sh`, or a link to `APPMAGE_RUNTIME_DIR` when that is set (e.g. a fast external disk). Every crate's `target` is an absolute symlink to `.runtime/cargo-target/<checkout>/<crate-path-slug>` (`scripts/lib/cargo-target.sh`), never a directory inside the source tree. A git worktree without `.runtime` gets one pointing at the main checkout's runtime. Builds refuse to start with less than 8 GB free in `.runtime`. `just cargo-targets [--check]` links every crate and reports sizes; `just sync`, `scripts/build-os.sh`, `just pty-helper` and `just test-streaming` link and guard automatically.
*   **Compile the Shell Binary** (ad hoc): link first, and mount the runtime path at its own absolute path, or the `target` symlink dangles inside the container:
    ```bash
    just cargo-targets
    RT="$(readlink -f .runtime)"
    docker run --rm --user "$(id -u):$(id -g)" -e CARGO_HOME=/workspace/.runtime/cargo-container-home \
      -v "$(pwd)":/workspace -v "$RT:$RT" -w /workspace/subsystems/web-runtime/shell appmage-shell-builder cargo build --release
    ```
    Use the same `--user` and `CARGO_HOME` as `just sync`/`build-os.sh` so the incremental cache is shared instead of rebuilt.
*   **Run Shell Tests inside Docker**: the same command with `cargo test` in place of `cargo build --release`.
*   **Preserve Target Directory**: Do not clean or wipe `target/` folders between builds unless debugging compiler artifacts, to ensure cargo compiles remain instantaneous. To reclaim space, delete a whole unused checkout under `.runtime/cargo-target/`.
*   **Dynamic OS Build Integration (No Stale Prebuilts)**:
    To ensure the generated OS image always runs the latest compiled versions of our custom native tools, do NOT copy compiled binaries (like `shell` or `appmage-pty-helper`) or dynamically changing systemd files directly into `mkosi.extra/`. Instead, `scripts/build-os.sh` compiles these binaries inside the Docker container and places them into the temporary `$BUILD_TREE` during image construction. If you add new native binaries, systemd unit templates, or configuration files, you MUST update `scripts/build-os.sh` and `scripts/install-user-session-server.sh` to ensure they are compiled and installed dynamically during the build.

## 9. System & Backend Architecture
The AppMageOS login, lock, desktop, and built-in apps are built on top of a hybrid native-web architecture combining a lightweight native compositor shell and the OS runtime kit (`runtime-kit`, in `user-session-server`).

For detailed design specifications of the coordinate translation, LocalStorage event bus, WebKitGTK caching behaviors, unified origin mandate, and event sequencing protocol, see the [Desktop Shell Integration Architecture](project/docs/architecture/design/ui/desktop-shell-integration-architecture.md) document. For persistence of user home profiles and runtime configuration overlay storage, see the [User Home and Storage Persistence Architecture](project/docs/architecture/design/subsystems/storage/user-home-persistence.md) document. For routing double-gate permission rules, custom application window sizing, and integration details of the default application chooser, see the [Open With Routing and Integration](project/docs/architecture/subsystems/web-runtime/apps/open-with-routing-and-integration.md) document. For standard client layout naming conventions (kebab-case `*-layout.js` files mapped directly to route pathname segments) and built-in application design guidelines, see the [Built-In App Development Guidelines](project/docs/architecture/design/subsystems/web-runtime/built-in-app-development-guidelines.md).

For controller registration, UI readiness, selector actions, replayable batches, greeter/desktop UID selection, and future local-agent automation, see the [OS UI Controller](project/docs/architecture/design/subsystems/web-runtime/os-ui-controller.md). For the hardware-capable development image, USB passthrough, device registry, persistent SSH, and peripheral stack, see [Hardware Enablement and Device Management](project/docs/architecture/design/subsystems/hardware/hardware-enablement-and-device-management.md).

### A. Component Architecture & Flow
1. **Native Compositor Shell (Rust / `subsystems/web-runtime/shell/`)**:
   - Built with Gtk4 + WebKitGTK + `gtk4-layer-shell`.
   - Manages OS-level surfaces (desktop background, panel, launcher, quicksettings, calendar, and context menu overlays) as independent LayerShell WebViews.
   - Monitors window focus and state notifications. Dynamically sets window parameters (layers, anchors, margins) and grabs/releases keyboard focus via `gtk4_layer_shell::KeyboardMode` (e.g. switching to `Exclusive` to intercept key events for launcher/overlays, and returning to `None`/`OnDemand` when hidden).
   - Gives the page's top document channels into the shell (`desktop`, `overlay`, ...), so native actions and the JS runtime reach each other.
   - A web view is created with a named view profile (`view_profile.rs`); WebKit settings are set only there. `check-shell-bridge.mjs` enforces it.
2. **Framework-Backed Backend Service (runtime kit / `subsystems/web-runtime/apps/system-ui-server`)**:
   - Runs as a headless central coordinator under the systemd user session (`user-session-server@<uid>.service`).
   - Serves UI assets, configurations, system metrics, and handles database operations without MongoDB, Redis, or Qdrant inside the guest VM (using the lightweight `os` configuration profile).
3. **Desktop Plugin (`@appmage/os-desktop-plugin` / `subsystems/web-runtime/apps/os-desktop-plugin`)**:
   - Contains modular client-side UI components (`OsDesktopRoot`, `OsSettingsShell`, `OsContextMenu`, `OsAppLauncher`, `OsQuickSettings`) loaded dynamically by the framework core.

**A test never switches behaviour on by a value in a request.** Test doubles are injected by the test
(a `fetch`, a folder, an option of the constructor); no code or name in a request stands in for them.

**A started program never gets the server's environment.** Build it with `childEnvironment(extra)`, read a
secret with `serverSecret(name)`, and put no value of the environment into a command, log, unit or file
(`scripts/check-child-environment.mjs`; "What a started program gets" in the privilege-elevation spec).
Write to its input only through `childInput(child)`: when a program ended early, its caller must hear of it, not only the log
(`scripts/check-child-input.mjs`).

**Tabs and web apps never show the system origin.** The session token is given only to views that
can load nothing else. What a Browser tab may load is decided in one place, `shell/src/tab_policy.rs`;
a new WebView is listed in `scripts/check-shell-bridge.mjs`.

**Native handlers are for our top-level document only.** Add a channel with `native_bridge::register`
(`shell/src/native_bridge.rs`): its handler lives in the shell's private script world, and only the
top document of the origins you name reaches it, never a frame inside it. An action of the `desktop`
channel gets a line in `ACTIONS` (`shell/src/bridge_policy.rs`): who may send it, and whether it names
a window. A view with a channel calls `bridge_policy::lock_to_first_party`; another site opens in the
Browser. Untrusted content goes in a sandboxed frame without `allow-same-origin`.
`scripts/check-shell-bridge.mjs` enforces it.

**A guest of this computer reaches only what it needs on it.** Boxes, Android and virtual machines get names,
addresses and the internet; anything else on the computer needs a person's rule in Settings, Firewall. Never open a
port for one guest or start a Box's container yourself: `render_guests` (`firewall.py`) and `startGuarded()`
(`BoxNetwork.js`) are the only places. `scripts/check-box-network.py` (build and `just sync`) enforces it; see "Guests
of this computer" in [the firewall policy](project/docs/architecture/specs/firewall-and-supernet-routing-policy.md).

**A service that answers every local program has no rights of its own.** The gateway runs as
`user-session-gateway` with no capability and no home folder in sight. What it needs from root arrives as a
systemd credential; an account's files come from that account's session server (`gateway/AccountFiles.js`,
`session/OwnFiles.js`).

**Every listener knows who it answers.** A local service listens on a unix socket in a folder only
its account can open. A network port is the exception: `scripts/check-shell-bridge.mjs` lists each
one, in any language, with how it decides (`NETWORK_LISTENERS`). Every HTTP listener, old or new,
checks the Host header against its own names and port. A `node:http` server starts its handler with `refuseOtherHosts()` (`user-session-server/src/shared/own-host.js`); the gateway
answers only for the system host, an app's host and the Experience host (`AppOrigins.js`,
`classifyHost`).

### B. Context Menu & Overlay Coordinate System
Because Wayland LayerShell windows cannot be positioned at arbitrary `(x, y)` pixels on screen and instead depend strictly on edges (anchors) and margins:
1. **Overlay Geometry Gating (`OsDesktopRoot.js` & Rust Shell)**:
   - For overlays like the launcher, quick settings, calendar, and context menu, the windows are configured as fullscreen layer shell surfaces:
     ```javascript
     OsWindowManager.configureWindow("context_menu", {
       visible: true,
       anchors: "top,bottom,left,right",
       margins: { top: 0, bottom: 0, left: 0, right: 0 }
     });
     ```
   - This expands the Gtk/WebKitGTK sub-surface to cover the entire logical output.
2. **Inner Coordinate Translation**:
   - Inside the fullscreen transparent webview, the context menu (`OsContextMenu.js`) renders a small absolute glass panel (`.os-context-menu`).
   - Coordinates (`x`, `y`) generated via click events (translated relative to screen edges for panels, docks, and switchers) are passed in the typed `DesktopWindowRpc.openTransientSurface` anchor with `component: "context_menu"`; the server targets the one registered transient host.
   - The webview uses inline CSS `insetInlineStart` / `insetBlockStart` styles within a `requestAnimationFrame` loop to absolutely position the menu on screen:
     ```javascript
     const x = Math.max(8, Math.min(Number(config.x) || 0, window.innerWidth - rect.width - 8));
     const y = Math.max(8, Math.min(Number(config.y) || 0, window.innerHeight - rect.height - 8));
     menu.style.insetInlineStart = `${x}px`;
     menu.style.insetBlockStart = `${y}px`;
     ```
3. **Outside Dismissal Flow**:
   - Because the overlay covers the full viewport, outside clicks or pressing Escape dispatches a close command to the shell over the `overlay` channel (`window.webkit.messageHandlers.overlay.postMessage(...)`).
   - The native Rust shell handles the close action, sets the Gtk layer shell keyboard mode back to `KeyboardMode::None`, and hides the surface window.

### C. Keyboard Focus Grab Contracts
- To prevent focus starvation across OS components (e.g. key presses being blocked inside the terminal), overlays requiring keyboard grab (like `launcher` and `context_menu`) are configured to use `KeyboardMode::Exclusive` ONLY when they are visible.
- The Rust shell binds to `connect_is_active_notify` on these windows. If the user clicks away or switches active windows, the Rust shell immediately downgrades the keyboard mode to `KeyboardMode::None` and hides the window automatically.

### D. Core Communication Flow Diagram
```
┌────────────────────────────────────────────────────────┐
│                   WAYFIRE COMPOSITOR                   │
└───────────┬────────────────────────────────┬───────────┘
            │ (Wayland Focus & Input events) │
            ▼                                ▼
┌──────────────────────┐          ┌──────────────────────┐
│  NATIVE RUST SHELL   │          │  FRONTEND WEB UI     │
│  • WebKitGTK Canvas  │◄────────►│  • Desktop / Panel   │
│  • Window Supervisor │ (Bridge) │  • Client Components │
└───────────┬──────────┘          └──────────┬───────────┘
            │                                │
            │ (Local Unix Socket / WS RPC)   │
            ▼                                ▼
┌────────────────────────────────────────────────────────┐
│                   SYSTEM-UI-SERVER                     │
│  • Runtime-kit Services (DesktopWindowService, etc.)   │
│  • RPC System (DesktopWindowRpc, SystemRpc, etc.)      │
└────────────────────────────────────────────────────────┘
```

## 10. RPC, PubSub, and Services System

### A. Server-side Services
- Implemented as runtime-kit services managed by `ServiceManager` (e.g., `DesktopWindowService`, `OSConfigurationService`).
- They communicate with system components (e.g. systemd via D-Bus, `/usr/share/zoneinfo` for timezone listings, local system metrics).

### B. RPC System (Client-to-Server)
- Client components invoke RPCs directly using `this.rpc("DesktopWindowRpc.someMethod", payload)`.
- Communication utilizes the local WebSocket gateway or a direct Unix Domain Socket (`/run/appmage/sessions/<uid>/transport.sock`) via a length-prefixed frame protocol.
- **Transpilation Contract:** The backend in production (`NODE_ENV=production`) resolves Babel-transpiled `.transpiled.mjs` files containing decorators. After modifying any server-side RPC source file, you MUST transpile it:
  ```bash
  os-cfg rpc transpile --all --reload
  ```

### C. PubSub System (Server-to-Client)
- The backend emits real-time updates using Socket.io (e.g., `this.appServer.io.emit("desktop-window-state-changed", data)`).
- Client components subscribe to these events (`socket.on(...)` or custom window events) to dynamically sync state changes (e.g., updating dock indicators, workspace changes, or system configuration).
- **Event Transport & Sequencing Contract:** For event streams sent via the local socket transport (e.g., xterm terminal output, configuration updates), messages must be sequenced to prevent duplicate or out-of-order execution client-side. The client `NativeTransport` will drop any incoming packet whose `sequence <= last_processed_sequence` to deduplicate frames. Therefore, the server (`EventTransport.js`) must guarantee strictly increasing sequence numbers, incrementing and persisting sequences for every emitted event (whether in a global broadcast or via a socket-specific facade emit). Failure to update and persist the sequence number on the server will cause client-side starvation, dropping all client inputs after the first character.

## 11. Logging Policy
To debug boot transitions, login flows, and session crashes effectively, maintain these logging conventions. **Log destination is per-mode, not uniform** -- confirmed live 2026-09-02 that guessing wrong here (e.g. `journalctl`-searching for login-shell `println!` output) wastes real time. Check the right file first. The session logs (login shell, desktop shell, Browser, Wayfire, `uwsm`) are written to memory, `$XDG_RUNTIME_DIR/appmage-log/<name>.log`, and `appmage-log-keeper` copies them to the files below about once a second (later only while the disk is busy). Read the copy: lines already copied are released from the live file and read as zeros there.

| What you're debugging | Where to look | Notes |
| --- | --- | --- |
| Greeter/login shell (`/usr/bin/shell --login-mode`) | `/var/log/appmage/login-shell.log` | Set by the `exec >>` at the top of `mkosi.extra/usr/lib/appmage/start-login-shell` (live: `/run/user/<greeter uid>/appmage-log/login-shell.log`) -- **never reaches journald**, no matter how the process logs. |
| Desktop shell (`/usr/bin/shell`, no flag) | `$HOME/shell-desktop.log` | Set via `StandardOutput=`/`StandardError=append:...` on `appmage-desktop-shell.service` -- also never reaches journald. A new file starts at every login (`appmage-start-session`), not at a restart; the login before it is kept as `shell-desktop.log.1`. Its WebKit page processes write to the same file. |
| Browser in its own process (`shell --browser-mode`, `appmage-browser.service`, desktop-behavior `browserProcess: "own"`) | `$HOME/shell-browser.log` | Appended (`StandardOutput=append:`), never journald. |
| Wayfire (desktop session) plugin/compositor errors | `$HOME/shell-desktop.log` | Same file as the desktop shell, by `wayland-wm@.service.d/log-redirect.conf`; `appmage-start-session` adds systemd's own messages about the unit with `journalctl --user --follow`. |
| `uwsm` startup (desktop session) | `$HOME/uwsm-start.log` | |
| Lock shell (`os-shell-lock.service`) | `journalctl` | The **only** shell mode with no `StandardOutput=` override -- systemd's default (`journal`) applies, so this one *does* show up in `journalctl`, unlike login/desktop. |
| Boot-timing markers (any mode) | `journalctl -t appmage-boot-timing` | Written via `/usr/lib/appmage/appmage-boot-mark <name>`, journald-backed regardless of which mode calls it -- this is the one thing that's always in `journalctl` no matter the shell mode. |
| Native process crashes (WebKitWebProcess, `/usr/bin/shell`, any binary) | `coredumpctl list` / `coredumpctl info <pid>` | `journalctl` alone often just shows a one-line "terminated abnormally" notice with no backtrace -- check `coredumpctl` for whether a real coredump was captured before assuming a panic message exists anywhere. |
| Gateway / user-session-server (JS backend) | `journalctl _UID=<uid>` (0/953/1000 depending on account) or `journalctl -u user-session-gateway` | Normal structured JSON logging, reaches journald as expected. |
| PAM stack for greetd (session-open/close, `pam_systemd_home`, etc.) | `journalctl` (tagged `greetd[pid]`) | Config itself lives at `/etc/pam.d/greetd` (`mkosi.extra/etc/pam.d/greetd` in-repo) -- an override of the distro-stock `system-login` stack, deliberately dropping `pam_motd`/`pam_mail`/`pam_lastlog2` (none have a legitimate use on a graphical login and `pam_motd` has no silencing option -- it was printing straight to the greeter's own VT on every login before this override existed). |

*   **Release images store only notice and above in the journal** (`MaxLevelStore=notice`, `Audit=no`); dev images keep info. On a release machine, info-level session-server lines are not on disk unless you add `/etc/systemd/journald.conf.d/90-appmage-verbose.conf` (`MaxLevelStore=debug`) and restart systemd-journald. Budget and rules: [Structured Logging Standard](project/docs/architecture/specs/structured-logging-standard.md), "Log and write budget"; measure with `just write-budget --instance <n>`.
*   **No program of the session may write its log to the disk itself.** A write to a file on a slow USB stick waits while that page is being written out, and then the main thread of the shell, a page or the compositor stands still (measured 2026-12-17: 4.5 s for a key press while another app was saving). Send output to `%t/appmage-log/<name>.log` with `Wants=`/`After=appmage-log-keeper.service`. Not a pipe: a full one blocks, and Rust's `println!` ends the program when its reader is gone.
*   **Log Preservation is append-by-default, with one confirmed exception.** Use append redirection (`>>`) for launcher/startup services so diagnostic trails survive service restarts and login retries -- *except* a log that a **fresh session-start script re-attaches to every login** (not just every service restart): `shell-desktop.log` was found growing unboundedly (63MB from repeated logins, never rotated) and contributing real journald/disk-I/O backpressure that measurably slowed subsequent logins. `appmage-start-session` now starts a new copy (keeping one, `.1`) once per session start, not per individual service restart within that session -- the distinction that matters is "does a human intentionally start a new login" vs "did one service crash and restart under the same session," and only the latter should keep appending.
*   **`/etc`-path config changes don't survive a reboot the way you'd expect on this OS.** `/etc` is bind-mounted from `/var/lib/appmage/etc` and reconciled from `/usr/share/factory/etc/...` (checked against a SHA256 manifest at `/usr/lib/appmage/etc-vendor-manifest.json`) by `appmage-etc-sync` on every boot -- a `guest-write`/live edit to a live `/etc` file silently reverts on the next reboot unless the factory copy *and* manifest are also updated (`appmage-etc-sync --generate-manifest`, dev-image-only) or a full `just build-os dev` is done. Confirmed live: this bit a wayfire-login.ini fix that appeared to work, then reverted after a routine reboot.

## 12. Runtime RPC & Event Debugging (`os-cfg rpc`)

The `os-cfg` CLI (installed at `/usr/bin/os-cfg`, source at `subsystems/web-runtime/os-core/apps/core/src/bin/os-cfg.js`) has a built-in RPC debugger that connects **directly to the session transport socket** (`/run/appmage/sessions/<uid>/transport.sock`) using the raw 4-byte-length-prefixed frame protocol. This bypasses the WebSocket gateway and browser entirely — run it as root inside the guest.

### Interactive REPL shell (primary debugging tool)
```bash
# Inside VM (as root)
os-cfg rpc shell --uid 1000
```
Inside the shell:
```
rpc[1000]> WallpaperRpc.getWallpapers              # call with no params
rpc[1000]> OSConfigurationRpc.getSettings {"name":"keyboard"}   # call with JSON params
rpc[1000]> sub desktop.config                      # subscribe to an event topic
rpc[1000]> unsub desktop.config                    # unsubscribe
rpc[1000]> help / exit
```
Events emitted by the session runtime appear inline as they arrive, then the prompt is restored.

### One-shot RPC call (scriptable)
```bash
os-cfg rpc call WallpaperRpc.getWallpapers --uid 1000
os-cfg rpc call OSConfigurationRpc.getSettings '{"name":"dock"}' --uid 1000
os-cfg rpc call DesktopAppRegistryRpc.getRegisteredApps --uid 1000 --timeout 5000
```

### Live event stream (passive listener)
```bash
os-cfg rpc events --uid 1000                            # all events
os-cfg rpc events --uid 1000 --filter "desktop."        # filter by topic prefix
os-cfg rpc events --uid 1000 --subscribe "desktop.config"  # subscribe
```

### When to use `os-cfg rpc` vs other tools
| Scenario | Tool |
|---|---|
| Confirm an RPC method works at all | `os-cfg rpc call` |
| Debug event pub/sub flow | `os-cfg rpc events --subscribe <topic>` |
| Interactive iterative debugging | `os-cfg rpc shell` |
| Re-enable RPC changes in production | `os-cfg rpc transpile --all --reload` |
| Gateway-level WebSocket issue | Check gateway logs: `journalctl -u user-session-gateway -f` |
| Session runtime crash or idle exit | `journalctl -u user-session-server@1000 -f` |
| Transport socket missing | `ls -la /run/appmage/sessions/1000/` |

### Known Runtime Constraints & Gotchas
*   **Autologin is incompatible with systemd-homed**: Because `systemd-homed` encrypts the user's home directory with their password, autologin (e.g., greetd `initial_session`) cannot automatically decrypt/mount the home folder. Autologin must be disabled in settings and greetd configs to prevent users from getting locked out of their homes on boot.
*   **`runuser` is invalid inside an unprivileged session**: `Display.js` and `Audio.js` call `runuser -u <username>` inside `user-session-server@1000.service` which already runs as UID 1000. `runuser` requires root and will always fail. Shell commands in these helpers must be executed directly (no `runuser` wrapper) when `process.getuid() !== 0`.
*   **WallpaperService write permissions**: `/var/lib/appmage/wallpaper/` and `greeter.json` belong to the login screen's account (`greeter`). A person's session never writes them; it asks Root1 (`LoginScreenSet`, `LoginScreenPictureSet`) through `helpers/login-screen.js`. See [The login screen](project/docs/architecture/specs/privilege-elevation-and-root-execution.md).
*   **Frame codec**: The transport socket uses a 4-byte big-endian length prefix followed by a UTF-8 JSON payload. The `RawTransportServer` requires a `gateway:open` preface frame **first** on every new connection; it does **not** send an acknowledgement frame back. Always send the preface immediately on `socket.open` and do not wait for a response before sending RPCs.
*   **UID must match**: `authenticateGatewayIdentity` in `RawTransportServer` verifies `Number(identity.uid) === process.getuid()`. When connecting to `/run/appmage/sessions/1000/transport.sock`, the `identity.uid` in the preface must be `"1000"`.

By following these instructions, you ensure the AppMageOS project remains clean, well-documented, and aligned with its ambitious vision.

## 13. OS UI Controller (`os-cfg ui`) — MANDATORY for troubleshooting our own apps

**This is the default tool, not a fallback.** For any of our own web-native
surfaces (installer, desktop shell, panels/overlays, Settings, any first-party
app), when you need to know what the UI is actually showing or doing, use
`os-cfg ui` to look/act directly — do not infer state from journalctl logs,
ask the user for a screenshot, or guess from source code alone when the
surface is live and reachable. Screenshots and logs are what you fall back to
only when a surface genuinely isn't registered (e.g. before first paint, or a
non-web native process). This was learned the hard way: an entire session's
worth of debugging (2026-08-24) diagnosed a client-side progress-display bug
by reading server logs and asking for a screenshot, while `os-cfg ui eval`
against the live `install` surface would have shown the actual in-memory
state (`this.installProgress`, `this.installComplete`, etc.) directly, in one
call, with certainty instead of inference.

```bash
os-cfg ui surfaces --uid 1000
os-cfg ui wait-ready desktop --uid 1000
os-cfg ui batch desktop-ready --surface desktop --uid 1000
os-cfg ui eval /tmp/inspect.js --surface install --uid 1000
```

**Surfaces are enumerated across process boundaries, not just within one
window's process.** The installer runs in its own separate, elevated, native
WebKitGTK process (`forceNative` launch path — its window chrome is a real
GTK titlebar, unlike the shared in-shell "component" window every other app
uses) precisely because a real disk install needs to survive independently of
the desktop shell's own process. It still registers as `install` in
`os-cfg ui surfaces` like any other surface — confirmed live 2026-08-24 —
because the UI Controller connects over the same session transport socket
regardless of which native process is hosting the WebView, not over anything
process-local. Don't assume a separate-process surface is unreachable; check
`os-cfg ui surfaces` first.

Never hardcode a greeter or session UID. Through `just run --instance <name>`,
inspect `loginctl list-sessions` and resolve `id -u greeter` when logged out.
Query `os-cfg ui surfaces --uid <resolved-uid>` and use the reported `login`
surface for authentication. Verify the real native greeter bridge is present
before submitting: a browser-only mock transition is not authentication.
Credentials must not enter source, handoffs, logs or command arguments. After
login, resolve the active user's UID again and re-query surfaces/readiness.
An empty greeter surface list is an unavailable control path, not permission
to bypass authentication or enable autologin. For an ordinary dev-loop login
use `just instance login --instance <name>` (§7), which does all of the above
with a user-stored secret; never type a password into a batch yourself. Installer UIDs also vary by image.
Reusable batches are stored in `tests/ui/batches/`; keep selectors semantic and
always include a readiness wait before mutation. Use a reported instance ID
when several windows share one logical surface.

### `eval` — arbitrary JS for state inspection and driving the UI

```bash
# Write the code to a file first -- an inline string has to survive this
# shell, the `just`/os-cfg CLI's own quoting, and (when going through
# `just run --instance <name> --`) qga-client.py's command wrapping intact all at once.
# Confirmed repeatedly unreliable for anything beyond a trivial one-liner;
# a file sidesteps all of it.
cat > /tmp/inspect.js <<'EOF'
return { progress: app.rootComponent?.installProgress, complete: app.rootComponent?.installComplete };
EOF
os-cfg ui eval /tmp/inspect.js --surface install --uid 1000
```
The code runs as the body of an async function with `document`, `window`,
and `app` (this surface's own `ApplicationClient` instance) as locals, and
its return value is printed — it must be JSON-serializable (reduce DOM nodes
and functions to plain data yourself; returning an element directly prints
as `{}`). Use this to read live component state, force a re-render, or click
through a flow precisely — it is strictly more capable than the individual
`click`/`type`/`inspect` actions `batch` already exposes, since it can reach
anything reachable from `window`, not just what a CSS selector can target.

### Batch error handling — every step's outcome is always recorded

`os-cfg ui batch`/`eval` never abort silently and never throw away results.
Every step gets `{ok: true, value, durationMs}` or `{ok: false, error,
durationMs}` in the response's `results` array, in order — a failing step
doesn't erase what succeeded before it, and you can always see exactly which
step broke and why without re-running with fewer steps to bisect by hand
(the original behavior, before 2026-08-24). By default a failing step still
stops the remaining ones (`ok` at the top level is `false`); mark a step
`"optional": true` to continue past its own failure, and give it
`"retries": N` (+ optional `"retryDelayMs"`, default 250) to retry a step
racing a still-in-flight render/response before treating it as failed,
instead of needing a separate `wait` step before every such action. The CLI
sets a nonzero exit code whenever `ok` is `false`, so batches are safe to use
in scripts/CI without separately parsing the JSON to check success.

```json
[
  { "action": "wait", "selector": "#installer-execute-coexist", "state": "enabled" },
  { "action": "click", "selector": "#coexist-ack" },
  { "action": "click", "selector": "#installer-execute-coexist" },
  { "action": "eval", "code": "return document.title;", "optional": true },
  { "action": "wait", "selector": ".installer-overlay", "retries": 3, "retryDelayMs": 500 }
]
```

### Dialog boundaries and known gaps

*   An OS dialog names its requester from what the shell knows about the window. Request fields are
    data: they are escaped or applied as properties, never written into markup or script
    (`page_text.rs`; [dialog bridge](project/docs/architecture/design/subsystems/web-runtime/rust-shell-global-dialog-bridge.md)).
*   **Do not classify a dialog by the `AppMageDialog` API name alone.** The
    August 24 native-only limitation no longer describes the current source:
    `bridge.rs` routes ordinary non-secret requests through the registered
    `shell:system_overlay`/`dialog`; app file selection uses `resource_picker`.
    Confirm the installed live path. Managed controls are automatable only with
    the exact controller generation plus transient request ID/generation and
    authorized source app/window, rechecked in the acting step. Never resolve
    a dialog programmatically in place of clicking its rendered control.
    Password/secret requests intentionally stay on the unregistered native
    bridge; ordinary requests can also fall back there. Such dialogs, polkit
    and real clipboard/user-activation approvals remain human gates. Never
    automate secret entry, bypass approval or guess coordinates. See the
    [UI workflow](project/workflows/ui-automation.md), step 7.
    **One exception:** the administrator password dialog may be answered with
    `just instance auth-prompt --instance <n> [--user <u>]`, only on instances
    listed in `.runtime/agent-login-instances.txt` (for demo recording and
    testing). It streams the password the user stored with `set-login-secret`
    over stdin into the real dialog's own field, so the dialog still appears
    and PAM still decides. On a dev image, `--expect <action-id>` names the
    dialog. On a release image it takes two steps: the first saves a picture
    of the screen and types nothing; look at it, and only if the dialog is the
    one you opened, run it again with `--look <id> --requester "<app>"
    --purpose "<what for>"` as the dialog says. It refuses without that, and
    when the dialog, the screen or the focus changed. The secret is never
    seen: never open, print, copy or move it, never type a password yourself,
    and never add a polkit rule, a token or a weaker image setting that skips
    the dialog. Shot lists use `{"auth": {"expect": "…"}}`. Details:
    [Dev Instance Tooling](project/docs/architecture/specs/dev-instance-tooling.md).
*   **A real compositor-level rendering freeze was hit and is still
    unexplained**: mid-install, the installer window stopped presenting new
    frames and stopped receiving pointer input entirely, while its own JS
    kept running completely normally the whole time (`os-cfg ui eval`
    against it returned instantly and correctly throughout, including after
    the freeze). `DesktopWindowRpc.performAction` (`minimize`→`unminimize`→
    `focus`) did not recover it. The guest OS itself was healthy throughout
    (normal `uptime`/load, `graphical.target` active). This points at the
    explicit-sync Wayland rendering path specifically, possibly tied to
    focus not returning cleanly to the installer's native window after a
    native dialog closes — not yet root-caused. If this recurs: confirm via
    `os-cfg ui eval` (instant response) that it's a render/input freeze and
    not a real hang before doing anything more invasive, since the JS-level
    state is trustworthy even when the screen isn't.

### Scope: first-party web apps only, not third-party GTK/Wine/Waydroid apps

The UI Controller only runs inside pages that load our own client bundle
(`ApplicationClient`/`UiController.js`) — every first-party surface, and
nothing else. There is currently **no compositor-level input-synthesis tool**
in this codebase for driving arbitrary third-party windows by screenshot and
coordinate (no `wtype`/`ydotool`/`wlrctl` or equivalent; `grim`/`slurp` only
take screenshots, they don't inject clicks or keys back in). For a
first-party app, be as precise and fast as `os-cfg ui` allows — you should be
able to drive and inspect it more efficiently than a human could, not less.
For a third-party app, there is no equivalent yet; say so plainly rather than
improvising something that looks like automation but isn't.

If AGENTS.internal.md exists, read it too.
