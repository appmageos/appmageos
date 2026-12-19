---
title: Repository and Project Workflow
description: Source-tree ownership, task tracking, change boundaries, and contribution workflow for AppMageOS.
guide: developer
version: 0.1.0
last_updated: 2026-12-19
maturity: preview
---

# Repository and Project Workflow

The repository separates the image recipe, platform and runtime code, build
tooling, documentation and generated output.

| Path | Purpose |
|---|---|
| `mkosi.conf`, `mkosi.repart/`, `mkosi.profiles/`, `mkosi.extra/`, `mkosi.pacman/`, `mkosi.initrd*` | Image definition: base packages, partition layout, per-profile overrides and files overlaid onto the image |
| `subsystems/` | Platform capabilities and `web-runtime/`: the native shell, the session runtime, the desktop and the built-in apps (each app keeps its own guides in its `docs/` folder) |
| `scripts/`, `Justfile` | Build, sync and dev-instance tooling, driven through `just` |
| `tests/`, `tools/` | Repository-wide tests and helper tools |
| `project/docs/` | User, developer, architecture and agent guides |
| `project/workflows/` | Step-by-step processes (image build, changelog, translations, UI automation) |
| `dist/` | Generated output; never source of truth |

## Tracking work

Bugs and feature requests are GitHub issues; see `CONTRIBUTING.md`. Update the
relevant architecture page while implementing, not after the code has drifted
away from the design.

## Change discipline

- Preserve unrelated working-tree changes.
- Do not commit generated `dist/` or build output.
- Use conventional commit subjects.
- Treat `AGENTS.md` as the repository operating contract; `GEMINI.md` points to it.
- Avoid host package substitutions for target dependencies. Compile native shell code in the repository's builder container.
