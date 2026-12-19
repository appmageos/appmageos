---
title: Agent Creator Experience Packaging and Sharing Architecture
description: Deferred creator-platform roadmap for agents to build, validate, package, document, and safely share applications, games, assets, extensions, and automation through deterministic os-cfg actions.
guide: architecture
version: 0.1.0
last_updated: 2026-09-16
maturity: concept
---

# Agent Creator Experience Packaging and Sharing Architecture

## 1. Scope decision

**2026-09-16 v0.2 scope correction:** this document is the future Creator
roadmap, not a v0.2 release gate. For v0.2, the required agent outcome is
control and visibility of every built-in application, Experience sessions and
the overall immutable OS through the shared Commands/RPC/Application/Static
UI/Live UI architecture. That qualification is tracked separately.
Scaffolding, packages, sharing, routine composition and schedules are deferred.
The paragraphs below preserve the larger Creator design; statements that
previously say “v0.2 requires” describe the deferred vision, not current
release policy. Installed Creator discovery must continue to report absent
operations explicitly rather than pretend this roadmap is implemented.

The later Creator delivery will treat AI agents as first-class creators, not merely UI
operators. A newly introduced capable agent must be able to discover the
platform, create supported artifact types, run them locally, inspect them,
validate quality and security, produce reproducible packages, write the
required documentation, and submit or directly share permitted artifacts
without relying on undocumented tribal knowledge.

This is a release contract, not a promise that a large prompt will make an
agent remember everything. Correct behavior is encoded in:

- typed `os-cfg` actions and generated schemas;
- project templates containing local agent instructions;
- phase-specific context packs returned when needed;
- validators that reject incomplete or unsafe artifacts;
- plans/checklists with durable completion state;
- tested system routines for repeatable build and publication jobs;
- concise immutable runtime guides with deeper source maps.

The later Creator release gate is not satisfied by documentation alone. Every documented
essential path must have working actions, fixtures, tests, and a clean-machine
end-to-end proof in the release image.

## 2. Supported creator outcomes

The platform inventory must cover at least:

1. AppMageOS web-native applications and reusable AppBuilder components;
2. static sites and documentation sites;
3. games using supported browser/WebGL/WebGPU/canvas engines or templates;
4. visual assets: icons, wallpapers, themes, illustrations, sprites, audio,
   video, fonts, and localization bundles;
5. desktop themes, applets, widgets, configuration profiles, and automation
   actions/routines;
6. optional subsystem or native integrations where the installed SDK exposes a
   supported package boundary;
7. project templates and distributable starter kits.

Each artifact type advertises maturity and installed capability. Unsupported
types fail explicitly; agents must never infer support from source files alone.

## 3. One creator surface

The public interface is `os-cfg create`, backed by typed per-user creator
services. Existing AppBuilder/MageForge tooling is adapted behind actions; it
does not become a second public command vocabulary agents must memorize.

```text
os-cfg create capabilities|catalog|schema|doctor
os-cfg create project init|inspect|context|validate
os-cfg create template list|show|instantiate
os-cfg create asset generate|import|inspect|convert|optimize|validate
os-cfg create app scaffold|run|inspect|test|build|package
os-cfg create game scaffold|run|inspect|test|build|package
os-cfg create extension scaffold|test|build|package
os-cfg create docs plan|scaffold|validate|preview
os-cfg create share plan|package|verify|submit|status
```

These commands resolve Automation Catalog actions/routines and return the same
versioned plan/job/result envelopes as `os-cfg automate`. The built-in
Assistant calls the same services in-process. Third-party agents can use the
CLI; an optional MCP adapter exposes identical contracts.

## 4. Creator project contract

Every generated project contains a small machine-readable manifest and local
instructions:

```text
<project>/
├── appmage.project.yaml
├── AGENTS.md
├── project/
│   ├── tasks/
│   ├── docs/
│   ├── milestones/
│   ├── procedures/
│   ├── automation/          # typed routines and schedules
│   └── artifacts/           # optional project-owned deliverables
├── src/
├── assets/
├── tests/
└── dist/                 # generated and excluded from source control
```

The manifest declares artifact kinds, framework/profile versions, entry
points, targets, licenses, permissions, supported architectures, build/test/
package routines, documentation requirements, and sharing policy. Templates
contain no credentials, machine paths, or implicit global dependencies.

`AGENTS.md` is generated from a small maintained template and records only
project-specific invariants and routing instructions. It directs agents to
`os-cfg create context --json`; it does not duplicate the full platform manual.
Managed Projects now receive this small local file at creation; Creator-specific
manifests, lifecycle instructions and artifact directories still require a
qualified Creator scaffold operation. Existing registered project folders are
not rewritten, and a user's edits to local instructions are preserved.

## 5. Context that agents cannot silently skip

`os-cfg create context <discover|design|build|test|package|share>`
returns a bounded context pack containing:

