---
title: Applications, Boxes and System Extensions
description: Safe discovery and management of apps, repositories, immutable extensions, and compatibility runtimes.
guide: developer
version: 0.3.1
last_updated: 2026-12-24
maturity: preview
topic_id: agent.software
token_budget: 1000
---

# Applications, Boxes and system extensions

Use App Center for software discovery, planning, installation, updates and
removal. Resolve the provider and exact installed identity before launching.
Read the provider's current plan and explain the destination and access before
changing software. Repository changes require an explicit request. When find
or [Named here] shows a name as already installed (on this computer or from a
provider), say so and plan no Box install unless a second copy is asked for.

A search, browse or plan answer can carry a `notice` (Steam and Heroic do). Tell
the person what it says before you install. Never promise that a certain game
runs. Signing in, buying and accepting terms are the person's own steps.

Android and Windows through Wine use per-user Boxes in Machines. App Center
can create a default Box during installation. Curated command-line tools run
in a Linux Box. Never install their packages on the host. A Box grant applies
to every program inside it. New default Ubuntu and Arch Boxes allow Display for all programs.
Named Boxes start without Display. Respect previously revoked grants. Check the task outcome and installed inventory before
reporting success. A task ID only confirms that work was accepted; read its
outcome with `TaskRunnerRpc.listTasks` and that `taskId`, not the whole history.

For Ubuntu or Arch packages, if discovery returns a setup plan, review it before creating the default Box in Machines and repeating the search. Review the dependency changes, download size and
destination. Stop named Boxes before changes. Default Boxes wait for active sessions to finish. Use the approved plan digest for that exact
operation. If the plan changes, review the new plan before retrying. An
unavailable compatibility feature is a reason to report the limitation.
Do not compensate by granting broader access.

System extensions add host capabilities. Use the supported extension and
update services for host changes, including rollback. Respect administrator
approval through Root1 and polkit. Never merge extension files manually,
overwrite immutable paths or invent an independent update URL.

See `caps app` for the installed operations, `docs show org.appmage.AppCenter/usage`
for software management and `docs show org.appmage.Machines/usage` for Box settings.
