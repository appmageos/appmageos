---
title: Phone usage and safety
description: Inspect lines, navigate panels and verify shared call state without guessing.
guide: user
version: 0.2.0
last_updated: 2026-12-14
maturity: preview
---

<!-- Generated from subsystems/web-runtime/apps/phone/docs/usage.md by just agent-catalogue. Edit that source, not this publication input. -->


# Usage and safety

Launch `org.appmage.Phone` through the normal registry. It reuses its singleton;
tel/SIP startup targets prefill the dialpad and do not grant call authorization.
Use `phone.view.select` for internal panel selection and `phone.state` for bounded
UI context. Generated contracts supply exact schemas; Markdown does not duplicate them.

Inspect exact SIP account IDs, registration state and service-scoped default
before choosing a line. The title bar shows the current view as its title and
the calling account as a menu (label and registration state); each row runs
`phone.account.select`, which makes that account the default line. Use typed VoIP operations for the authorized destination
or incoming call ID, then read back that canonical call's state. Hold/resume,
mute, transfer and agent attachment must target that same call, never a guessed
foreground call. Registration failures and media failures remain distinct.

## When the Assistant is on a call

The Assistant's first words on a call it speaks on say it is your AI assistant
and that the call is transcribed. **Take over** gives you the call at once: what
it was saying stops, and nothing is reported until the call really ends, when
one summary reaches the conversation that asked for the call. If it needs you,
a notification asks you to take the call (*Take call* / *End call*) or answers a
question (tap an answer, or *Take over*); without an answer it takes a message
or declines politely. Its transcripts and outcomes stay on this computer for 30
days and go when you clear call history.

When you ask the Assistant to make calls, it first asks what it needs to know,
then shows **one card for the whole set of calls**: each number, what the call
is for, what it may agree to and the details about you it may say. Nothing is
dialled until you approve, also in Auto mode. The calls run one after another;
a busy line or no answer is tried again as the card says, without asking again.
After each call the conversation shows an outcome card: whether it was done,
the facts it got (a time, a reference), what it agreed for you, what it kept off
the call, and buttons for what to do next (they only fill the message box; you
send them). A summary follows at the end.

While a call runs, it is listed with the conversation's background agents. A
question it has for you appears there too: answer in the conversation or from
the notification, and the answer goes back to the call. Stopping it there ends
the call.

On a call it listens first: a person hears who it is; a phone menu is answered
with the keypad, and a person who comes on after a menu or hold music hears who
it is before anything else. On voicemail it leaves one message after the tone,
or hangs up if you said so. A menu that keeps repeating ends the call. It never
says a one-time code, card or ID number, a password, or a detail about you that
the card did not list; if it tries, that part is left out and you are told.

On every line, the Assistant never dials emergency numbers, short
codes or premium numbers, calls abroad only when the line allows it, calls only
between 08:00 and 21:00 where the number is, and stops at the line's per-call
and daily minute limits (10 and 60 minutes unless the line sets others). You can still dial any number yourself.

Account-backed/external call and audible media qualification require real SIP
fixtures and explicit authorization; local panel tests do not prove them.

[Overview](../phone.md) · [Development](development.md)
