---
title: App Center — automation and agent control
description: What an AI agent or automation can do in App Center, what always needs your approval, and what stays human-only.
guide: user
category: apps
version: 0.1.0
last_updated: 2026-12-15
maturity: preview
---

# App Center — automation and agent control

For browsing, installing and updating software yourself, see the [App Center guide](../app-center/index.md). This page describes what an agent can do with the same window and what it cannot.

Everything below uses the same operations as the buttons, tabs, search box, filters, repository form and container controls, so an agent gets exactly the result you would.

| Capability | Command | How it is confirmed |
| --- | --- | --- |
| Switch Discover / Manage | `appcenter.view.set` | The active tab, the page title and a finished catalog load. |
| Search the current view | `appcenter.search.set` | The search box and the reloaded list (Discover and Manage keep separate search text). |
| Filter by type, format, category | `appcenter.filter.set` | The selects and the reloaded list. Only values the window offers are accepted. |
| Refresh | `appcenter.refresh` | The provider state having been replaced. |
| Open / close an application's details | `appcenter.details.open`, `appcenter.details.close` | The dialog being shown and the service answering for the same application. |
| Open the repositories dialog | `appcenter.repositories.open` | The dialog being shown. |
| Open an installed application | `appcenter.app.launch` | A window for the application appearing. |
| Hide / unhide an application | `appcenter.app.hidden.set` | The reloaded record. |
| Install, uninstall or update | `appcenter.app.change` | **Admission only**: the task is listed by the task service. Completion is read from `appcenter.tasks` and the installed list. |
| Cancel a change that waits or downloads | `appcenter.task.cancel` | The task list says it is cancelled. |
| Update everything | `appcenter.updates.install` | Admission of each started task. The answer also names what needs a review, administrator mode or another try. |
| Add / remove a repository | `appcenter.repository.add`, `appcenter.repository.remove` | The service's repository list. |
| Apply a content extension | `appcenter.content.apply` | Not independently confirmable; the result says so. |
| Start / stop a container, read its log | `appcenter.container.control`, `appcenter.container.logs` | The container record is re-read; logs are bounded to 30000 characters. |
| Open a running container's own command line | `appcenter.container.cli` | Terminal opening a tab; the result says so. |
| Read | `appcenter.state`, `appcenter.catalog`, `appcenter.tasks`, `appcenter.repositories` | Bounded; the default state contains no catalog text. |

Android and Windows apps use Boxes. Manage their runtime and sharing settings in Machines. App Center can create the default Box during the first installation.

## What always needs you

- **Anything that changes the system** (install, remove, update, repository changes, applying content, starting or stopping a container) is refused unless the agent passes `confirm: true`, which it should only do after you approve.
- **Optional host extensions** also need the **administrator unlock** in App Center. An agent can never unlock it: the command fails with `ELEVATION_REQUIRED` until you have unlocked it yourself.
- Repository addresses must be `http`, `https` or a local `file:` address (empty or `localhost` host, an absolute path without `.`/`..` parts, no query, no credentials).

## Human-only

The administrator lock/unlock button, copying a container's address, opening a container's web page or command line, the Website link, and the Featured carousel arrows are deliberately not agent commands.

## Limits

- Installing a package, container or subsystem and updating are **not exercised live** on the test machine; only the host tests and the refusal paths cover them. A synthetic widget content extension served from a loopback catalog covers the install and remove commands themselves.
- A completed install task stays in the task history after a test; it cannot be deleted by the test.
- `appcenter.app.change` returns once the task is admitted. A failed installation is visible later in `appcenter.tasks`.
