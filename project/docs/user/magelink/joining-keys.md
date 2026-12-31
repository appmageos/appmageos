---
title: Add computers without signing in
description: Joining keys, an account admin's way to add servers, cloud VMs and many computers at once.
guide: user
version: 0.3.0
last_updated: 2026-12-13
maturity: preview
---

# Add computers without signing in

Most computers join your AppMage Account when someone signs in on them, in
**Settings › Online Accounts**. A joining key is for computers where nobody
signs in: servers, cloud VMs, and setting up many computers at once.

Only account admins make keys. A computer's Settings has no place to type one.

## Making a key

In AppMage Link, open **AppMage Account › Add computers without signing in** and
choose **Generate Key**:

- **Expires in (days)** and **Reusable / Multi-use Key**.
- **Remote login to machines joined with this key**: whether the account
  admin may sign in to these computers remotely, and which members. Each
  member chosen here is added to their access profile for every computer
  joined with the key (see [Users & Access Control](users-and-access.md)).

The key is shown once. A computer joined with it just joins your account.
The list shows each key's status and expiry,
and lets you revoke or delete it.

## Using a key

On the computer, an administrator gives the key to `os-cfg`, which reads it
from standard input so it never appears in the command line or shell history.
Joining asks for an administrator's approval first:

```bash
# 1. Get an approval; the administrator's password also goes through standard input.
printf '{"appId":"user-session-server","scopes":["account.machine"],"reason":"Join with a key","password":"%s"}' "$PASSWORD" | \
  os-cfg rpc call OSElevationRpc.requestElevation --params-stdin
# 2. Join, with the approval token from step 1.
printf '{"joiningKey":"%s"}' "$KEY" | \
  os-cfg rpc call SupernetRpc.attachWithKey --params-stdin --elevation-token "$TOKEN"
```

For cloud VMs, the same key goes in the VM's cloud-init. See
[Installation and cloud-init](../../architecture/design/subsystems/provisioning/installation-and-cloud-init.md).
