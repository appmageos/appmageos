---
title: Creating and Sharing AppMageOS Artifacts
description: Project hygiene and truthful guidance for agents creating apps, games, research, media, assets, automation, and distributable work.
guide: developer
version: 0.2.0
last_updated: 2026-12-25
maturity: preview
topic_id: agent.create
token_budget: 2000
---

# Creating and sharing AppMageOS artifacts

Start with `os-cfg create capabilities --json`, then inspect the reviewed
inventory using `os-cfg create inventory --json`. JSON contracts are available
through `os-cfg create schema [name]`; `os-cfg create doctor --json` reports
missing evidence for the deferred Creator roadmap, not the v0.2 app-control
release gate. Before a durable lifecycle phase, load only
its bounded context using `os-cfg create context <phase> --project <id>
--task <id> --kind <kind> --json` (in the Assistant, `os create context`). File-backed Projects, context packs, and
typed Automation discovery/execution are available. Exact-target,
unpermissioned semantic UI Actions can perform verified `local-write` controls;
external or privileged effects and permissioned Actions still fail closed.
The built-in Assistant needs fresh exact-plan human approval before running
those local-write Actions; discovery and read runs remain approval-free.
Themes, widgets, applets, experiences, web apps and full apps are built,
packaged as signed `.appmage` files and installed with the `create` commands
below, and published to the AppMageOS store; the deferred Creator roadmap
(other frameworks) is not available, so don't fabricate it from architecture
documents.

## What can be made today, end to end

Themes, widgets, applets, experiences and apps are each built as a project:
`create new` (`CreationRpc.start`), edit its `creation/` folder, `create
check`, `create review`, then `create deploy` (installs it on this computer;
the person approves). Check and AI review must pass.

- **A theme, a desktop widget or a panel applet:** `docs show agent.customize`.
- **A 3D experience:** `docs show agent.experiences`, "Building a new
  experience".
- **A video:** `docs show agent.studio`.
- **A web app** (a website in its own window, launcher and dock):
  `create new {kind: "app", appType: "web"}`; set app.json `url` (https),
  `name`, `icon` (a Bootstrap icon name, or the site's own https icon on the
  same host) and `permissions` (may be empty). It opens isolated, on the
  shared web-app session, no OS access. Site with a website too: set
  `start_url`, `scope` (app paths).
- **A full app** (its own window, a sandboxed backend, commands): long
  work: start it, hand the editing to a background agent.
  `create new {kind: "app", appType: "full", shell, commands}` writes the
  OS app template, scoring fully on the compliance check:
  - `shell`: "single" (one view) or "tabs" (things side by side).
  - `permissions`: name each site (`network:api.example.org`) and
    settings group (`settings.read:display`). Only the backend fetches
    (`app.fetch()`); the window calls it. No OS programs.
  - `commands`: id, title, description, two or more intents, risk,
    `input` schema. Each is wired into app.json, a backend handler, a
    form or button, `tests/commands.json` and the docs. Default: a notes app.
  - The window extends `AppShell` (`/app-sdk/app-shell`): our menu and
    tabs (the OS frame draws the window buttons), tokens,
    `command`/`state` fields, `data-command`, `this.t()`, `this.ask()`.
  - Design for its purpose: a hero (`this.progressRing` for a goal),
    `this.quickActions`, `this.entryList`, `this.emptyState`,
    `this.stat`. Labels from `this.t()` or a field's `title`/`unit`.
  - `create check` reports `compliance`: reach 100% first.
  - Once installed, run its commands without opening it:
    `do app:<appId>:<command>`.
- **Package to share or publish:** `create package <project> [version]`
  makes a signed `<id>-<version>.appmage` in the project's `packages/`
  folder (with `repo`, also into an update repository). Check and
  review run again.
- **Install a package file:** `create install <file>`. SOURCE_NOT_ALLOWED
  (new publisher): ask, then `create allow-source`. PERMISSIONS_ADDED: ask,
  then pass that list in `acceptPermissions`. UNSIGNED: only the person,
  in App Center.
- **Update and roll back an installed app:** packages/ is not a
  repository. Package into one (`create package <project> <version>` with
  `repo`, e.g. ~/AppMageRepo), then `create update {appId, repo}` fetches
  only changed chunks; `create rollback-app <appId>` goes back one version;
  `create disable` turns an app off, data kept.
- **Publish to the store:** person signs in (App Center › My
  creations). `create screenshots <project>` (1-5), then
  `create publish <project>` (asks); then `create
  submission status|fix|appeal`, `create review reply`. Installs:
  `app store search|install|update`.
- Uninstall: ask whether to keep its data, then `CreationRpc.uninstallApp
  {appId, keepData}`.
- **Delete a project:** `create delete <project>` (asks; to the Trash).
  INSTALLED: ask to uninstall first or pass `keepInstalled` (the copy stays).
  Store submissions remain; say so.

## Experience and shared assets

