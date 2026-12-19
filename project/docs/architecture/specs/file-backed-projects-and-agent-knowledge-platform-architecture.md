---
title: File-backed Projects and Agent Knowledge Platform Architecture
description: Platform contract for a per-user, file-backed Projects workspace shared by humans and AI agents through one os-cfg service, with immutable runtime documentation and source-assisted discovery.
guide: architecture
version: 0.1.0
last_updated: 2026-12-19
maturity: concept
---

# File-backed Projects and Agent Knowledge Platform Architecture

## 1. Decision

AppMageOS will provide a built-in **Projects** workspace for tasks, documents,
milestones, procedures, automation, attachments, and their relationships. Humans use the
graphical Projects application. Built-in and third-party agents use
`os-cfg projects`. Both are clients of the same typed per-user service and
operate on the same ordinary files. There is no database and no second
frontend-only mutation path.

The AppBuilder Framework task and document workspace contracts are the UI and
domain-model starting point. Their MongoDB, ObjectId, KBM, vector-store, and
incomplete ACL implementations are not part of this design. Existing Markdown
ledger tools are implementation references for atomic Markdown storage, claims,
backlinks, and validation only; they are not the product boundary, and automatic
Git commits must not be copied.

## 2. Platform invariants

1. `os-cfg projects` is the canonical public automation surface. Agents must
   not need an AppBuilder SDK, a database client, or knowledge of internal RPC
   method names.
2. Mutable managed-project data belongs to the authenticated user's context.
   A caller cannot supply another UID, username, home, or managed storage root.
   Existing repositories may be registered by explicit path when that same
   Unix user can access them and they pass canonical-root/workspace checks.
3. Runtime documentation baked into the immutable root is read-only but is
   discoverable through the same document API as user-authored documentation.
4. The GUI, CLI, Assistant tools, and future MCP adapter call one domain
   service. Validation, authorization, locking, and errors therefore cannot
   drift by client.
5. Markdown plus YAML frontmatter is the durable source of truth. Indexes,
   caches, rendered previews, and search databases are disposable derivatives.
6. External text-editor and Git edits are supported. Watchers invalidate
   derived state; `doctor` reports malformed or conflicting content.
7. No project mutation implicitly creates a Git commit. Committing is a
   distinct, visible, explicitly authorized operation.
8. All production storage operations are asynchronous. Writes use lock,
   validate, temporary file, fsync, atomic rename, and parent-directory fsync.
9. Release documentation describes shipped behavior; architecture documents
   describe design. Agents must be able to distinguish implemented,
   unavailable, and planned capabilities mechanically.

## 3. Ownership and storage

### 3.1 Managed user workspaces

The default XDG location is:

```text
$XDG_DATA_HOME/appmage/projects/        # normally ~/.local/share/appmage/projects
├── index.yaml                          # registered projects and active project
└── <project-id>/
    ├── project.yaml
    ├── tasks/
    │   ├── backlog/
    │   ├── in-progress/
    │   └── done/
    ├── docs/
    ├── milestones/
    ├── procedures/                       # non-executable Markdown guidance
    ├── workflows/                        # legacy compatibility only
    ├── automation/                       # routines and schedules; catalog manifest
    ├── artifacts/                        # conventional project-owned outputs
    ├── attachments/
    └── activity/
```

Configuration belongs under `$XDG_CONFIG_HOME/appmage/projects/`. Disposable
indexes belong under `$XDG_CACHE_HOME/appmage/projects/`. Locks and live watch
state belong under `$XDG_RUNTIME_DIR/appmage/projects/`. Secrets do not belong
in project files.

