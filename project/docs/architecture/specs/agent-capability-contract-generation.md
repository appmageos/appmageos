---
title: Agent Capability Contract Generation
description: Superseded. Agent capabilities are generated into one file, the agent catalogue, by one command (just agent-catalogue).
guide: architecture
version: 0.4.0
maturity: implemented
last_updated: 2026-12-23
---

# Agent capability contract generation (superseded)

Since 2026-12-05 there is one generator and one file. The old
`just agent-contracts` command, its five shard files (`apps.json`, `cli.json`,
`rpc.json`, `ui.json`, `manifest.json`) and the contract search built on them
are gone.

- Command: `just agent-catalogue` (write) and `just agent-catalogue --check`
  (no writes; fails on drift). The OS build and `just sync` run the check.
- File: `project/agent-contracts/generated/catalogue.json`, installed at
  `/usr/share/appmage/agent-contracts/catalogue.json`. Its `sources` hold the
  facts read from the code (os-cfg commands, RPC methods, apps, UI primitives);
  its `entries` are what agents find and run.
- The rules still hold: capabilities are read from source, never by running
  app code; output is deterministic; unknowns stay explicit; guides' semantic
  command examples must name real commands (`just check-agent-docs`).
- An RPC method that only observes says so itself: `@rpcMethod({ risk: "read" })`.
  Generation fails on one whose name merely looks like a read, and on one marked
  as a read whose code writes a file or a database.

The design, the inference rules and the build check are in
[Agent capability catalogue and full coverage](../design/subsystems/ai-abstraction/agent-capability-catalogue-and-full-coverage.md) (§3–§4.1).
