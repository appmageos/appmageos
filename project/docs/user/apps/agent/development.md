---
title: Assistant development
description: Component-owned contracts, shared AI/voice boundaries and focused regression validation.
guide: developer
version: 0.2.0
last_updated: 2026-12-25
maturity: preview
---

<!-- Generated from subsystems/web-runtime/apps/agent/docs/development.md by just agent-catalogue. Edit that source, not this publication input. -->


Specification: `project/docs/architecture/specs/ai-agent-architecture.md`

# Ownership and tests

The app owns its root/layout, sidebar/composer/timeline, private highlighting
vendor, linked Markdown and tests. Component fields observe actual existing
state and bind the same human callbacks; do not create a second AI-only model,
Domain/Feature/CommandRegistry or description JSON. The literal filter table
drives both human options and the extracted input enum, without executing code.

AiAgentRpc, AI services, thread storage, tools, approvals, audio and native voice
transport remain shared infrastructure used by the avatar and background work.
The SDK's optional voice export references that same ServerVoiceClient. Shared
Markdown rendering stays shared; discovery does not eagerly load these vendors.
Do not stop a shared AI service or another voice owner merely because a window closes.

Dispose exact focus/socket/sidebar listeners and debounce work. Ignore late search,
vendor and transcription callbacks after disposal. Pending microphone permission
must stop its tracks rather than create a new recorder on a destroyed composer.
Cancellation does not roll back an already admitted tool or send.

Run `just test-app org.appmage.Agent` for package UI/lifecycle/ownership and
existing shared thread/AI/wake regressions. `just test-agent-live <instance> <uid>` uses an owned
empty-thread window and exact target, local filter binding, remount and cleanup.
It never submits a model prompt, grants tool approval or activates the microphone.
Provider/account/voice/tool execution and exhaustive release qualification remain
separate authorized tests.

## Reading a reply aloud

`ReadAloud.js` belongs to the window and reads one reply at a time: another reply takes over,
and closing the window stops it. The button under a reply and the command
`agent.read-aloud.stop` use the same object. A voice call is separate
(`agent.voice.interrupt`). The end of the sound comes from `audio-playback-ended`, never
from a timer.
