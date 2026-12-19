---
schemaVersion: 1
id: architecture/specs/appmage-cloud-ai
title: AppMage Cloud AI
description: AI through the person's AppMage Account, using the portal's pooled gateway (the router). Covers model ids, chat, voice, prompt caching, routing defaults, refusals and usage.
guide: architecture
version: 0.2.0
created: 2026-12-07T00:00:00.000Z
updated: 2026-12-07T00:00:00.000Z
tags: [ai, account, billing]
links: []
last_updated: 2026-12-07
maturity: planned
---
# AppMage Cloud AI

When an AppMage Account with the `ai` scope is signed in (Settings › Online Accounts), the OS gets one more AI account: **AppMage Cloud**, "the router". It needs no API key. Each call is signed with the account's access token, and the portal's AI gateway checks the plan and the pooled allowance, then calls the model. The gateway contract is documented with the portal.

Every AI call of a signed-in machine can go through it: chat, background agents, and voice (Deepgram listening and speech). Later the same router serves our own models.

## Model ids

Router models are `appmage-` + the upstream name, so the person sees them apart from their own key:

| Id | What | Shown as |
| --- | --- | --- |
| `appmage-haiku` | Claude Haiku 5.5, the only chat model offered for now | AppMage Cloud · haiku |
| `appmage-nova-3` | Deepgram Nova-3 listening (AiPoolStt, minutes) | AppMage Cloud · nova-3 |
| `appmage-aura-2` | Deepgram Aura-2 speech, any aura-2 voice (AiPoolTts, 1k characters) | AppMage Cloud · aura-2 |

The portal answers the retired ids (`appmage-basic`, `appmage-gemini-*`, `gemini-3.5-flash-lite`, `gemini-4-hydrogen`) with Haiku, so a machine on older code keeps working. The direct `gemini` provider's models are unchanged.

## Pieces

| Piece | File | What it does |
| --- | --- | --- |
| Provider | `system-ui-server/src/server/ai/providers/AppMageCloudProvider.js` | Extends `GeminiProvider`: the same Gemini-shaped request (tools, function calls, thinking level), sent to `<portal>/public/ai/v1/gemini/models/<model>:<action>` with `Authorization: Bearer <access token>`. No key in the URL. Voice methods go to `AppMageCloudVoice`. |
| Voice | `system-ui-server/src/server/ai/providers/AppMageCloudVoice.js` | `DeepgramProvider` at `<portal>/public/ai/v1/deepgram/{listen,speak}`, signed with the account instead of a Deepgram key. `appmage-nova-3` → `nova-3`; speech uses the chosen Deepgram voice (default `aura-2-thalia-en`). |
| Backend | `system-ui-server/src/server/ai/AppMageCloudBackend.js` | A backend descriptor (`id: appmage-cloud`), present only while the account is signed in. Chat models first (cheapest first), then voice models; voice adds `stt`, `stt-realtime`, `tts`, `tts-streaming`. `cloud` carries the plan, models with weights, and the pools. |
| Routing | `AIBackendManager.resolveBackend()` | In auto routing the router is the default for every activity it can do (see below). |
| Background | `BackgroundModel.chooseBackgroundModel()` | While the background setting is the shipped default, sub-agents run on the router when the plan has `appmage-<default model>` (Pro: `appmage-gemini-4-hydrogen`). When it doesn't (Free), a direct account with the default model keeps the work; with none, the plan's strongest router model runs it. |
| Registration | `AIInferenceService._initializeAppMageCloud()` | Registers the provider as a key-less local provider, and the backend through `AIBackendManager.registerBackendSource()`. |
| Usage | `AppMageAccountService.aiUsage()` | `GET <portal>/public/ai/v1/usage`, cached for a minute and cleared when the account changes. `status()` includes it as `ai`. Beside it, `SubscriptionRpc.getAiUsage` (`account` scope) gives this period's usage per person, reduced by `personUsage()` to `ai.usage`: `me` (units, share of the pool, by model, listening minutes, spoken characters), and for the account admin `people` and `mostUsed`. `null` when the portal can't say. |
| Catalog | `models.config.js` | Provider `appmage-cloud` (paced at 20 a minute, like the gateway) and the models above. Thinking levels follow Gemini's rules (`ModelProfiles.js`). |
| Settings | `AiAgentSettingsPanel._renderAppMageCloud()` | Plan, units used of the month's allowance, the person's own usage and share of the pool, usage per person for the admin (`_renderCloudUsage()`), the plan's models with their weights, and listening/speech usage. |
| Pickers | `ModelChoices.js`, `OsModelPicker.js` | Models grouped by account ("AppMage Cloud (email)") with thinking levels and notes; see "Model pickers" below. |

The portal URL comes only from `AppMageAccountService.portalUrl()`, which uses `OSSupernet.getPortalUrl()`.

## The router is the default

Once the machine is signed in with the `ai` scope, AppMage Cloud is the default for chat, background agents and voice.

- **Auto routing** (`routing.<activity>.mode: "auto"` with no model named, the shipped setting): `resolveBackend()` picks AppMage Cloud whenever it is healthy and can do the activity, before the default AI account. Chat gets the plan's cheapest model (`appmage-basic` on Free), listening `appmage-nova-3`, speech `appmage-aura-2`.
- **An explicit choice wins**: a fixed route chosen in Settings › AI (`mode: "fixed"`), a conversation's own account (thread pin; the test corpus pins its threads, so it is unaffected), a model named for the activity, the voice providers saved in Settings (`sttRealtimeProvider`, `ttsStreamingProvider`), or a background model other than the shipped default.
- **Failover**: when the router is out of allowance (402) or busy (503 `PROVIDER_UNAVAILABLE`), it is marked unavailable and auto routing moves to the person's own accounts, as before.
- Signed out, or without the `ai` scope: nothing changes; the backend is not listed.

