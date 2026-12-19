---
title: Phone development and tests
description: Package ownership, shared call routing and component capability lifecycle.
guide: developer
version: 0.2.0
last_updated: 2026-10-14
maturity: preview
---

<!-- Generated from subsystems/web-runtime/apps/phone/docs/development.md by just agent-catalogue. Edit that source, not this publication input. -->


# Development and tests

The app owns layout/root, UI/DTMF helpers, Markdown and human/semantic tests.
No private backend is copied from the shared VoIP/accounts/contacts engines.
Component fields use the shared SDK executor; human view navigation invokes the
same field, with real rendered selection verification. State reveals bounded
context, not arbitrary component internals or whole private histories.

Preserve backend event epoch/sequence checks and active-call duration scheduling.
Destroy must remove the exact socket/key handlers, both timers and the owned
DTMF AudioContext. Do not shut down the shared call daemon when closing Phone.

`just test-app org.appmage.Phone` runs app UI/lifecycle and shared identity/ownership
regressions. `just test-phone-live <instance> <uid>` owns a new local window,
refuses existing Phone windows/calls, verifies all panels and human parity,
stale-target rejection and native/UI cleanup. It never dials or alters accounts.
Real SIP/media qualification is separate.

Assistant calls are tested without the phone network against a scripted party on
the same machine: `just voip-sim-party --list` shows the personas (receptionist, phone
menu, voicemail, hold queue, recording, a caller who asks for secrets), and
`just voip-sim-party --instance <name> <persona>` runs one in the instance and
prints the address to call, then a JSON log of what it heard (keypad digits, the
Assistant's turns) when the call ends. Reserve the instance for testing first.

[Overview](../phone.md) · [Usage](usage.md)
