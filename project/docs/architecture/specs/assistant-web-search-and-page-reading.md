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
last_updated: 2026-12-23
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
| `web_fetch` | `mode: "text"` (default): a page as Markdown (main/article content, absolute links, scripts/nav/footers dropped) or a PDF as text, at most 40,000 characters. `mode: "download"`: saves the file into `~/Assistant/Downloads` and returns its path | read, or **outward**: see "Who wrote the address" |

### Who wrote the address

A fetch is a read only for an address the person gave or the Assistant found. An address the
Assistant wrote itself is an outward action: a card in Assisted, the reviewer in Auto, refused in
Locked. Server-side fetches of a supplied address go through the vetted fetcher, which never reaches
this machine or its local network. A web app the person adds may be on their network; one they installed
from this machine is asked for its scope at its own origin only. A redirect is judged like a first address.

Any part of an address can carry words, so its form says nothing; its origin does
(`ai/permissions/Destinations.js`). Opening one is a plain read when it is:

- written by the person in this conversation (text they paste counts as theirs), or in the instruction of a
  wake-up they approved, which is stored beside the wake-up's message;
- a result of a web search in this conversation;
- a link on a page read in this conversation, while nothing of the person's own has been read in it;
- written by the Assistant before the conversation has read anything from outside. What the service puts
  beside a message counts as read (earlier conversations, window titles, names of the person's things),
  except its own fixed lines, a window of ours titled only with its app's name or "New Tab" in any interface
  language, and earlier replies of a conversation that had read nothing (each stored reply says so). Every
  tool result counts too, whatever its length, unless its operation declares `returns: "own"` (app-spec
  §11.3.1): opening an app or changing a setting answers only in our own words;
- on this machine (a page being developed), for the Browser.

Additions, to keep everyday requests free of questions:

- the search, article and map pages of a few large sites (Google, YouTube, Wikipedia, Bing,
  DuckDuckGo, OpenStreetMap, MDN), without features that jump on to another site;
- the front page of a site the person named ("open GitHub"): the name directly before its ending, where
  the two-part endings are a written list (`ai/permissions/PublicHosts.js`). One usual part may stand before
  it: `www`, `web`, `m`, `mail`, `docs`, `news`;
- a site named without its address ("open my bank") is searched for first, and the result opened.

`tests/everyday-requests.test.js` holds a table of common first and second requests with the answer per mode.

Typing into a page follows the same idea, because the page can read a field at once. It is an
ordinary change on a site the person named, or had open in front of them when they wrote. On any
other page it is outward (`AddressTrail.fillingElsewhere`), and a saved "always allow" doesn't
cover it. Passwords, payment details, one-time codes and the choice of a file are never typed by
the Assistant.

The rule covers every way to open an address: `web_fetch`, `os-cfg web fetch`, the Browser's tab
commands, each RPC or app command input declared as a destination, and every other address in an input not
declared `none` (app-spec §11.3.1). A sub-agent has what its conversation was given and has read, brought up
to date with every message to it. Programs in the sandbox never open an address of their
own making through `os-cfg`. The profile's `url` rules (allow/ask/deny) answer first; an allow rule for
a command or tool doesn't answer for an address.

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

- Loopback, private, link-local and similar addresses, in every spelling (`addressKind` in
  `helpers/vetted-fetch.js`, one classifier for the web tools, the sandbox proxy and app backends), are
  refused unless the profile lists that **exact** host.
- A name is looked up once, and the connection goes to the address that was checked. Every redirect hop
  starts again.
- `scripts/check-server-fetches.mjs` fails on a new server-side fetch of a supplied address that does
  not use the vetted fetcher.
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