- project identity and current task;
- applicable artifact contracts and capability versions;
- required guide IDs/digests and source-map entries;
- allowed actions/routines for the phase;
- unresolved validation findings and release blockers;
- exact next checks and expected results;
- relevant user decisions, licenses, permissions, and sharing target.

Mutating creator actions record the context-pack digest and reject execution
when a required project manifest migration or blocking validation rule is
unacknowledged. This is not a claim that an agent remembers text; it makes the
platform re-supply the relevant constraints and mechanically enforce them at
each lifecycle boundary.

Context packs are derived from manifests, schemas, tasks, and docs. They remain
small, cacheable, and reproducible. Agents request deeper topic pages or source
only when required.

## 6. Comprehensive documentation system

The immutable agent knowledge tree under `/usr/share/doc/appmage/ai-agent/`
must include routed guides for:

- platform and permission model;
- Projects/tasks/documents and collaboration etiquette;
- Automation actions, routines, and schedules;
- creator project anatomy and supported artifact types;
- application/component architecture;
- game templates, frame/input/audio/resource constraints, and testing;
- visual/audio asset formats, sizing, optimization, licensing, and attribution;
- themes, applets, widgets, profiles, and extensions;
- accessibility, localization, responsiveness, offline behavior, and privacy;
- tests, UI inspection, performance budgets, security checks, and packaging;
- versioning, provenance, signing, review, publication, sharing, updates, and
  removal/deprecation;
- troubleshooting and source-assisted investigation.

Each topic follows the token-efficient manifest/source-map rules in the
Projects architecture. A guide describes when it applies, the minimum safe
path, common failure modes, validation commands, and links to exact source and
deeper architecture. Generated command inventories are not copied into prose.

Documentation is researched against current authoritative upstream sources and
then verified against the installed AppMageOS implementation. A claim is tagged
as platform contract, upstream constraint, implementation evidence, or planned
behavior. Working examples execute in CI; stale examples fail the build.

## 7. Action and routine coverage matrix

A generated coverage inventory joins:

- registered applications and public routes;
- decorated RPC/service methods;
- semantic UI commands/controls and exact live targets;
- supported creator artifact types and lifecycle phases;
- `os-cfg` commands;
- Automation Catalog actions/routines;
- runtime guides, source maps, tests, and examples.

For every essential user/creator job it reports:

| Requirement | Release evidence |
|---|---|
| Discoverable | goal/app/artifact search returns it |
| Understandable | schema, effects, example, and concise guide exist |
| Executable | a typed action or routine exists; repeatable work may expose a typed schedule |
| Deterministic | preconditions, waits, assertions, and typed errors exist |
| Safe | permission/effect/redaction/provenance classifications pass |
| Verified | contract test and release-image scenario pass |
| Maintainable | owning source, component, task, and version are recorded |

The inventory distinguishes essential, advanced, diagnostic, and unsupported
jobs. The later Creator delivery requires 100% coverage of its reviewed essential inventory; it does
not permit an undocumented exception to be hidden by lowering its category.

