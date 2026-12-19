---
title: Accounts, Personal Data, and Communications
description: Account ownership, contacts, calendar, chat, mail, media, phone, permissions, and privacy routing.
guide: developer
version: 0.2.0
last_updated: 2026-12-13
maturity: preview
topic_id: agent.data
token_budget: 1200
---

# Accounts, personal data, and communications

Online Accounts is the ownership boundary for provider authentication,
services, health, defaults, assignments, and agent-use grants. Start with
`accounts schema|providers|list|status|health` (the same in `os` and
`os-cfg`). Adding an account (`accounts add`, `accounts provision`) and
turning the Assistant's own access on or off (`accounts agent-use
enable|disable`) are the person's, in Settings > Online Accounts or a
terminal: the Assistant opens Settings and says so. Never request raw tokens
or store credentials in projects, tasks, routines, prompts, or logs.
Accounts the person makes on websites are `agent.web-accounts`.

The person's own AppMage Account (store, AI allowance, cloud storage, reaching
this computer from anywhere) is the first card in Online Accounts (`account`,
the same in `os` and `os-cfg`). `account status` says whether they are signed in, their plan and computer seats, and
whether this computer is joined. `account sign-in` only opens the portal's
sign-in in the browser: the person signs in (or signs up) and presses Allow
there themselves, and leaving "join this computer" ticked joins it with no
joining key. When this computer's browser can't be used, `account
sign-in-elsewhere` returns a short code and an address for the person's phone
or another computer (Settings shows it as a QR); read them out and let the
person approve there. Never fill in that page or press Allow for them.
Joining is the computer's, signing in the person's: signed out, the computer
stays joined. `account state` answers "joined to which account, signed in or
out, portal locked?" without asking the portal; say its summary. `account
release` leaves the account signed in or out, but needs an administrator's
approval in Settings, never yours: tell the person to press **Leave the
account** in AppMage Account or Portal Connection. For people:
`docs show guide:user/apps/settings/panels/appmage-account`.

The person's phone and browsers on the account (MageLink) are `device`:
`device status` says whether a phone is connected, online or when last seen,
battery when its app reports it, what it can do now and what it cannot do yet
(clipboard, files, texts, contacts, location, camera, ringing it), and what
happened to the last items sent. `device send` shows a message on it and
`device ask` (the Assistant's only) asks a question there; the answer comes back to the conversation.
Both go only to the person's own devices, and the result says whether a device
was really reached: say what it says. With no phone connected, say so and how
to connect one (the MageLink app, same account). Approvals and the Assistant's
other messages reach the phone when `device` is in their channel order
(`rpc:AiAgentRpc.setNotifySettings`).

Sync across the person's computers is
`account sync-status|sync|sync-now|sync-install-apps|other-tabs`. Never ask
for, show or type the recovery code; allowing a device, joining a synced
Wi-Fi network and starting over are the person's own. Files don't go through
sync. Guide: `docs show guide:user/apps/settings/panels/sync-safety`.

Domain routing:

- `contacts`: aggregate/search/get, favorites, routes, create/delete, sources,
  and synchronization.
- `calendar`: calendars/events, today/upcoming/search/get, create/update/delete,
  responses, and synchronization. Times are local, as the person says them
  ("Friday at one" is that date at 13:00); a time is never made up.
  "Remind me tomorrow at nine to …" is `calendar remind`: a notification on
  this desktop at that time, no phone needed. A timer in minutes is
  `agent triggers create`.
- The weather is `do rpc:WeatherRpc.forecast` (when: weekend, today, a day),
  not a web search; say the days it gives.
- `chat`: conversations, message history/search/send, and resynchronization.
  To message a person by name ("tell Priya …"), `contacts message`: it finds
  the contact and picks their open chat, else email, else a new chat on a
  connected messenger, and asks before it sends.
- `media`: status, library scan, radio, and playlists; `media play` starts
  music (a playlist, a library song, or radio for a mood) where `media resume`
  only continues a paused player; inspect RPC/Actions for operations not
  present in category help.
- `voip`: accounts, history, `voip calls` (ids of current calls), then
  `voip answer|reject|hangup|hold|resume|dtmf|transfer <callId>`. `voip dial`
  places a call the person talks on; `voip call` (one) and `voip plan` (several,
  in order) are the Assistant's own calls, each with a brief; ask for missing
  details first. One card per plan. It never dials emergency,
  premium or (unless allowed) international numbers, nor outside the callee's
  hours: say the refusal's reason. Its outcome arrives when the call ends.
  `voip reply <callId> <answer>` answers its mid-call question.

Reading within an already authorized user scope may be automatic. Creating,
editing, sending, calling, deleting, provider authentication, or changing
defaults is a side effect and must use current permission policy plus the
owning service's authorization. Communication intent must be explicit; draft
or plan before external transmission when the user has not already approved
the exact operation.

Results may contain private content. Return only what answers the request,
redact secrets, and avoid copying unrelated records into durable agent context.

## Research placeholders

Mail currently lacks a top-level `os-cfg mail` category in the installed
command inventory even though application/RPC source exists. Provider-specific
limits, offline conflict behavior, retention, and complete communication Action
coverage require focused guides and tests. Treat these as unavailable unless
current discovery proves otherwise.
