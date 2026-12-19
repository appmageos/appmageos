---
title: Experience Center
description: How agents open, list and close interactive 3D experiences, and build a new one step by step.
guide: developer
version: 0.2.1
last_updated: 2026-12-11
maturity: preview
topic_id: agent.experiences
token_budget: 650
---

# Experience Center

Experiences are interactive 3D scenes (solar system, human anatomy, space
flight, a detective comic, …) in the person's own Experience project, made
from the factory template on first use. What is included and how a person
asks for them: `docs show guide:user/experiences/index`.

- "Show me the solar system": `ExperienceRuntimeRpc.listEntryPoints`, pick
  the entry point whose title matches, then `createSession` with its
  `entrypoint`. Without `project`, both use the person's default project.
- One experience runs at a time; opening another replaces it. "Which is running": `listSessions`.
  "Close it": `destroySession` with that session's id.
- Closing an experience is an action, never `voice end`.
- A session is open when its status is READY; ERROR carries the reason.
  `sendRequest` and `destroySession` without `sessionId` act on the running one.

## Using the running experience's own controls

"Show me the heart", "spread the organs out", "fly to Jupiter": the
experience already has these controls. Use them at once, never by editing
code or starting a background agent. They are the
`ctx.registerCapability("<name>", …)` lines of
`<project>/src/entrypoints/<entrypoint>.js`: search that one file for
`registerCapability` (one line each, with its arguments; ids such as
`heart` or `jupiter` are keys in the same file), do not read all of it.
Call each with `sendRequest`
`runtime.invoke {method: "<name>", args: [...]}`; the result says what
changed.

Switching ("now take me to the solar system"): just `createSession` the new
one; it replaces the running one. No `destroySession` first.

## Changing the running experience

Only for what its controls cannot do. "Add X to this", "make the heart
glow": change the experience on screen,
not another project. Its code is `<project>/src/entrypoints/<entrypoint>.js`
(from `listSessions`; per-frame behaviour in `src/systems/`). Edit it, then
`sendRequest` `runtime.reloadModule {moduleId: "entrypoints/<entrypoint>"}`:
it re-mounts in place, keeps its state, and rolls back if the edit throws.
No new project and no deploy.

## Building a new experience

A new experience is a project. Never say it is ready before the deploy
says `deployed: true`.

1. `CreationRpc.start {kind: "experience", id, name, request}` gives the
   project and its `creation/` folder. Add `category` to `creation.json`
   (`object-centric`, `control-heavy`, `immersive` or `presentation`).
2. `ExperienceRuntimeRpc.ensureDefaultProject` gives the experience
   project. Read its `AGENT.md`: "Default workflow", "Entrypoints" and the
   closest of its "Example projects".
3. Write `creation/entrypoint.js` starting from that example, not from a
   blank file.
4. `CreationRpc.check {project}` opens it on its own and confirms it draws
   frames; an error carries the reason. Fix and check again.
5. `CreationRpc.deploy {project}` reviews it, asks the person, and adds the
   entry point. Then `createSession` with that `entrypoint`, and check what
   it shows with `sendRequest` `runtime.listEntities`.

Sharing or packaging an experience: `docs show agent.create`.

Every Experience command and its inputs: `caps ExperienceRuntimeRpc`.
