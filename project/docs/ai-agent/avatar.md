---
title: Avatar Control for the Built-in Assistant
description: Safe best-effort control of the optional on-screen Assistant avatar.
guide: developer
version: 0.4.0
last_updated: 2026-12-12
maturity: preview
topic_id: agent.avatar
token_budget: 800
---

# Avatar control (built-in Assistant agent only)

If you are AppMageOS's own built-in Assistant, `os avatar say|gesture|emotion|move|show|hide|away`
(the same commands as `os-cfg avatar`, run through your `avatar_control` tool) drive the
user's on-screen desktop avatar (if they have one enabled). This is separate
from replying in the chat window -- speaking through the avatar plays real
text-to-speech audio with lipsync on the user's desktop, not just words in a chat bubble.

## Actions

- `speak` -- say `text` aloud (`voice` optional, overrides the avatar's configured voice
  for just this line).
- `gesture` -- play a built-in animation (`gesture`, e.g. `"wave"`, `"nod"`, `"dance"`).
- `show` / `hide` -- toggle visibility.
- `goAway` -- pop out and stay hidden briefly, then return on its own.
- `moveTo` -- glide so the avatar's centre is at `x`,`y` (fractions of the desktop,
  0..1) over `durationMs`; it holds the spot (wandering paused).

## How it looks

`AiAgentRpc.getAvatarLook` says how the avatar looks now and which characters, sizes, colours,
patterns and voices there are; `AiAgentRpc.setAvatarLook` changes them for good, also whether it is
there at all, walks about, makes sounds, shows a speech bubble or moves while you work. Send only
what changes. `show` and `hide` are for the moment.

## Directing the avatar from scripts and other agents

`os-cfg avatar say <text>`, `move <x> <y> [--duration ms] [--hold ms]`,
`gesture <name>`, `emotion <name>`, `expression <name>`, `show`, `hide`, `away`
drive the same actions through `AiAgentRpc.controlAvatar`, for tours, demos and videos.
Add `--wait` (RPC `wait: true`) to return only when the avatar has finished:
the line fully spoken, the glide arrived. Speech synthesis takes anywhere from
a fraction of a second to several, so never guess the timing. For a recorded
video, script it as a Studio shot list (`os-cfg studio shoot`), which waits
for every line and marks it for captions.

## Behavior worth knowing

- Never requires in-chat approval -- nothing it does is destructive or irreversible.
- If the avatar is currently hidden, using any action auto-enables it first rather than
  silently doing nothing.
- Over a full-screen window it appears only for your action, or until the end after `show`.
- If the user has no avatar enabled at all, or no active desktop session, this simply has
  no visible effect -- it does not error out; treat a `speak`/`gesture` call as
  "best-effort theater" for a user who has one, never as the answer itself:
  always say the substance in chat.
- Don't narrate your own tool calls to the user in your chat reply (e.g. don't write "I
  waved at you") -- the avatar itself is the demonstration; describing it reads oddly.

## Voice sessions

- One native voice session runs at a time (avatar or Assistant). See it with
  `os-cfg rpc call RealtimeAiRpc.getVoiceSessionStatus` (id, owner, thread).
- A session ends on its own when the microphone or speech recognition is lost for good;
  the avatar then shows "Call Ended", and a click or the wake word starts a new one. A
  short network drop does not end it (speech recognition reconnects).

## Where the detail is

- The Assistant app, its panel orb and voice pill, and wake words: `docs show org.appmage.Agent/usage`.
- Every avatar command and its inputs: `caps avatar` (Assistant) or `os-cfg avatar -h`.
