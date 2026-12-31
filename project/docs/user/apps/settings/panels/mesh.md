---
title: Mesh Settings
description: The private network between your account's computers - its state, this computer's mesh name and addresses, the peers it reaches, and turning it on, off or leaving it.
guide: user
version: 0.3.0
last_updated: 2026-12-18
maturity: preview
---

<!-- Generated from subsystems/web-runtime/apps/settings/docs/panels/mesh.md by just agent-catalogue. Edit that source, not this publication input. -->


# Mesh Settings

The mesh is the private network between the computers of your AppMage Account.
Each computer reaches only what the account's policy allows.

## Open Mesh Settings

Open **Settings → Network → Mesh**, or click the **Mesh** tile in Quick Settings.
The tile appears once this computer has joined an account and the mesh is running.

## What it shows

- **State**: Connected, Connecting, Degraded (running on the last map it received
  while the portal can't be reached), Off, or Removed from the mesh.
- **Name** and **Addresses**: this computer's mesh name and its mesh IPv4 and IPv6 addresses.
- **Peers online**: how many of the account's other computers it reaches now, out of all it may reach.
- **Policy version**: the version of the account's policy this computer applied.
- **Peers**: each computer it may reach, and whether traffic goes **Direct** or **Relayed**.

## Private network

Under the mesh, the **Private network** row shows this computer's link to your AppMage Account; click it to open it.
Links to the old **AppMage Account (Supernet)** page, and the **Private network** row on
[AppMage Account](appmage-account.md), open this page.

- **Link to your account**: Connected, or why the portal can't be reached and when this computer tries again.
  **Try again** tries now; without internet it reconnects by itself when the internet is back.
- **Remote access**: Enabled when the account may open remote sessions on this computer and the link is up.
- **Details**: this computer's machine ID, the account's subscription and the portal address. **Refresh** checks again.

Leaving the account is **Leave the account** on the [AppMage Account](appmage-account.md) page.
There is no place to type a joining key. Keys are an account admin's tool for servers and cloud VMs, used with
`os-cfg` or cloud-init (AppMage Link guide *Add computers without signing in*).

## Turning it on or off, and leaving

These are administrator actions. Unlock Settings first (the lock in the header);
locked, the buttons are disabled and show **Unlock**.

- **Turn off** removes the mesh interface and its firewall rules on this computer.
  **Turn on** brings them back.
- **Leave the mesh** wipes this computer's mesh keys after you confirm. The other
  computers stop reaching it at once, and it joins again by itself with new keys,
  keeping its name and addresses.

If an administrator of the account removes this computer from the mesh, it shows
**Removed from the mesh** until that administrator lets it join again.
