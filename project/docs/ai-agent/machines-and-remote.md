---
title: Machines, Workloads, and Remote Operation
description: Environments, workloads, blueprints, images, operations, consoles, and remote-session safety boundaries.
guide: developer
version: 0.2.0
last_updated: 2026-12-25
maturity: preview
topic_id: agent.machines
token_budget: 1100
---

# Machines, workloads, and remote operation

The `machines` commands (the same in `os` and `os-cfg`) group environments, workloads, components, blueprints,
images, and operations. Discover each subgroup's commands and schemas before
creating or mutating infrastructure. IDs, host identity, capabilities and
operation state are authoritative; display labels are not stable identifiers.

A Box is a per-user Machines component for applications. Use the Box controls for its lifecycle and App Center for its installations. Check the task outcome before reporting success. Never fall back to a host install. See the Machines usage guide for project access and Android ownership.

Separate concepts:

- environment: execution location/capacity;
- workload: VM/container/application workload and lifecycle;
- component: reusable infrastructure unit;
- blueprint: declarative composition;
- image: boot/runtime source and provenance;
- operation: asynchronous state change with progress and terminal outcome.
- network: `machines network isolate` makes an Incus bridge whose guests reach only the internet's web, DNS
  and STUN/TURN ports, never the LAN, mesh, host or each other. It needs an administrator, and the site's
  public address (`--site`, or `--site none`). `network status` says why a network is not isolated.

Boxes, Android and VMs don't reach services on this computer. When one needs that, an administrator opens the port or
allows that kind in Settings, Firewall; say that a port opened there is open to the network too.

VMs and system containers share one storage area: `machines storage show` before a large download, `storage grow`
when it is full. It never gets smaller, so the person decides.

This computer's own limits come from its profile: `MachinePolicyRpc.getRestrictions` gives its lease (when it
ends and whether it is wiped, as in a trial) and every feature turned off with the words to say. A refused action
answers with those same words; repeat them, don't retry or work around them.

Plan destructive, billable, externally visible, or capacity-changing work and
confirm the exact target. Follow operation status to a terminal verified state;
request acceptance does not mean provisioning succeeded. `stillRunning` in an answer means the work goes on: don't
start it again, read its end with `machines operation inspect <operationId>`.
`unknown` there is no success: look at the machine itself.

Remote desktop/private/shadow/VM streaming is a presentation and input path,
not an authority bypass. Session ownership, focus, resolution, audio/microphone,
timeouts and VM lifecycle remain independently controlled. Do not infer remote
machine health from one rendered frame.

## Driving the Machines window

Use the window's verified commands and its state and inventory reads (discover them from the generated app contract) rather than clicks.
Resolve exact ids first; destructive commands need `confirm:true` after the user approves, and an environment must be
empty before deletion. Each result is verified by the owning service; provisioning and image pulls are verified only as
accepted, so read the component's health or the operation afterwards. Logs can hold private data: summarize them. Quotas
are stored intent, not enforced. Terminal input needs confirmation and an open terminal and never returns output. Graphical
console controls are not agent-controlled.

## Lost computers

Only an account admin reports a computer lost, in AppMage Link; there is no `os`
command. A lost computer's link state is `lost` and it locks itself; don't
rejoin it. People: `docs show guide:user/magelink/removing-a-machine`.

## The AppMage mesh

The private network between this account's computers is its own topic: `docs show agent.mesh`.

## Where the detail is

- Using the Machines window, and its safety rules: `docs show org.appmage.Machines/usage`.
- How Machines is built: `docs show org.appmage.Machines/development`.
- Every Machines command and its inputs: `caps machines` or `os-cfg machines -h`.

## Research placeholders

Provider-specific provisioning, fleet enrollment, remote Action transport,
network topology, streaming diagnostics, quotas/costs, and recovery require
larger verified guides. Until those exist, use subgroup discovery and shipped
Machines service/RPC source, and ask before external provisioning or teardown.