The release gate checks every `verified` essential job against current
authoritative files: immutable guide IDs, public Creator schema names,
digest-verified system Action artifacts, exact generated `os-cfg` command
paths or declared `just` recipes, and repository-relative regular source/test
files. `releaseImage` points to a repository-relative JSON result with
`schemaVersion:1`, the job/release, `status:"passed"`, an image SHA-256 digest,
observed permission class, and SHA-256 digests of the guide, schema, Action,
discovery command, source, and test used. Changed or missing inputs reject
the result as stale. This static check validates references and freshness;
separate clean-image execution must produce the result and establish that the
scenario actually passed. Its image digest follows the artifact-binding
principle in [SLSA provenance](https://slsa.dev/spec/v1.2/provenance); it is
not a claim of SLSA conformance.

Release mode also requires a separately reviewed
`project/creator/reviewed-essential-jobs.json` roster: sorted essential job IDs,
release, schema version, and a digest of that sorted ID array. The gate
compares this roster to the matrix before accepting evidence, so deleting a
job or downgrading its priority cannot quietly shrink release coverage. The
roster is not created from the current draft inventory; it must be frozen
after review.

## 8. Build and validation pipeline

Creator jobs are deterministic Automation Catalog routines:

1. inspect capabilities and resolve exact template/tool versions;
2. plan files and effects;
3. scaffold or update without overwriting user changes;
4. validate structure, source, dependencies, and licenses;
5. run unit, integration, accessibility, localization, and visual checks;
6. run the artifact in an isolated preview and inspect it semantically;
7. measure artifact-specific performance and size budgets;
8. generate/validate user, developer, and agent documentation;
9. build a reproducible package and software bill of materials;
10. verify the produced package from a clean environment;
11. create a sharing/submission plan for explicit review.

Every stage records inputs, toolchain versions, outputs, digests, findings, and
reproduction commands. Builds use pinned/containerized toolchains supplied by
the platform. Network access and dependency acquisition are explicit plan
effects, not ambient side effects.

## 9. Asset and game requirements

Asset creation is not merely file generation. Actions must understand artifact
roles, dimensions, color profiles, transparency, animation/audio parameters,
compression, licenses, attribution, variants, and destination manifests.
Generated assets retain provenance and prompts/settings where privacy permits;
imported assets retain source and license metadata.

Game templates must include deterministic input mappings, focus/fullscreen
handling, save-state location, audio policy, pause/background behavior,
controller/touch accessibility, frame-time and memory budgets, offline assets,
and automated smoke scenarios. The creator surface does not endorse one engine
when its runtime is not actually installed and supported.

## 10. Packaging and seamless sharing

A distributable bundle contains content, manifest, version, dependencies,
permissions/effects, license and attribution material, documentation, actions/
routines, checksums, provenance, optional signature, and compatibility bounds.
The same bundle is installed locally for clean-room verification before it can
be submitted.

Sharing is target-neutral at the domain layer. Providers may include a local
file, peer/device transfer, Git host, or AppMage community catalog. Provider
actions declare authentication, visibility, costs, moderation/review, and
external side effects. `share plan` is read-only; publication always requires
explicit authorization and returns the immutable artifact digest and resulting
reference. Secrets never enter bundles, logs, tasks, or generated examples.

Updates preserve stable identity and use semantic versioning/declared migration
rules. Removal behavior, data retention, rollback, and compatibility are part
of the package contract, not left to marketplace UI assumptions.

## 11. Human creator experience

Projects gains a **Create** workspace presenting templates, artifact structure,
context/checklist state, preview/run controls, validation findings, assets,
documentation coverage, package contents, provenance, and sharing plans. Humans
and agents see the same underlying state and can hand work back and forth
without translating formats.

The UI offers fixes only by invoking catalog actions with visible effects. It
does not conceal build commands or produce files that cannot be reproduced by
`os-cfg`.

## 12. Security and supply-chain contract

- Project generation and builds run as the user, inside declared writable
  roots and sandbox profiles.
- Dependencies are pinned and audited; executable hooks and downloaded tools
  are explicit plan effects.
- Packages carry checksums, SBOM, provenance, permission declarations, and
  license/attribution inventories.
- Secrets, caches, local paths, agent transcripts, and unrelated user data are
  excluded by default and detected by validation.
- Sharing cannot silently change visibility, publish, purchase, message, or
  overwrite an existing release.
- Native/subsystem artifacts receive stronger isolation, review, and signing
  gates than ordinary web assets.

## 13. v0.2 delivery stages

### A. Inventory and contracts

- Freeze supported artifact types and essential job inventory.
- Define creator/project/package/provenance/context-pack schemas.
- Map existing AppBuilder, MageForge, image, docs, and publishing tools to
  supported actions or explicit gaps.

### B. Knowledge and scaffolding

- Ship researched token-efficient guides, templates, schemas, source maps, and
  context packs.
- Implement project/template/asset/app/game discovery and scaffolding actions.

### C. Build, test, and inspect

- Implement reproducible build/preview/test/validation routines.
- Cover responsiveness, accessibility, localization, security, performance,
  offline behavior, and asset/license integrity.

### D. Package and share

- Implement package, SBOM, provenance, clean-room verification, and provider
  sharing plans/submission actions.
- Add the human Create workspace and agent handoff history.

### E. Release qualification

- Generate the complete coverage matrix.
- Run every essential scenario on a clean v0.2 release image.
- Block release on missing docs/actions/tests, stale examples, unsafe bundles,
  or any essential job lacking verified deterministic execution.

## 14. Relationship to existing tools

AppBuilder currently supplies useful scaffolding, web/static-site/docs builds,
Electron/Capacitor packaging, session automation, workspace discovery, and
security auditing. AppMageOS will reuse proven implementation where applicable
but expose normalized actions, routines, and schedules. MageForge and OSPortal publication
are provider integrations; their availability is capability-gated and their
external effects remain explicit.

No document may tell an agent to call a private AppBuilder command unless that
command is intentionally shipped and covered as a supported implementation
detail. The stable contract is `os-cfg`; source inspection explains behavior
but does not replace the public action.

## 15. Related architecture

- [Agent Automation Actions, Routines, and Catalog](agent-automation-actions-routines-and-catalog-architecture.md)
- [File-backed Projects and Agent Knowledge Platform](file-backed-projects-and-agent-knowledge-platform-architecture.md)
- [Built-In App Development Guidelines](../design/subsystems/web-runtime/built-in-app-development-guidelines.md)
- [Community Package System and App Center Registry](../design/subsystems/community/community-package-system-and-app-center-registry.md)
- [Theme and Applet Extension System](../design/subsystems/community/theme-and-applet-extension-system.md)