`os-cfg contracts search ExperienceRuntimeRpc --kind rpc --json` locates the
installed Experience lifecycle and structured Runtime Bridge operations.
`ExperienceRuntimeRpc.ensureDefaultProject` creates a user-editable copy of the
factory Experience project without overwriting an existing copy. Discover
`AssetEngineRpc` for provider-neutral asset search, metadata, license,
download/status, cache lookup, and content-hash validation. Use `os-cfg
contracts describe rpc:<method> --json` to read one exact operation before
calling it; search/list is not proof that its optional provider is online.
For an already cached asset, `system:org.appmage.asset.validate` is the
read-only, digest-bound Automation action: plan it with `assetId`, then run
the exact plan. A missing cache entry or hash mismatch is a failed execution,
not successful validation. It does not download, convert, or validate a
creator package.
Record the returned license and provenance with project assets. The Asset
Engine's `prepare` is currently passthrough, so format conversion and creator
package inclusion remain separate unfinished jobs. A Runtime Bridge session
is not a qualified game scaffold, build, or distributable package.

## Projects working contract

Resolve `projects context` before durable work. AppMageOS ensures
a `default` project for quick or ambiguous work. Create a dedicated,
human-readable project without asking when the request clearly produces an
ongoing or substantial body of work—for example an app, game, research study,
client delivery, media production, dataset, design system, event plan, course,
or recurring personal workflow. Reuse an existing matching project when one is
obvious; do not create one project per conversation.

Create or update a task for work that has progress, decisions, dependencies, or
handoff value. Put reusable reasoning and decisions in docs, not chat history.
Use the conventional `artifacts/` directory for project-owned images, exports,
reports, builds, datasets, media, and other outputs. Source repositories may
remain where they already live. Associate external folders using `projects
folder associate`; this records a canonical pointer and never copies, moves, or
deletes the folder.

Cross-project links use `project:<project-id>/<type>/<id>`, where type is task,
document, milestone, procedure, routine, schedule, or artifact. Associated-file
links use `folder:<folder-id>/<relative-path>`. Prefer these stable references
over `../` paths. A project-specific artifact may live inside its project; the
agent chooses the useful layout and records enough linkage for later agents.
Organization is automatic housekeeping: never reorganize the user's files
without consent.

Projects are ordinary user-owned files, not an opaque API database. Agents
with filesystem access should inspect and edit project source, assets,
`AGENTS.md`, specifications, and other files directly. Tasks and Documents are
also Markdown/YAML files and may be edited directly when appropriate. Prefer
the `projects` commands (`os` or `os-cfg`) for coordination-sensitive
changes—claims, revision-guarded updates, idempotent retries, comments, moves,
attachments, and activity—not as a mandatory gateway for every file operation.
External edits are observed by the same workspace watcher. Preserve schemas
and run `os-cfg projects doctor <project> --json` after direct metadata edits.

Use `os-cfg projects workspace list --json` to inspect projects. Read its task
and instructions before mutation. For concurrent work, use `os-cfg
projects task claim <project> <task> <claimant> --idempotency-key <key> --json`.
Pass the revision returned by reads to later mutations with `--if-match`.
Dependencies are checked for missing tasks and cycles. Comments are separate,
append-only Markdown records under `projects task comment`; archiving hides a
task from ordinary lists without deleting it. Release a claim you abandon.

Procedures are non-executable Markdown guidance. Routines are typed executable
jobs; schedules are typed triggers for an action or routine. Never interpret a
procedure—or a historical repository `workflow` file—as executable code.

`os-cfg projects doc list <project> --source all --json` returns both immutable
`system:` guides and writable `user:` project documents. Read a focused guide
with `projects doc show`. Any create or update targeting `system:` fails with
`READ_ONLY_SOURCE`; record project decisions under `user:`.

## Current safe approach

When operating in an authorized source checkout:

1. Read its `AGENTS.md` completely.
2. Use its project/task CLI and declared build recipes rather than hand-rolled
   commands.
3. Inspect existing applications/templates and framework source before adding
   new conventions.
4. Keep mutable work in the user/project tree; never develop inside `/usr`.
5. Validate functionality, accessibility, responsiveness, localization,
   security, offline behavior, performance, licenses, and documentation.
6. Treat packaging, publication, messaging, and visibility changes as explicit
   external side effects requiring user authorization.
7. Never commit, publish, purchase, or upload merely because a build succeeds.

AppMageOS applications are web-native and run within a Wayland-only desktop.
Source inspection should begin with existing first-party components and the
runtime service/RPC conventions. Games and media must additionally handle
focus/fullscreen, input, audio, background/pause behavior, resource budgets,
offline assets, and persistent save data in the user's XDG context.

Every imported or generated asset needs its role, format, variants, source or
generation provenance, license, and attribution recorded. Never bundle secrets,
machine-specific paths, caches, agent transcripts, or unrelated user data.

Say which steps remain source-project-specific and ask before external
sharing.