The service ensures a managed project with stable ID `default`; it activates
that project only when the user has no active project. This removes the empty
context that otherwise encourages agents to bypass Projects. It is an ordinary
workspace for small or not-yet-classified work, not a different backend.
New managed workspaces include a short project-local `AGENTS.md` pointing to
the installed platform agent guide and that project's context. When an older
managed default workspace lacks the file, `ensureDefaultProject()` seeds it
on the next access with an exclusive create, never replacing an existing file.
Registered repositories are not modified by this migration, and agents may
edit user-owned project artifacts, tasks and documents directly rather than
routing every file operation through Projects RPC. Direct task/document edits
must preserve Markdown/YAML schemas and be followed by `projects doctor` when
metadata changes; service operations remain preferred for claims, status
moves, concurrent revision-guarded updates, comments and idempotent retries.
Project-local instructions must communicate this choice without portraying
the service as an exclusive filesystem gateway.
The installed `~/agents.md` bootstrap must say this directly too: an agent
with ordinary same-user filesystem tools may edit project-local source,
assets, artifacts, tasks and docs in place. Projects RPC/CLI is preferred
for claims, status moves, revision-guarded coordination, comments and
idempotent retries, not mandatory for every file byte. After direct metadata
edits, re-read the entity and run `projects doctor`; installed immutable
system docs remain read-only regardless of direct tool access.

The production `user-session-server@<uid>` runs as `User=%i` with UID-scoped
XDG data and runtime directories. The gateway rejects a claimed UID different
from the runtime process owner; managed storage resolves from that process's
XDG environment. Neither Projects RPC nor CLI accepts a free-form home or UID
for a mutation. XDG base-directory environment values are
honored only when absolute, as required by the XDG Base Directory
Specification; relative values fall back to the daemon user's home/runtime
defaults rather than resolving against the service working directory. Explicit
test/development storage-root overrides must also be absolute. Registered
repositories are a deliberate same-user exception
to the managed-root location: the path must resolve to an existing directory
with a `tasks/` or `project/tasks/` workspace, remains canonically pinned,
and is still subject to Unix permissions. File modes default to user-only for
managed workspace metadata and honor the user's chosen permissions for
registered repositories.

### 3.2 Registered source repositories

A user may register an existing repository. AppMageOS repositories retain the
current `project/{tasks,docs,milestones,workflows}` layout; its historical
`workflows/` directory is exposed as a deprecated compatibility collection,
while new user-facing guidance is written to `procedures/`. Registration stores
only the canonicalized root and workspace configuration in the user's index.
The service rejects traversal, device files, and symlinks that escape the
registered root. Registration never copies or silently relocates content.

The initial compatibility adapter preserves `TASK-NNN` identifiers and the
status-directory layout used by existing task tooling. The directory is canonical for the
board state; every service mutation updates its frontmatter in the same atomic
operation, and `doctor` reports manual directory/frontmatter disagreement.

### 3.3 Project-owned artifacts and associated folders

`artifacts/` is a convention for outputs owned by the project but not naturally
part of its source tree: generated images, builds, exports, reports, datasets,
recordings, game assets, and deliverable bundles. It is not mandatory. A source
repository can retain its native layout, and an agent must not move existing
files merely to satisfy the convention.

A project can associate up to 100 existing directories. Each association has a
stable ID, label, canonical absolute path, purpose, declared access intent
(`read-only` or `read-write`), and timestamp. Association neither copies nor
grants access. Ordinary filesystem authority and every operation's own policy
still apply. Removing an association deletes only its pointer, never its data.
Missing/remounted paths are reported unavailable rather than rebound by name.

### 3.4 Stable cross-project references

Relationships never depend on `../` traversal:

```text
project:<project-id>/<task|document|milestone|procedure|routine|schedule|artifact>/<id-or-relative-path>
folder:<association-id>/<relative-path>
```

References preserve identity across active-project changes. Reads return the
stored reference and resolution state. Cross-project mutation requires authority
for the target project and never inherits a claim or approval from the source.
Archive/delete exposes backlinks and never cascades into another project.

### 3.5 Immutable system knowledge

Token-efficient runtime documentation is built from tracked files under
`project/docs/ai-agent/` and installed at:

```text
/usr/share/doc/appmage/ai-agent/
```

It is exposed as the `system:` document source. User project documentation is
exposed as `user:`. Both use the same list, read, search, and metadata response
shape; create, update, move, and delete against `system:` fail with the typed
`READ_ONLY_SOURCE` error.

The immutable source shipped with AppMageOS is a further evidence layer. When
runtime docs or command schemas do not settle behavior, agents are encouraged
to inspect the relevant installed source before guessing. The documentation
catalog records source roots and entry points, and `os-cfg projects source list`
reports which source trees are available. Source inspection is read-only by
default and does not authorize mutation of `/usr`, service bypasses, or direct
editing of file-store internals.

