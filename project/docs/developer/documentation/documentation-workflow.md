---
title: Documentation Workflow
description: Keep AppMageOS manuals evidence-based, status-labelled, validated and synchronized with implementation.
guide: developer
version: 0.1.0
last_updated: 2026-12-19
maturity: implemented
---

# Documentation Workflow

General OS and architecture documentation lives under `project/docs/`
(`user/`, `developer/`, `architecture/`, `ai-agent/`, `assets/`). Each app's own
guides live in that app's `docs/` folder (for example
`subsystems/web-runtime/apps/<app>/docs/`); edit them there, not a copy under
`project/docs/`. The website shows four publications built from these files: the
docs portal, the user guide, the architecture guide and the developer guide.

## Truth and maturity

Every page uses one maturity value:

- `implemented`: available and validated in the stated environment.
- `preview`: available in the Technical Preview but incomplete, experimental, or environment-limited.
- `planned`: accepted work that is not yet available.
- `concept`: research or design intent without a delivery commitment.

Do not convert “planned” to “preview” from code presence alone. Validate the user-visible workflow and record constraints. Architecture pages may describe future contracts, but must state that status before prescriptive language.

## Required metadata

Every page requires `title`, `description`, `guide`, `version`, `last_updated`, and `maturity`. Run:

```bash
just check-docs
```

This command parses real YAML (including duplicate-key rejection), checks the
supported metadata vocabulary and local-link containment, and runs isolated
regressions. Quote scalar titles containing `: `; use an exact `---` closing
delimiter. The existing web-runtime `yaml` dependency is reused, not a new parser.
`document_stage`, when present, preserves an earlier author's document label
(`draft`, `production`, `research`, etc.); it is historical context, **not** an
extra maturity value or proof of runtime/release qualification. A green source
check does not publish the website or certify all claims in historical research.

## Preview and publication

Preview your changes locally with the read-only viewer:

```bash
just docs
```

It opens http://localhost:3000. A contribution only edits the Markdown; the
maintainers build and publish the website from it.
