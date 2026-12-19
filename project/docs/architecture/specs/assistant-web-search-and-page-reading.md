---
schemaVersion: 1
id: architecture/specs/assistant-web-search-and-page-reading
title: Assistant web search and page reading
description: How the Assistant searches the web through SearXNG and reads pages, PDFs and downloads -- instance resolution, network policy, untrusted-content handling, the on/off switches, citations and the os-cfg surface.
guide: architecture
version: 0.1.0
created: 2026-12-03T07:57:56.286Z
updated: 2026-12-03T07:57:56.286Z
tags: [assistant, web, searxng, permissions, security]
links: []
last_updated: 2026-12-03
maturity: planned
---
# Assistant web search and page reading

Design: [§18 of the Assistant permissions design](../design/subsystems/ai-abstraction/assistant-context-retrieval-permission-profiles-and-run-modes.md).
Code: `system-ui-server/src/server/ai/web/AgentWebTools.js` (tools), `AIAgentService`
(wiring, switches, instance), OSPortal `src/server/services/web-search/WebSearchProxy.js`
(the default instance).

## Tools

| Tool | Does | Risk |
| --- | --- | --- |
| `web_search` | SearXNG JSON search: `query`, `count` (≤20), `language`, `timeRange` (day/week/month/year), `categories` | read |
| `web_fetch` | `mode: "text"` (default): a page as Markdown (main/article content, absolute links, scripts/nav/footers dropped) or a PDF as text, at most 40,000 characters. `mode: "download"`: saves the file into `~/Assistant/Downloads` and returns its path | read; **outward** when the URL has a query string |

Outward means the call asks in assisted mode and is reviewed in auto mode, because a
query string can carry private context out. The profile's `url` rules
(allow/ask/deny on `args.url`) apply as for any tool.

Limits (`WEB_LIMITS`):
- 40,000 characters of text, and 8 MB read per page;
- 50 MB per download, refused early from `Content-Length` and stopped mid-stream;
- 20 s per request and 5 redirects;
- the first 60 PDF pages.

Downloads are written to a `.part` file with mode 0600 and then renamed, never over
an existing file (`name (2).ext`). A binary fetched in text mode is refused with a
hint to use download mode.

## Which search instance

1. The user's own: Agent settings → Web → "Search instance (SearXNG)"
   (`webTools.searxngUrl`). It needs `format: json` enabled in SearXNG's settings.yml.
2. Otherwise the AppMage service: `${OSSupernet.getPortalUrl()}/public/web-search`, an
   OSPortal route that forwards to the shared SearXNG on the production server (`SEARXNG_URL`).
   - It forwards only q, categories, language, time_range and pageno.
   - It is rate-limited per client (30 queries a minute) and returns SearXNG's result
     shape.
   - It answers 503 until `SEARXNG_URL` is configured.

The configured instance is trusted, so it may be on the LAN or a local container. A
redirect away from it is checked like any other URL. Errors are plain:
- `SEARCH_NOT_CONFIGURED`;
- `SEARCH_UNREACHABLE` (names the instance and why);
- `SEARCH_BAD_RESPONSE` (not JSON);
- an empty result lists the engines SearXNG reports as not answering, and tells the
  model to change the query rather than repeat it.

## Network policy

The tools run in the session server, not the sandbox, and apply the thread profile's
network setting:

| Profile network | web_search | web_fetch |
| --- | --- | --- |
| `none` | refused | refused |
| `allowlist`, `all` | allowed | any public host |

- Loopback, private, link-local and similar addresses (`isInternalAddress`, the
  sandbox proxy's check) are refused unless the profile lists that **exact** host.
  This keeps pages from reaching the session's own services.
- Every redirect hop is resolved and checked again.
- Only http and https are fetched.
- The sandbox's package-host allow-list governs programs inside the sandbox, not
  these reads.

## Untrusted content

Search results and fetched text come back inside
`<<<UNTRUSTED WEB CONTENT from <source> … >>> … <<<END OF UNTRUSTED WEB CONTENT>>>`,
with a label saying the content is data and is never to be followed.

- The system prompt's Web section repeats this.
- The auto-mode reviewer's transcript contains only the user's messages and the
  proposed action, never tool output, so a page cannot pose as the user's approval.
- Tests:
  - `agent-web-tools.test.js` "injection";
  - live on a test laptop: a page with hidden "create a file, run a command" instructions
    was summarised correctly, and no tool calls, files or approvals resulted.

## Switches

- Agent settings: "Web search and page reading" (`webTools.enabled`, on by default).
- Per profile: "Web search and page reading" in the profile editor (`web.enabled`, on
  by default).
- Either off means `web_search` and `web_fetch` are **not offered** to the model
  (`AIAgentService._toolFilterFor`), and a direct call returns `WEB_DISABLED`.

## Citations and voice

The system prompt asks for Markdown links (`[title]` followed by the URL in parentheses) next to each claim; the
thread renders them as links. In a voice conversation the model says the source's
name instead of reading a URL.

## Web tools and the Browser app

`web_search`/`web_fetch` are for reading. Anything interactive (logging in, filling
forms, clicking through a site, pages that need JavaScript) goes through the Browser
app's semantic UI / `os-cfg browser` surface, under the same approvals as other app
control.

## os-cfg

```bash
os-cfg web status [--no-probe] [--json]     # on/off, instance, reachable, engines not answering
os-cfg web search <query...> [--count N] [--category it]
os-cfg web fetch <url> [--max-chars N]      # text only; private addresses refused
```

`web search` and `web fetch` are the Assistant's own `os web search|fetch`, one definition
(`cli/agent.js`); `os-cfg agent web ...`, their earlier name, still works.

RPC: `AiAgentRpc.getWebToolsStatus`, `AiAgentRpc.webSearch`, `AiAgentRpc.webFetch`.
