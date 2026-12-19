---
title: Removing a Machine
description: Unlinking and de-provisioning machines from the fleet.
guide: user
version: 0.1.0
last_updated: 2026-12-17
maturity: preview
---

# Removing a Machine

Unlinking and de-provisioning machines from the fleet.



## Reporting a lost or stolen computer

If a computer is lost or stolen, an account admin opens it in your AppMage
Account and chooses **Report Lost** from its menu, then confirms. Right away,
whether the computer is on or not:

- it can no longer use your account: its sign-ins, its mesh node (its
  keys are revoked), its remote logins and any open remote session end,
  and so does its access to your fleet's shared secrets. If one of these
  can't finish right away, the page says so and it is retried automatically;
- it can't join any AppMage Account again;
- if it ever comes online, it locks every session and every home folder, and
  only the account admins are told when it happened.
  Nothing else (no address or location) is recorded.

The person's files stay encrypted when the computer was installed with
**Encrypt this computer**: the whole drive, every home folder included, is
encrypted. A portable USB install, or a computer installed without
encryption, is not.

If you get the computer back, choose **Mark Found**. Nothing is restored: the
computer leaves the account, and you join it again from the computer. If some
revocations haven't finished yet, Mark Found waits: try it again a little later.

## Unlinking a Machine

To remove an enrolled machine from your fleet, select the machine card in your AppMage Account → click **De-provision Machine**. Its mesh node is revoked and its fleet sync permissions end.