## 4. One service and multiple adapters

`ProjectWorkspaceService` runs inside the per-user runtime initially. It owns:

- workspace registration and active-context resolution;
- task, document, milestone, procedure, attachment, and relationship schemas;
- safe filesystem operations and optimistic concurrency;
- a filesystem watcher and rebuildable lexical index;
- claims, comments, activity records, backlinks, and dependency validation;
- capability/schema/command discovery;
- audit-safe structured logging without document bodies or secrets.

`ProjectsRpc` is the typed transport used by the graphical app and `os-cfg`.
The built-in Assistant registers in-process tools against the same service
rather than spawning the CLI. A future local MCP server is another adapter,
not another implementation or source of truth. It may expose operations as MCP
tools and documents as resources, but MCP support is not required for an agent
that can execute `os-cfg`.

## 5. `os-cfg projects` contract

Every read command supports `--json`; mutating commands return JSON by default
when stdout is not a terminal. JSON responses have `schemaVersion`, `ok`,
`operation`, `data`, `warnings`, and a typed `error` when unsuccessful. Lists
have stable ordering, pagination cursors, filters, and bounded result sizes.

The minimum complete surface is:

```text
os-cfg projects capabilities|schema|commands|context
os-cfg projects source list|locate|read|search
os-cfg projects workspace list|show|create|register|update|remove|activate
os-cfg projects folder list|associate|remove
os-cfg projects task list|show|create|update|move|archive|restore
os-cfg projects task claim|renew-claim|release-claim|complete
os-cfg projects task comment add|list|update|remove
os-cfg projects task dependency add|remove|list
os-cfg projects task link add|remove|list
os-cfg projects doc list|tree|read|create|update|move|archive|restore|search
os-cfg projects milestone list|show|create|update|archive
os-cfg projects procedure list|show|create|update|validate
os-cfg projects workflow list|show                # legacy read compatibility
os-cfg projects attachment add|list|show|remove
os-cfg projects search
os-cfg projects activity
os-cfg projects doctor [--repair]
```

Mutations accept `--dry-run`, `--if-match <revision>`, and an idempotency key.
Returned objects include a content-derived revision. A stale revision returns
`REVISION_CONFLICT` with current metadata, never last-writer-wins. Delete is a
recoverable archive/trash operation unless a separately authorized purge is
explicitly requested.

`capabilities --json` is authoritative for optional features. Clients must not
infer that semantic search, binary ingestion, Git integration, MCP, or remote
collaboration is available merely because a Framework component has controls
for it.

## 6. Human Projects application

The application ports the Framework's provider-oriented task and document
workspace components behind file-backed providers. It contains:

- repository/workspace selection and active-context visibility;
- task board, list, hierarchy, filters, detail, dependencies, and claims;
- milestones and roadmap;
- document tree, Markdown editor, safe preview, search, and backlinks;
- links among tasks, documents, source files, commits, and attachments;
- external-change and revision-conflict UI;
- an activity view and explicit repository diff/commit affordances.

Controls for unsupported provider capabilities are hidden or disabled with an
explanation. Rendering sanitizes Markdown and never executes document scripts.
The name **Projects** avoids collision with the system process Task Manager.

## 7. Agent knowledge and discovery hierarchy

The system must make a newly introduced agent effective without placing a full
manual in its prompt. Discovery follows a progressive, token-bounded ladder:

1. `~/agents.md` is the short bootstrap pointer.
2. `os-cfg projects capabilities --json` states what this installed version can
   actually do.
3. `os-cfg projects commands --json` and category `--help` provide generated,
   non-drifting syntax and schemas.
4. `system:ai-agent/README.md` gives concise operating rules and routes to a
   small topic guide.
5. User/project instructions and documents provide local intent and policy.
6. Source maps point to relevant shipped source when implementation evidence is
   required.
7. Full architecture documentation is consulted only when installed or a
   source checkout is available and the narrower layers are insufficient.

