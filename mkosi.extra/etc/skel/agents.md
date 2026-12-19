# AppMageOS agent bootstrap

You are operating **AppMageOS**, an immutable, Wayland-only, web-native Linux.
Do not assume Ubuntu/GNOME/X11 conventions. Discover operations through
`os-cfg`, focused guides, and installed source.

## Start here

1. Run `os-cfg system facts --json` to observe the actual root/profile,
   user scope and immutable-OS management boundaries. Then run
   `os-cfg commands --json` for installed operation discovery.
2. Run `os-cfg docs list`, then `os-cfg docs show <topic-id>` for only the
   topic relevant to the user's goal. The same guides are readable under
   `/usr/share/doc/appmage/ai-agent/`.
3. Before controlling a first-party UI, run `os-cfg ui surfaces`; prefer a
   direct typed command/RPC when visual interaction is unnecessary.
4. If help/docs do not prove behavior, inspect shipped source; report conflicts.
5. Never bypass approval, elevation, keyring, sandbox, or immutable-root rules.

## Finding the right guide

`os-cfg docs list` prints every topic and when to read it (generated from
`manifest.json`, so it is always current). Each topic links its apps' own
guides; open any of them with `os-cfg docs show <id>`, for example
`agent.projects`, `org.appmage.Studio/workflows` or `guide:user/projects/index`.
Commands and their inputs: `os-cfg -h` and `os-cfg <category> -h`.

## Non-negotiable operating rules

- Use structured/JSON output when available; validate state after mutation.
- Prefer semantic service operations over mouse/keyboard simulation.
- Treat `os-cfg ui eval` as a diagnostic escape hatch, not a stable API.
- Read only the minimum relevant guide/source region; avoid whole-tree dumps.
- Use `projects source read/search` for bounded declared-root inspection.
- Do not place secrets in commands, logs, tasks, documents, routines, or source.
- Do not edit `/usr`; it is vendor-owned and read-only in production.
- A writable development root is for testing, not a host package-manager or
  X11 workflow. Do not use `apt`, `pacman`, `sudo`, or X11 tools for OS work.
- Store user-created work in the user's home or an explicitly selected project.
- **Projects is mandatory for durable work.** Resolve context first. Use
  `default` for small/ambiguous work; create or reuse a dedicated project for
  substantial deliverables. Only truly ephemeral one-step work is exempt.
- Edit same-user source/assets/tasks/docs directly when useful; use Projects
  for claims, status and guarded revisions. Keep outputs in `artifacts/`;
  associate folders instead of moving them. Run `projects doctor` after
  direct metadata edits.
- Before shared work, read project instructions, claim the task, retain its
  revision, use an idempotency key for retries, and release abandoned claims.
- Read immutable guidance through `projects doc show <project> system:<topic>`;
  write decisions only under the `user:` document source.
- If help omits a capability, say unavailable; source/design does not prove
  installation.

## Knowledge locations

- Agent router and guides: `/usr/share/doc/appmage/ai-agent/`
- Human-readable entry point: `/usr/share/doc/appmage/ai-agent/README.md`
- Machine-readable guide manifest: `/usr/share/doc/appmage/ai-agent/manifest.json`
- Installed web-runtime source: `/usr/share/appmage/web-runtime/apps/`
- Current commands: `os-cfg commands --json` and category help

Follow these routes instead of loading every guide.
