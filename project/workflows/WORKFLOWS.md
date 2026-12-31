# Workflows

Index of repeatable, must-not-be-improvised processes. See
the Workflow System spec for
what a workflow is, how it's structured, and the execution rule that governs
following one. `AGENTS.md`'s `## Workflows` section carries the automatic
trigger phrases for each of these.

| Workflow | Manual trigger | Purpose |
|---|---|---|
| [`image-build.md`](image-build.md) | "build the image", "build a dev image", "rebuild the image" | The one way to build a dev OS image: clean inputs, space checks, the build, and a VM boot check before handing it over. |
| [`app-maintenance.md`](app-maintenance.md) | "change an app", "fix an app", "add a feature to an app", "is this app complete", "close an app" | Every change to a first-party app: spec, docs, tests, translations and changelog together, the live checks, the status page, and when a task may close. |
| [`changelog.md`](changelog.md) | "update the changelog" | Rules for what goes into `CHANGELOG.md`'s `[Unreleased]` section and when, between releases. |
| [`ui-automation.md`](ui-automation.md) | "drive the installer", "drive the ui", "automate the desktop", "run a ui automation job", "click through the ui for me" | Drive/inspect any first-party web-native surface via `os-cfg ui` (`surfaces`/`wait-ready`/`batch`/`eval`) instead of screenshots and inference — batching, error handling, and the known gaps (native dialogs, an unexplained compositor render freeze). |
| [`translation-management.md`](translation-management.md) | "manage translations", "scan translations", "add translation tokens", "sync i18n", "lint i18n", "check translations", "fix translations", "translation coverage" | Keeping every UI string translated in `en`, `es`, `ar`, `ta`, `hi`: the `just check-i18n` gate (key parity, coverage, placeholders, lint ratchet), adding text, paying down the baseline, and the pseudo-locale live scan. |

Maintainers have further workflows (releases, deployment, build-input
maintenance) that are not part of this repository.
