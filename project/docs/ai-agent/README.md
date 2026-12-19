---
title: AppMageOS Agent Runtime Guide
description: Token-efficient router for AI agents operating an installed AppMageOS system.
guide: developer
version: 0.2.0
last_updated: 2026-12-05
maturity: preview
topic_id: agent.home
token_budget: 700
---

# AppMageOS agent runtime guide

AppMageOS is an immutable, Wayland-only, web-native Linux desktop with a
per-user runtime and typed automation CLI. It is not Ubuntu/GNOME and does not
use X11. Use installed capabilities rather than assumptions.

## Fast path

1. Run `os-cfg system facts --json` for observed root/profile and OS rules;
   then `os-cfg commands --json` for capabilities.
2. Run `os-cfg docs list` and select one relevant guide below.
3. Run the category's `-h` before issuing mutations.
4. Verify resulting state.
5. If behavior remains unclear, follow `source-assisted-operation.md` and read
   the smallest relevant source region.

## Guide router

`os-cfg docs list` (Assistant: `docs list`) prints every topic with when to
read it, generated from `manifest.json`; the Assistant also has the same list
in its prompt. There is one topic per area (desktop, data, machines, Studio,
Projects, experiences, avatar, …). A topic gives the area and its rules and
links the app's own guides, opened with the same command:
`docs show org.appmage.Studio/workflows` (an app guide) or
`docs show guide:user/projects/index` (a user guide). Commands and their
inputs are never in guides: `os-cfg <category> -h`, or `caps` in the
Assistant. Read one topic at a time.

## Rules that apply everywhere

- Prefer `os-cfg` and typed RPCs over private files or simulated input.
- Help is installed truth; planned docs are not proof.
- Respect the current user's permissions, approval prompts, and polkit checks.
- Never expose secrets in arguments, logs, generated content, or transcripts.
- Store mutable content in the user's home/project, never immutable `/usr`.
- With authorized same-user file tools, edit project source, assets, tasks and
  docs directly when useful. Use Projects for shared claims, status and guarded
  revisions; run `projects doctor` after direct task/doc metadata edits.
- Use source as evidence when needed, but do not mutate vendor source in place.
- Report unsupported operations and documentation/code disagreements plainly.

The full architecture may be available in a source checkout under
`project/docs/architecture/`; it is deeper evidence, not required bootstrap
context.