Development `just sync --instance <name> --app-only` must update the
read-only agent guide/contract shards **and** the factory
`/etc/skel/agents.md` bootstrap from the same committed source. It must not
blindly overwrite an existing user's `~/agents.md`: that file is user-owned
and may contain local policy. An unchanged, exact copy of the prior factory
seed may be refreshed with an explicit recoverable backup during a scoped
test migration; a customized or symlinked copy is preserved. A successful
vendor-doc sync alone does not prove that a preexisting CLI agent's home
bootstrap is current.

Each runtime guide begins with purpose, when to read it, prerequisite commands,
safe examples, failure modes, and links to deeper evidence. It must avoid
duplicating command inventories generated by `os-cfg`. The documentation build
validates links, frontmatter, command references, size budgets, and that every
public category has one runtime guide and one source-map entry.

### 7.1 Installed knowledge manifest

The baked documentation tree contains a versioned `manifest.json`, authored
beside the guides and validated against tracked inputs during the image build.
Each entry records a stable topic
ID, title, short routing description, installed path, approximate token count,
applicable OS version, maturity, related `os-cfg` categories, and zero or more
source-map IDs. Agents can therefore select one relevant document without
reading the entire manual. Markdown remains the documentation source of truth;
the manifest is a compact routing/index artifact, not a duplicate manual.

Topic documents are split by decision boundary, not arbitrarily by size. The
bootstrap README and routing descriptions stay small; detailed troubleshooting
and examples live in separately addressable pages. Repeated command tables are
forbidden when generated `os-cfg --help` or schema output is authoritative.

### 7.2 Source-assisted operation

`os-cfg projects source list --json` reports only source roots deliberately
declared by the installed image or registered user repository. A generated
source map associates a public capability with its owning service, RPC, client
component, schema, tests, and architecture document. For example, an agent can
locate the implementation behind `projects.task.update` without recursively
searching every installed application.

`source locate` returns paths and symbols. `source search` performs a bounded,
read-only text search inside declared roots. `source read` returns bounded line
ranges with truncation metadata. These commands are convenience and discovery
surfaces, not a new authorization mechanism: ordinary filesystem permissions
still apply, secret and generated-state roots are excluded, and nothing under
`source` can write. Agents with direct file-reading tools may read the returned
paths themselves.
Each immutable source root also declares its corresponding repository input
path for build-time validation. The agent-knowledge check canonicalizes every
referenced source under that input root, rejects missing/escaping paths, and
requires named symbols to occur as identifiers in regular source files. This
lexical drift check catches stale maps but does not prove export ownership or
runtime behavior; installed source inspection remains authoritative.

Every source-derived conclusion must be treated as implementation evidence for
the installed build, not automatically as product policy. When code and
documentation disagree, the agent reports the discrepancy, uses the safe
current behavior, and creates or updates a project task/document through the
normal Projects operations.

### 7.3 Documentation quality gates

The image build fails the agent-knowledge check when:

- a manifest entry points at a missing document or undeclared source root;
- a source-map path is missing, escapes its declared repository root, or names
  a symbol absent from its source file;
- a public `os-cfg` category has no concise routing guide;
- a newly registered top-level Commander category has no `osCfg` topic in
  the baked manifest (the check derives the exact set from the CLI source);
- examples reference commands absent from generated command metadata;
- maturity or version metadata is missing;
- the bootstrap document exceeds its token budget;
- two pages duplicate an authoritative generated command inventory;
- a shipped guide describes a planned capability as available;
- a sensitive path, credential, user content, or machine-specific value enters
  the immutable documentation/source index.

The check also emits total and per-topic token estimates so documentation can
grow comprehensively without forcing every agent to ingest it wholesale.

Agents are instructed to:

- treat Projects as mandatory for durable work and resolve context first;
- use `default` for small/ambiguous work and create or reuse a dedicated project
  for a substantial app, game, research, media, client, dataset, design, event,
  course, or recurring-work request;
- avoid one-project-per-conversation churn and exempt only ephemeral one-step
  work with no artifact, decision, follow-up, or handoff value;
- discover capability and active context before mutation;
- read project-local instructions and relevant documents;
- claim work that may have concurrent actors;
- use revision guards and idempotency keys;
- record material decisions and update task state as work proceeds;
- inspect source rather than inventing undocumented behavior;
- use supported service/CLI paths rather than editing internal indexes;
- report unsupported capability honestly and release abandoned claims.

