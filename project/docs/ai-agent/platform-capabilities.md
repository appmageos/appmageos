---
title: AppMageOS Capability Router
description: Goal-oriented map of currently installed os-cfg categories and first-party applications.
guide: developer
version: 0.2.0
last_updated: 2026-12-12
maturity: preview
topic_id: agent.capabilities
token_budget: 1200
---

# AppMageOS capability router

Use `os-cfg system facts --json` first to observe the installed OS identity,
root profile and management boundaries. Then use `os-cfg commands --json` as
compact machine-readable installed-version operation truth, or `os-cfg -h`.
A category's own help is
authoritative for its exact interactive syntax.
For real hardware/subsystem operational availability, follow system facts'
`operationalAvailability` route to `PlatformRpc.getState`; CLI help and
installed source describe interfaces, not whether a device or service is
currently usable.
If root profile is `not-detected` or provisioning is `ambiguous`, do not
guess image mode from `ID_LIKE` or source files; inspect the reported mount
and marker observations. `discovery` routes to current app contracts, Actions,
Experience RPCs and live surfaces without claiming they are all usable.

| Goal | Discover with | Typical scope |
|---|---|---|
| OS identity, root and permissions | `os-cfg system facts --json` | actual mount/profile, immutable system model, user data and privilege path |
| Applications and providers | `os-cfg app -h` | browse, plan, install, update, remove, launch, repositories |
| Users and login | `os-cfg user -h`; `os-cfg autologin -h` | homed-backed users and login policy; root terminal only, never the Assistant's `os` tool |
| Optional OS capabilities | `os-cfg subsystem -h` | inspect/enable immutable subsystem extensions (root terminal; the Assistant uses `SubsystemRpc`) |
| Online accounts | `os-cfg accounts -h` | providers, authentication, services, defaults, health, agent-use grants |
| Contacts | `os-cfg contacts -h` | aggregate, search, inspect, edit, lists and reachable routes |
| Calendar | `os-cfg calendar -h` | calendars, events, availability, responses and synchronization |
| Chat | `os-cfg chat -h` | conversations, messages, providers and synchronization |
| Media | `os-cfg media -h` | what plays now in any app and its controls, library history, radio, playlists |
| Phone | `os-cfg voip -h` | accounts, calls, history and call control |
| Compute/VM/container work | `os-cfg machines -h` | environments, workloads, components, blueprints, images and operations |
| Project tasks and docs | `os-cfg projects capabilities --json` | file-backed workspaces, tasks, documents, milestones, non-executable procedures, activity and diagnostics |
| Reusable automation | `os-cfg automate capabilities --json` | typed actions, routines and schedules; capabilities report which planning/execution stages are actually available |
| Typed app automation | `os-cfg automate capabilities --json` | catalog discovery, exact Actions plans/execution; routine planning/execution remain unavailable |
| UI surfaces | `os-cfg ui -h` | list/wait/inspect or diagnostically evaluate registered WebViews |
| Typed backend runtime | `os-cfg rpc -h` | direct calls and event streams |
| Runtime memory | `os-cfg mem -h` | PSS snapshot, watch and comparison |

First-party applications include Settings, Files, App Center, Browser,
Terminal, Text Editor, Office, Media, Photos, Camera, Scanner, Print Queue,
Calculator, Draw, Mail, Calendar, Contacts, Chat, Phone, Machines, Task Manager,
Wallet, Installer, and the Assistant. Presence in source does not guarantee a
working runtime capability: inspect App Center/registry state and relevant
`os-cfg` help before acting.

## Selection rule

1. Prefer a category command designed for the goal.
2. If no category command exists, inspect discoverable RPC metadata when
   available or use a known documented RPC.
3. Use UI control only when the visual path or UI-only validation matters.
4. Use `ui eval` only for bounded diagnosis of a registered first-party
   surface. Never turn discovered DOM structure into a permanent contract.

After every mutation, query the owning category/service again. A transport
success alone does not prove the requested state changed.

## Focused OS maps

Load only the map relevant to the request:

- `agent.system`: immutable root, users, sessions, privilege and storage.
- `agent.desktop`: desktop surfaces, windows and first-party applications.
- `agent.data`: accounts, contacts, calendar, chat, media and phone.
- `agent.software`: applications, repositories and optional subsystems.
- `agent.machines`: environments, workloads and remote operation.

Use `os-cfg docs show <topic-id>`; each map labels incomplete coverage and
routes deeper source inspection without pretending planned features exist.