The person's own choice always wins over these defaults. A background model picked in Settings or named through `AiAgentRpc.setBackgroundModel` is saved with `chosen: true` (and, from the picker, the account's `backendId`), so even the shipped default model picked on purpose stays on that account; `BackgroundModel.isShippedDefault()` only matches the untouched default. A route picked in Settings is `mode: "fixed"` on that account's backend id, with its thinking level (`routing.<activity>.thinkingLevel`, used by a conversation without its own level while it runs on that route's model).

## Model pickers

Every surface that chooses a model uses one component, `OsModelPicker` (`system-ui-server/src/client/components/OsModelPicker.js`, exported as `@appmage/app-sdk/model-picker`): the Assistant's per-conversation picker (`AgentModelBar`, writes `AiAgentRpc.setThreadModel`) and every model in Settings › AI (`AiAgentSettingsPanel`, writes `routing`, `backgroundModel`, `autoReviewer` and the image/video fields through `saveAgentSettings`). The picker only shows and reports a choice; the caller writes it where the OS already reads it.

Its content comes from `ModelChoices.modelChoiceGroups()` through `AiAgentRpc.getThreadModelOptions` (the thread) and `AiAgentRpc.listModelChoices({ activity })` (Settings): one group per account, labelled by `accountOf()` (AppMage Cloud with the active login's email and "This computer's account" / "Personal only", from `AppMageAccountService.aiUsage().account`; an Online Accounts AI account by its own label; on-device engines as "On this computer"). AppMage Cloud lists only its plan's models. Each model carries its catalog name, a short note (fast/strong, the plan's pool weight) and the thinking levels `ModelProfiles` gives it. Both RPCs also return `auto`: what a choice-less conversation or an Auto route resolves to now (`resolveBackend({ ignoreRouting: true })` for Settings).

## Transport

Chat and tool calls are HTTPS streaming (SSE) to the portal. Bun's `fetch` keeps the TLS connection alive and reuses it, and `AppMageCloudProvider` opens it early (`fetch.preconnect`) when the provider is first set up. The portal's own calls to Google reuse Node's keep-alive pool. Measured overhead of the gateway code itself: none above noise.

Voice is two WebSockets bridged by the portal (`DeepgramProxy`): the portal opens Deepgram while the machine's handshake completes and holds the first audio frames until Deepgram is open.

## Prompt caching

The gateway passes `systemInstruction`, `tools` and `contents` through unchanged, so Gemini's implicit cache sees the same prefix as a direct call. Cached input (`usageMetadata.cachedContentTokenCount`) is billed at the model's cache rate (10% on 3.5 Flash-Lite, 5% on Gemini 4 Hydrogen), the way Google bills it.

Measured through the router on Gemini 4 Hydrogen (2026-12-07, default VM, background agents): a later call of the same conversation is served from cache up to the previous request's length minus 2,049 tokens (Gemini 4 bills a trailing 2,050-token window at the full rate), so a background turn's calls after the first are cached as far as they can be. A first call of a new conversation was served from another conversation's cache only when the whole request was identical: 0 of 9 sub-agents whose requests shared the same ~6.1k-token opening (system prompt, tool, notes) but differed in the task or the minute of the time stamp, also with a fixed first message in front of the task. Lengthening or reordering the shared opening therefore does not raise `firstCallCachedShare` on Gemini 4; it only adds input tokens. Google documents implicit caching as opportunistic, with eviction by capacity and request routing, and no explicit caches on Gemini 4 or the Interactions API.

Explicit caches (`cachedContents`) can be made through the router too, scoped per account: a cache name made by one account is "not found" for every other. The OS does not use explicit caches through the router yet (`GeminiProvider.explicitCacheEnabled` is false for AppMage Cloud). To turn them on: `explicitCacheModel()` must accept a leading `appmage-`, and the cache create must be signed with the account token (pass a `GeminiPromptCache` with a signing `fetchImpl` as `this.promptCache`).

## Refusals

| Gateway answer | What the provider does | Failover |
| --- | --- | --- |
| 401 | Refreshes the access token once (`refreshAccessToken()`) and retries. A second 401 says to add the account again in Online Accounts. | Not billing. |
| 402 `POOL_EMPTY` | Shows "AppMage Cloud: Your Free plan's AI allowance is used up for this month. Upgrade or add credit." with `status: 402`. | Billing: the account is marked out of credit for 15 minutes, and the turn moves to the next working account. |
| 403 `MODEL_NOT_IN_PLAN` | Shows "AppMage Cloud: appmage-gemini-4-hydrogen isn't in your Free plan. Upgrade your plan to use it." with `models` set to the plan's models. | Not billing. The turn fails with that message. Routing rarely gets here, because the backend only lists the plan's models. |
| 429 (gateway pacing, or Gemini's own throttle passed through) | `GeminiProvider`'s rate-limit path: pause the pacer for `Retry-After` and retry once. The spend-cap throttle ("…or wait before retrying") stays temporary. | Not billing. |
| Voice: upgrade refused (401/402/403/429) or closed with 4402 | The live transcription or speech stream errors or closes; the voice engine's usual reconnect/error path applies. | Not billing. |

Stream errors keep `status` and `code` on the `{type: "error"}` event. A failed call is never charged. Every charge records the member (userId) who made it; the pool stays per subscription.

The access token never appears in a URL, a log or an error message (tested).

## Not built yet

- Music, sound effects and image through the gateway: the provider refuses these.
- Plan upgrades: payment through Razorpay is the next step.