## 8. Schema and file semantics

Frontmatter schemas follow JSON Schema 2020-12 and are versioned. The first
task schema covers stable ID, title, type, status, priority, parent,
dependencies, assignees, claim, milestone, tags, linked files/documents,
created/updated/completed timestamps, and archive state. Document schemas cover
stable ID, title, description, guide/type, version, timestamps, tags, and
links. Unknown extension fields are preserved through read/write cycles.

Human-readable Markdown remains authoritative. API results normalize dates and
relationships without rewriting files merely because they were read. Schema
migrations require preview, backup, atomic application, and a new schema
version; they cannot occur implicitly at service startup.

## 9. Security and trust boundaries

- Filesystem ownership and the authenticated user session are the primary
  local boundary. The incomplete Framework task ACL must not be ported.
- Registered roots are canonicalized and rechecked for every operation.
- Maximum body/attachment sizes, file types, and operation counts are bounded.
- Logs contain identifiers and outcomes, not document bodies, credentials, or
  private prompts.
- Procedure files are Markdown guidance and are never executable. Historical
  `workflow` files remain read-compatible but cannot become automation merely
  by being renamed. Executable routines and schedules are separately typed,
  digest-bound artifacts under the Automation Catalog.
- The immutable `system:` namespace and installed source are never writable
  through Projects.
- An agent's ability to call Projects follows the existing os-cfg agent grant
  and approval architecture; Projects does not create an elevation bypass.

## 10. Delivery stages and gates

### Stage A — contracts and durable core (critical)

- Version schemas and response envelopes.
- Implement async file store, atomic writes, repository lock, revisions,
  watcher invalidation, lexical search, and `doctor`.
- Preserve the current AppMageOS `project/` layout and make existing task
  tooling a compatibility client rather than a competing implementation.
- Add deterministic tests for concurrency, crash interruption, traversal,
  symlink escape, malformed frontmatter, and external edits.

Exit: two concurrent clients cannot silently lose data; current project files
round-trip without semantic change.

### Stage B — os-cfg and shipped knowledge (critical)

- Implement the complete discoverable `os-cfg projects` surface.
- Add the Projects runtime guide, source maps, schemas, examples, and docs
  validation/size budgets to `/usr/share/doc/appmage/ai-agent/`.
- Update `~/agents.md` bootstrap guidance.

Exit: an unfamiliar CLI-capable agent can discover, create, claim, update,
link, document, validate, and complete work without private framework APIs.

### Stage C — human UI

- Port/adapt Framework task and document workspace components.
- Implement capability-aware providers and conflict handling.
- Validate responsive keyboard, pointer, accessibility, and arbitrary display
  sizes through the normal AppMageOS UI workflow.

Exit: human and CLI changes appear mutually and external file edits reconcile
without restarting the session.

### Stage D — agent integrations and richer relationships

- Register built-in Assistant tools over the in-process service.
- Add the optional MCP adapter, Git links/diffs, backlinks, roadmap, attachment
  handling, and bounded activity history.

Exit: all adapters pass one shared contract suite and report the same state.

### Stage E — optional collaboration

Remote repository synchronization, shared ACLs, semantic indexing, and remote
agent coordination remain optional capabilities. They must not replace files
as the source of truth or weaken offline operation.

## 11. Validation requirements

Required automated coverage includes schema fixtures, legacy compatibility,
atomicity under injected failure, contention, revision conflicts, watcher
recovery, index rebuild equivalence, path/symlink attacks, namespace
read-only enforcement, deterministic JSON/help generation, Markdown
sanitization, and identical RPC/CLI/UI behavior. Image validation proves the
runtime docs and tracked source map are present in the immutable root. No stage
is marked implemented solely because its design or UI exists.

## 12. Related architecture

- [Platform Component Catalog](platform-component-catalog.md)
- [os-cfg as an AI-agent automation platform](../design/subsystems/web-runtime/os-cfg-agent-automation.md)
- [User Home and Storage Persistence](../design/subsystems/storage/user-home-persistence.md)
- [AI Agent Architecture](ai-agent-architecture.md)
- Workflow System
