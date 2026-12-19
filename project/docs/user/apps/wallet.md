---
title: Wallet
description: Manage keyring databases and credentials with explicit human approval.
guide: user
version: 0.2.0
last_updated: 2026-10-14
maturity: preview
---

<!-- Generated from subsystems/web-runtime/apps/wallet/docs/index.md by just agent-catalogue. Edit that source, not this publication input. -->


# Wallet

Wallet manages keyring databases and their stored credentials. Secret-bearing
work remains in human prompts; semantic discovery exposes bounded, redacted
state rather than credential values.

- [Usage and privacy](wallet/usage.md)
- [Development and tests](wallet/development.md)

Discover `org.appmage.Wallet`, launch it and resolve the exact ready window.
Read its database selection and lock state before acting. Read the approval
request state after requesting a human-only operation: a displayed prompt
does not mean the requested operation completed.
