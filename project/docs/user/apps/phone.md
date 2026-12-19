---
title: Phone
description: Dialer panels and shared SIP calling capabilities for humans and agents.
guide: user
version: 0.2.0
last_updated: 2026-10-14
maturity: preview
---

<!-- Generated from subsystems/web-runtime/apps/phone/docs/index.md by just agent-catalogue. Edit that source, not this publication input. -->


# Phone

Phone (Dialer) displays registered calling lines, dialpad, recents, contacts,
favorites and voicemail. These are internal panels, not URL subroutes.
The package owns its UI; VoIP, accounts, contacts and permissions remain shared.

Agents should discover the owning Voip/Account RPC first, select an exact live
Phone instance for panel work, and inspect the same call ID after a call operation.
Admission is not proof the remote party answered or audio works. Confirm external
targets/DTMF/transfer authorization, and avoid logging private contact/history data.
Agent media ownership has separate permission gates; RPC discovery grants none.

[Usage and safety](phone/usage.md) · [Development and tests](phone/development.md)
