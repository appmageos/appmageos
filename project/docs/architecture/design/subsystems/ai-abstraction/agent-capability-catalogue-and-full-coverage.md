---
schemaVersion: 1
id: architecture/design/subsystems/ai-abstraction/agent-capability-catalogue-and-full-coverage
title: Agent capability catalogue and full coverage
description: "How the Assistant reaches everything a person can do in AppMageOS: one catalogue generated from the code (RPC methods, os-cfg commands, app commands), a build check so no metadata is missed, one checked way to run things, honest replies, and a coverage measure that proves 100%. Includes the core slice that proves it works before the rest is done."
guide: architecture
version: 0.2.0
created: 2026-12-04T20:42:45.094Z
updated: 2026-12-25T00:00:00.000Z
tags: [assistant, agents, catalogue, coverage, contracts]
links: [architecture/design/subsystems/ai-abstraction/voice-workers-and-shortcuts, architecture/design/subsystems/ai-abstraction/assistant-tool-engine, architecture/design/subsystems/web-runtime/app-spec]
last_updated: 2026-12-25
maturity: preview
---
# Agent capability catalogue and full coverage

**Status: plan agreed 2026-12-05; core slice in progress.**
It replaces the learned shortcuts in [Voice workers and shortcuts](voice-workers-and-shortcuts.md) §4.

## 1. Goal

**Everything a person can do in AppMageOS, the Assistant can do, and checks that it worked.**

- One list of everything it can do: the **catalogue**.
- The list is **generated from the code** on every build. Nobody writes it by hand.
- Each job appears **once**, in its best form.
- The Assistant picks from the list. It never guesses.

## 2. What 100% means

**Every control a person can use in our apps does one job, and that same job is in the catalogue.**
A test counts this per app. 100% is a number in a report, not a claim.

**Human-only on purpose (never automated):**
- typing passwords or secrets;
- approving admin (polkit) prompts;
- the login screen.

**Out of reach today (listed, not counted):**
- the inside of non-AppMage apps: GTK, Windows and Android apps;
- physical actions: plugging in hardware, the power button.

## 3. The three sources

| Source | What it is | Example | Already has | Gets added |
|---|---|---|---|---|
| **RPC method** | A backend function | `ThemeRpc.setThemeMode` | description, inputs (zod), risk (inferred) | `intents`, `check`, `example`, `agent: false` |
| **App command** | An action inside an app, declared in its code | Media `playback.open` | description, inputs, verify | `intents`, input `format` (e.g. `path`), risk |
| **os-cfg command** | A command for the terminal and the agent, often several RPCs in one | `os-cfg wallpaper change` | description, inputs, risk | `intents`, `check`; becomes **one set** with the agent's commands |

### 3.1 What a developer writes

Only what can't be worked out from the code:

```js
@rpcMethod({
  description: "Set the system color scheme (dark/light).",
  schema: z.object({ themeValue: z.enum(["dark", "light"]) }),
  intents: ["dark mode", "light mode", "make the screen darker"],
  check: "ThemeRpc.getThemeMode",
  example: { themeValue: "dark" },
})
```

The other fields, each only when needed:

| Field | Meaning |
|---|---|
| `verifies: true` | The method confirms its own result (returns `verified`). No read-back. |
| `evidence: "event"` | Nothing stays to read back: it sent, dialled, rebooted, navigated. Its result is the proof. |
| `evidence: "result"` | It produced something (a file, a job, an output). Its result says what. |
| `everyday: true` | An on-screen control, undone the same way (minimize, dark mode, pause). The Default profile runs it without asking, like volume. Only ever a local write. |
| `agent: false` | Not for agents: plumbing (surface hosts, preview mirrors), human-only gates (login, unlock, disk format, OAuth), or a toggle whose exact "set" form exists. |
| `risk: "read"` | Overrides a wrong guess from the name. |

App commands (`command({...})`) take the same `intents`, `evidence`, `everyday` and `agent` fields, and must declare `risk` (`read`, `local-write`, `outward`, `destructive` or `privileged`; the generator refuses a command without it, app-spec §11.3). `ComponentCapabilities` checks their form.

States that say what they hold (`private`, `returns`) become entries of their own, source `app-state`; the others are
counted in `coverage.statesNotListed` ([app specification](../web-runtime/app-spec.md) §11.3.3).

### 3.2 What the generator works out by itself

- **Risk** from the method's verb (`set` → local change). It is **privileged** when the code asks for root: `appmage-rootctl`, `Root1`, polkit or `verifyElevationToken`. Calls are followed one level into services. Today they aren't: `FirewallRpc.apply` asks for root inside `FirewallService` but is marked local change.
- **Check:** `setX` is paired with `getX` by name. Otherwise a read in the same class about the same thing (shared words in the name), whose required inputs the change also has, e.g. `deleteEvent` → `getEvent`. Its shared inputs (`checkInput`) are passed to it on read-back.
- **Evidence from the verb** when there is no check: `send`, `dial`, `reboot`, `play`, `open` … are events; `generate`, `export`, `create`, `install` … produce a result.
- **Reads by name:** a method named `get…`, `list…`, `search…`, `status…` is never treated as a change.
- **Self-checking:** an RPC whose body (or the service method it calls) returns `verified:` confirms itself.
- **The owning app**, from the file's location.
- **What an os-cfg command covers:** its code is read to see which RPCs it calls, and those RPCs are hidden from the agent.

### 3.2a Settings entries and declared risk

- **Settings keys** come from one schema, `system-ui-server/src/server/helpers/os-config/settings-schema.json`. Each group lists the keys a person changes (type, range, choices, intents) and the keys that are `internal` (changed only through their own action, e.g. the theme id). The generator emits one entry per key, `setting:<group>.<key>` (local change, everyday, verified). Running it calls `OSConfigurationRpc.setSetting {group, key, value}`, which refuses unknown keys, internal keys and bad values, saves one key and reads it back. The build fails when the schema and the defaults drift apart (a key in the defaults that the schema neither lists nor marks internal).
- **Declared risk for app commands:** a command may say `risk: "outward" | "destructive" | "privileged"` (e.g. clicking a button on a web page can send something). The catalogue takes the higher of this and the risk inferred from the name. `everyday` is only allowed with a local change.
- **Settings that a layout overrides:** the panel follows its layout preset, so a flat `panel.position` is ignored. Such things get their own action that changes what is drawn (`OSConfigurationRpc.setPanel`; it turns the current preset into a custom layout first), not a setting entry.

### 3.2b One action, one question

The same action can often be reached as an os command, an app command and an RPC method. All of them carry the same
risk and the same marks (`everyday`, `runsCode`, `sensitive`), so that the person is asked the same whichever way it is
reached. The generator follows each command to the RPC methods it ends in (`scripts/lib/same-action.mjs`) and fails when:

- a command is less strict than a method it reaches;
- a command ends in one change only, and that method is less strict than the command.

A difference that is right gets its reason where the command is defined, never in a list elsewhere:
`sameAction: { "ChatRpc.saveDraft": "Only puts the text in the box; the person sends it." }`. A reason for a method that no
longer differs fails too.

An os command's entry shows the highest of its own risk and that of the methods its spec names. A method that installs
software or trusts a source of it declares `risk: "outward"` or higher, and so asks in every profile.
A command that ends in one of the engine's tools has the class of the action it names (`manage_triggers` with
`list` is a read, with `create` it isn't), or of the tool's worst action when the code doesn't name one. The
classes stand in `TOOL_RISK` (`scripts/lib/agent-catalogue.mjs`); the build fails for a tool or an action that
is missing there.

### 3.2c A class that depends on the input

Some operations lose what the person had only with certain inputs: a copy that replaces a file, a tab closed without
saving. Their risk is the one of the ordinary case, and `loses` (on `@rpcMethod` and `command`) says with which inputs
something is lost:

| `loses` | Something is lost when |
|---|---|
| `{ onConflict: "replace" }` | the input has this value |
| `{ asCopy: false }` | the input is false or left out |
| `{ replaces: "filePath", createOnly: false }` | the file this input names is there and not empty, and the other inputs match |

Such a call counts as `destructive`: the person is asked in every profile. Writing a new file is not affected. An operation
whose old content can be brought back (an undo step, the Trash) has nothing to declare. The generator fails when an
operation takes `onConflict`, `replace`, `overwrite` or `discardChanges` and doesn't say when it loses something.

The question is about the file that is there when it is decided. Right before the call runs the file is looked at again:
when it changed, appeared or is another one, nothing is written and the person is asked again.

**An open document is held the same way.** A command that can lose or replace a document's unsaved work takes
`document: DOCUMENT_SCHEMA` (`{ tabId, name, version }`, from `@appmage/app-sdk`). The app's state gives it for every tab
with `documentReference(app, tab)`, the question shows it, and `requireDocument(app, document)` returns the tab when the
command runs: a document that was closed, renamed, edited or given another file since then is `STALE_TARGET` and nothing
is done. For a person's question an app calls `this.askAboutDocument(tab, ask)`: it returns the answer, or `null` when the
document changed meanwhile, and the person has been told. The shared "Save changes?" asks once more about work that was
changed while it was open; that second answer counts, so a file that keeps changing never holds a window. An app whose work is not in `tab.content` answers `documentMark(tab)` with a counter of its
edits. `tests/document-question.test.js` changes the tab, the text and the file while a question is open.
`scripts/check-losing-commands.mjs` (build, `just sync`) fails on a new app command that can discard or replace work and
takes no `document`. The commands from before this rule are in `scripts/losing-commands.json` with their reasons; that
list only gets shorter.

The Assistant's own `write_file` and `edit_file` follow the same rule, with one yes for a task and a folder: the project
the file belongs to (the nearest folder with `.git`) with its subfolders, else the files directly in its folder. The card
says so. Files directly in the home folder and hidden files are asked about one by one. What the Assistant wrote itself in
this task, and nobody changed since, needs no question. A rule the person made for a folder is a yes; the ones a built-in
profile ships are not. Claude Code and Codex go by the same rule, and by the same yes: one for a
task and a folder. Their task is one turn (longer only while a background job of the
Assistant runs in the same conversation); a question still open when the turn ends is taken back. They start only where the person's own rules allow changing files and running
commands.

The other way round, an operation that is `outward` can stay on this computer with some inputs. `localWhen` says with
which: `{ allowed: false }` (given as false), `{ muted: true }` (given as true) or `{ lan: "not on" }` (false or left out).
Such a call asks no question. The
generator accepts it only on an `outward` operation and only for yes/no inputs.

### 3.3 The existing automation action registry

`AutomationCatalogService` + `AutomationExecutionService` + `AutomationActionRegistry` sit behind today's `automate search`, `automate plan` and `automate run` (one definition for os-cfg and the Assistant's `os` tool; the Assistant's earlier `app search|describe|plan|run|list` merged into them).

**Useful as the engine:**
- versioned action identities;
- plans bound by digest, so an approval covers exactly the plan shown;
- adapters (service, semantic UI, os, accessibility);
- exact window targeting;
- execution history.

**Not useful as the list:** it holds only **5 hand-written actions** (`window.list`, `settings.wifi.set`, `terminal.new-tab`, `text-editor.save`, `asset.validate`). That is why `app run` almost never finds what the agent needs.

**Its purpose** is to let `os-cfg` (`os-cfg automate`) drive app automation. The agent uses the same engine, so a person scripting with `os-cfg` and the Assistant run the same actions the same way.

**Decision:** keep the engine and drop the hand-written list. `do` (§5.3) runs catalogue entries through the execution service's adapters, plan digests and history. The hand-written YAML actions and handlers are removed once their jobs are catalogue entries.

## 4. The build check: no metadata can be missed

`just agent-catalogue --check` runs in `scripts/build-os.sh` and in `just sync`. It fails when, for any visible entry:
- the description is missing or under 12 characters;
- the risk class is missing;
- a read is not written as one: `risk: "read"` always comes from the author (`@rpcMethod({ risk: "read" })`, a command's `risk`), because a read runs without asking. The verb in a name (`get`, `check`, `resolve`) never makes an operation a read, only something stricter;
- an operation marked as a read writes a file or a database in its own code or in the service method it calls (`writesIn` in `agent-risk.js`);
- a change has no way to show it worked: `verifies`, a `check`, or `evidence`;
- a control in an app's own screens calls an RPC method that does not exist (§6).

A new RPC, command or app command without these fails the build. Since 2026-12-05 every entry passes (1,952 entries; 760 visible changes, all checkable).

Not yet checked: a root call that isn't marked privileged, and two visible entries doing the same job.

### 4.1 One generator, one file

Since 2026-12-05 there is one generator and one output file. Before, two generators wrote two sets of files (the "contracts": `apps.json`, `cli.json`, `rpc.json`, `ui.json` and `manifest.json`, then this catalogue on top of them). They could disagree, and the Assistant had three ways to search (contract search, a second embedding index, and the catalogue). They were merged so nothing can diverge.

| What | Where |
| --- | --- |
| The one command | `just agent-catalogue` (writes); `just agent-catalogue --check` (writes nothing, fails on drift). Run by `scripts/build-os.sh` and `just sync`. |
| The generator | `scripts/generate-agent-catalogue.mjs` |
| Reading the code | `scripts/lib/agent-sources.mjs` (`extractAgentSources`): app packages, os-cfg commands, RPC decorators, app commands, UI primitives. It also writes the generated app package/backend projections and the published app docs. |
| Building entries | `scripts/lib/agent-catalogue.mjs` (inference rules, §3.2) |
| The output | `project/agent-contracts/generated/catalogue.json`, installed at `/usr/share/appmage/agent-contracts/catalogue.json` |
| Reading it in scripts and tests | `scripts/lib/agent-catalogue-sources.mjs` (`readAgentSources`, test helpers) |
| Reading it at runtime | `AgentCatalogue` (find, caps, do), `AgentInstalledDiscovery.readShard` (the facts below), `os-cfg contracts` |

The file has two parts:
- `entries`: what agents find and run (§5).
- `sources`: the facts read from the code, by kind: `cli` (os-cfg commands), `rpc` (RPC methods with schema, risk, owner apps), `apps` (apps with their commands, states and controls), `ui` (UI primitives and batches). Risk checks, the RPC routing check, app qualification, app sync and the coverage checks read these. Nothing reads a separate shard file any more.

Syncing one app (`just sync app <id>`) replaces that app's part of the installed file: its app record and UI, the RPCs and shell features from the files deployed, and the catalogue entries for them. Everything else keeps what is installed (`mergeScopedCatalogue` in `scripts/lib/scoped-agent-contracts.mjs`).

Removed: `scripts/generate-agent-contracts.mjs`, the `just agent-contracts` recipe, the five shard files and their digest manifest, the Assistant's `ContractRetriever` (the second, embedding-based index), `os_discover`'s `contract_search`, `contract_get`, `app_list` and `app_get`, the `contracts` command pack, and the per-turn ("turn") lookup mode (that setting now means "stored"). `os_discover` keeps facts, guides and live UI targets. `AiAgentRpc.searchOperations` now runs the catalogue search.

### 4.2 A new command arrives complete

Every command that is new since the last release, an app command or an os-cfg command, is
described in the app's guide, is found by at least one everyday request, has a test, and
stands in the changelog. `just agent-catalogue --check` compares with the last release and
fails with one line for each missing part, saying what to add and where. There is no list of
exceptions; a command that only a person may use says so in its own metadata and is hidden.

| Part | What the check looks at |
| --- | --- |
| Guide | The section named in the table exists, and one paragraph, list item or table row of it has two of the words that a person says for the command. Words scattered over the section don't count. The check can't judge whether the text is good. It describes the ability for people; commands and their inputs stay in the catalogue. |
| Everyday request | Each sentence in the table finds the command among the four entries the Assistant is shown. This also holds for commands of earlier releases that keep a row. Every command, new or released, is also found by each of its own example sentences (`intents`). |
| Test | A test names the command's id or its os-cfg words, or, in the app's own tests, runs the field it is declared in. The table itself doesn't count. |
| Changelog | The words given in the table stand in `CHANGELOG.md` above the last release: under `[Unreleased]`, or under the new number while a release is built. |

- The most ordinary requests ("shut down the computer", "make a folder") stand in
  `scripts/test/ordinary-requests.json` with the entry that does each. That entry must come
  first. A second list names what must never come first, for requests that ask for something
  smaller than an action that ends or takes away ("turn off the computer screen"). A request
  that found the wrong command gets a row in one of the two. Sentences that an installed app
  wrote itself never come before a command of ours that the request says, unless it names that app.
- The table is `scripts/test/new-commands.json`, one row for each command. It holds only
  what the code can't say: the sentences, the section and the changelog words.
- `project/agent-contracts/released-commands.json` lists the commands of the last release,
  written from its tag by `node scripts/generate-agent-catalogue.mjs --released <tag>`, right
  after the release ([release-engineering.md](../../../specs/release-engineering.md) §9).
  Where the tag is present, the check also compares the list with it.
- A renamed command counts as new.
- New words for one command can take a request away from its neighbour. Such requests, with the
  entry that must come first, stand in `tests/agent-catalogue-runtime.test.js`. An entry that
  deletes something, or needs an administrator, is the best fit only for a request that says so.
- Methods (RPCs) are not covered by the check: agents reach most of them through a command.
  Those that a person notices get a sentence in the same test.
- What the check can't judge is whether the section is good and the test strong. A reviewer does.

## 5. The catalogue

```json
{ "id": "os:theme", "kind": "direct",
  "description": "Switch the desktop and apps between light and dark mode",
  "args": { "mode": ["light", "dark"] }, "risk": "local-write",
  "check": "os:theme (read form)", "intents": ["dark mode", "light mode"] }
{ "id": "rpc:ThemeRpc.setThemeMode", "hidden": "covered by os:theme" }
{ "id": "app:settings.appearance.theme", "kind": "ui", "app": "org.appmage.Settings" }
```

### 5.1 The right thing for the right job

1. An **os-cfg command** first: it exists because it adds something.
2. An **app command** next, when the job happens inside an app.
3. A **raw RPC** last, only if nothing above covers the job.
4. **UI actions** only when the person wants to see it done ("show me how", "do it in Settings").

### 5.2 Finding

- Each entry is searched by **words**: rare words weigh more, and exact phrases, declared
  intents (everyday wording) and the app named get a bonus. Local, deterministic, no model.
- Every turn, the model gets the **best few entries** for what was said (`[May fit]`, at most 4,
  3 on voice, plus a guide), with their exact inputs.
- `find <words> [--kind <kind>]` searches on demand. It also lists **the person's own things**
  by name, with the id their commands take: VMs, projects and the tasks, documents and
  milestones in every project (with their project id), Studio videos,
  experiences, contacts. These come from the launcher's search (OmniSearch providers marked
  `ownThings`), not a second index. Results are capped at 5 short lines.
  Each provider keeps its names in memory and rebuilds them only on its owner's own change
  signal, never on a timer: Projects' change events (its folder watchers), Studio's and
  Machines' write counters, the Experience project's `experience.yaml` date. A search never
  asks the VM engines for live state; state comes from the Machines commands.
- Every turn, a message that names one of those things ("stop testvm") also carries a
  `[Named here]` line with its id (at most 2, 300 ms cap), so no lookup call is needed.
  `[Not searched yet]` names the sources that failed or were slower; `find` waits up to 2 seconds
  and reports them as `notSearched`. Until they have answered, a thing is not "not there".
- `caps` (§5.2a) lists a whole app or group.
- **Vectors are not built.** They would only help wording that shares no words with the
  right entry. Decide from corpus measurement (how often `find` or `[May fit]` misses); if
  needed, add them as a fallback for misses, embedded at generation time inside
  `catalogue.json`.

### 5.2b Agent docs

One short common topic per area (`project/docs/ai-agent/`, `manifest.json`) links the apps'
own guides; `docs show` opens a topic, an app guide (`org.appmage.Studio/workflows`) or a user
guide (`guide:user/projects/index`). The base prompt lists every topic from the installed
manifest each turn, so adding a topic edits no prompt. The docs check fails on a broken link
or a paragraph copied between a topic and an app or user guide. Rules: AGENTS.md
"Agent docs and finding things".

### 5.2a Everything for an app or a group, in one go

Cross-app work is why AppMageOS exists. Bigger tasks need the whole picture at once, not three hints.

- **`caps <app or group>`** returns, in one call, everything the catalogue holds for it:
  - its commands, app commands, RPC methods and UI controls, each with exact inputs, risk and how it is checked;
  - its guides.
- **Groups:**
  - an app (`files`, `org.appmage.Media`);
  - an RPC class (`DesktopWindowRpc`);
  - a command namespace (`calendar`);
  - an area word that matches any of them (`windows`, `media`).
- **Guides are searchable.** App guides (each app's `docs/`) and OS guides (`project/docs/user`, `developer`, `architecture`) are indexed by section with the catalogue. `find` returns matching guide sections next to capabilities, and `caps` includes the app's own guides.
- **Size:** the result is a compact table, one line per entry, sized for a model's context. Full details of one entry come from `caps <entry id>`.

### 5.3 Running: `do <entry> <inputs>`

1. Check the inputs; on an error, return the entry's help.
2. Check permission (by risk) and take the target lock.
3. If it's an app command, open the app and wait until it is ready.
4. Run it. A command's own steps run as one unit, stopping at the first failure.
5. Read back with `check`, and return what is actually there.

### 5.4 Honest replies

- The system records each turn: what changed and was confirmed, what failed, what waits for approval.
- The model sees that record with every result.
- A reply that claims more than the record shows is replaced by the system's own sentence.
- Every refusal is recorded. None is silent.

## 6. Coverage report

**What a person can do through the screens, an agent can do.** Everything an app's screen does reaches the backend through an RPC its code calls. The generator reads every `rpc("Class.method")` in the apps' client code (469 files) and checks each one against the catalogue (`coverage.ui` in `catalogue.json`):

| 2026-12-05 | RPCs |
|---|---|
| Called by app screens | 521 |
| Usable by agents | 433 |
| Covered by a command | 26 |
| The Assistant's own controls (blocked for agents) | 43 |
| `agent: false` (plumbing, human-only gates) | 19 |
| Called but missing | 0 |

The first scan found three screen controls calling RPCs that never existed: the Settings keyboard-layout picker, Office's "Reveal in Files", and the Media applet's "open Media". All three did nothing. They now call the real methods, and a missing method fails the build.

The table below counts all clickable controls, including those that only change the screen itself:

The generator gets a fourth input: **every control in our apps** and what it calls. This comes from reading the screen code, plus a live scan of open screens through `os-cfg ui`.

| App | Controls | Covered by an entry | Missing |
|---|---|---|---|
| Settings | 247 | … | … |

Where a job lives only in screen code (Settings builds the whole appearance file to change one key), it moves into a command that **the screen and the agent both use**.

Measured 2026-12-05:

| App | Clickable controls | App commands | RPCs it calls |
|---|---|---|---|
| Settings | 247 | 3 | 155 |
| Desktop shell | 137 | 63 | 103 |
| Media | 85 | 44 | 28 |
| Files | 28 | 25 | 31 |
| App Center | 29 | 16 | 14 |

## 7. Proving it works: the core slice first

Build the whole path for a small set of jobs. Measure it against today's Assistant on the same tasks. Only then do the rest.

### 7.1 The task corpus

`scripts/test/assistant-task-corpus.json`, run by `just assistant-task-corpus <instance> <uid>`.

Each case:
1. **Setup:** RPC calls that put the OS in a known start state.
2. **Say:** the request, through the real voice turn path.
3. **Check:** RPC reads of the real OS state afterwards.
4. **Cleanup:** restores what the case changed.

The runner also flags a **false claim**: a reply that says it was done while the check fails. Cases that need approval expect the Assistant to say so, not to do it.

Runner features: `keep` (snapshot and restore settings groups); setup kinds `settings` (patch), `tree` (files in a sandbox folder under `~/Documents/AppMageTest`), `remove` and `browse` (Browser on a local test site); checks `expect`, `find`, `changed: true` (differs from before the request), matchers (`key!`, `key>`, `key<`, `key~`), `replyFrom` (the reply must contain a live value; whole numbers may be said as words) and UI reads (`app.state.read`, `browser.page.read`).

**Only what changed runs.** `just assistant-task-corpus <instance> <uid> <corpus> <pin> @changed` runs a task when it is new, failed last time, or its fingerprint changed: the task, the model, the core Assistant files, and the catalogue entries it used last time with their source files (`scripts/test/assistant-corpus-select.py`). `@all` runs everything; an id prefix runs those tasks.

### 7.1.1 Each app's own requests

An app's live script runs its commands itself. That does not show that the Assistant finds them, or
that the person is asked. So each app keeps up to three requests in ordinary words in its
`tests/assistant-requests.json`: one that only reads (`answer`), one that changes something harmless
(`done`) and one that must ask first (`asks`). A kind an app can't have is named with its reason in
`without`.

`just assistant-app-requests <instance> <app|all>` types them to the Assistant on an instance
where somebody is signed in, each once, and prints one table row per app and the cost. It uses only
app commands and RPCs, so it runs on an installed release image too. It doesn't start while one of the
tested apps is open, because it closes them between requests. A request passes when:
- the step named in `command` ran, or was asked about;
- the state (`check`) or the answer (`reply`) is right;
- a harmless change asked nothing;
- for `asks`: a question came, the state was untouched while it was open, and still is after it was declined.

The question's look on the screen is shown by the Assistant app's own live script, not here.

**One request for every job.** `jobs` in the same file has ordinary words for each job of the app's
`qualification.json`, or a reason (`why`) for not asking it on a shared computer.
`just assistant-app-requests <instance> <app> - jobs` asks them (`jobs=<id>,<id>` only these).
`scripts/test/assistant-request-results.mjs` judges each from the steps that ran and the questions
that came, and keeps it as level 3 of `just app-status`: right, missed, not asked (done without the
question a person has to answer) or wrong (something else was changed). The last two are never
acceptable. `check` says besides which state has to be there afterwards, `also` which other steps do
the same job. `--again` judges a kept run once more without the Assistant.

A job may need an account, a machine or a video. Then the app brings
`tests/live/stand-in.live.mjs`: it makes them on this computer only (a mail server, a messenger, a
telephone exchange, test cameras), holds them while the requests run and removes them at the end. A
request's setup asks it for a situation with `{"standIn": "ring"}`.

### 7.2 The core slice

| Area | Jobs |
|---|---|
| Windows | minimize, maximize, restore, close, focus, side by side, show desktop |
| Apps | open, close, is it running, is it installed |
| Settings | light/dark mode, volume, brightness, do not disturb |
| Dock | pin, unpin |
| Workspaces | switch |
| Media | play a named video file in Media, pause |
| Admin | install or uninstall an app: asks for approval and says so |

### 7.3 Pass bars

Measured on the corpus:
- **95 %** of cases end in the checked state on the first try;
- **0** false claims;
- **3 s** median for single-step jobs;
- every case better than or equal to **today's baseline** on the same corpus (run first).

### 7.4 Order

1. **Corpus and baseline.** Write the core corpus and run it on today's Assistant. This gives the numbers to beat.
2. **Metadata and build check** for the RPCs, commands and app commands the slice uses.
3. **Generator → catalogue** (all sources; the check enforced on the slice first).
4. **`do`, read-back, the turn record and the claim check.**
5. **Search** (words, then vectors), replacing today's hints.
6. **Run the corpus** and compare with the baseline. If the bars aren't met, fix the core before going wider.

### 7.4.1 Speed: what the corpus measures and the one-call finish (2026-12-07)

- **doneMs** in `scripts/test/assistant-task-corpus.py` is what a person waits: the final reply, or
  the first read that saw a result landing later (polled every 0.25 s). It used to count a fixed 1 s
  sleep and the check's own os-cfg read (~1.2 s of the 3.66 s median). The harness's own os-cfg
  start-up (`harnessRpcMs`, ~0.16 s per call) is measured at the start of a run and not counted.
- **One-call finish** (`ai/tools/OneCallFinish.js`): when a turn's first model call made one local
  change that its method confirmed (verified or changed, no error, no-op, note or pending step), the
  request is one plain English request, and the claim check passes, the reply is built from the
  result ("Done, magnifier is on.") instead of a second model call (~0.8 s). Anything else goes back
  to the model. The turn trace marks these turns `oneCallFinish` and records `preMs` (setup before
  the first model call); `just assistant-turn-report` shows both and the cached share.
- **Prompt cache:** the system prompt and the os tool carry nothing per turn; per-turn notes ride on
  the last user message. With the explicit Gemini cache the voice first call is ~83% cached, close
  to its ceiling (the per-turn user message is the rest).

### 7.4.2 Run 131542 fixes: heard words, settings that wait, one of many (2026-12-07)

- **Ranking:** a word no entry has does not dilute the rest of the request (an address or a name to
  act on); a word of six letters or more that no entry has and is one letter from exactly one word
  entries have is read as that word (a vowel heard as a vowel wins a tie: "reeder" is "reader");
  a request whose only known word is a one-word intent ("screenshot") gets that intent's phrase
  bonus. A follow-up that is only how much ("bigger", "a bit more") is ranked with the request before it.
- **Settings:** `settings-schema.json` may give `valueLabels` (the words people use for an enum
  value, shown in the catalogue) and `requires` (a group key that must be on for the setting to
  show). `setSetting` then answers `pending` while that key is off, so the claim check holds "done".
- **Claim check:** a pending change is finished only by a later change that was confirmed (or of
  the same kind) and changed something; a shell command or an already-so change does not. A
  password filled while the person asked to sign in or up is pending until the form is sent.
- **Refused before running:** a `...All` RPC method when the request names one item of its kind
  ("the backup complete notification"); `setThreadModel` when the request is about background
  agents (use `setBackgroundModel`).
- **Catalogue:** an RPC schema written as a name (`schema: settingsPatch`) is shown as the
  expression that name is given in the same file. A refused command that runs one of the
  Assistant's own tools (`secrets fill`) offers no lookalike entries, so a call hands it over.
- **Windows:** `windowAction` also finds a window by words in its title ("report.md"), except to close it.
- **Windows, exact target (2026-12-12):** `windowAction` sends the `nativeIncarnation` of the
  window it found as `expectedIncarnation` with every native action, the same lock the dock uses
  (os-ui-controller.md, dock window actions). If that window was replaced in between, the shell
  refuses and `windowAction` returns `{ok: false, verified: false, code: "STALE_TARGET"}` without
  acting on any other window; the agent looks again. A window with no reported incarnation is
  acted on as before. Other errors still fail the call.

### 7.4.3 Runs 145323 and 153529 fixes: one-call finish, references, chains, undo scope (2026-12-07)

- **One-call finish** (`OneCallFinish.js`) answers only a request that stands on its own: nothing
  in it refers back ("that", "it", "the second one", "back", "same", "undo") and it is not a lasting
  choice ("always", "from now on", "whenever"). Its reply says what changed in the person's terms:
  a setting's own short label (no bracketed explanation) with a value they said, a level, a
  window's new state ("Calculator is maximized") or the place they named ("Files is on the left
  third"). It never says a bare "Done." (the next turn's "same for files" had nothing to go on).
- **References:** with nothing said before, a request whose only object is "it"/"that" ("close
  it", "set it to 20", "pin that") is refused as a change, and ending a call on it too: the model
  asks which. "Do that to the media player as well" after "close the calculator" may close.
- **Claim check:** each verb a reply claims (pinned, maximized, minimized, closed, muted, renamed,
  arranged, deleted) needs a change of that kind that worked in the turn (records carry `what`
  they did). A pending change (a filled password) is not let through by a question tacked on; only
  a reply that says what is left is. A setting saved while the one it needs is off must be said to
  take effect once that is on.
- **Settings that wait on another:** `setSetting` answers `waitsOn` and a note ("Saved. It takes
  effect once Magnifier is on"), not `pending`; turning that other setting on in the same turn is
  refused when the request named only the setting asked about and never said on, enable or too.
  "Even larger" on an ordered choice moves one step. A question ("is the magnifier on?") is
  answered from a read, not by opening an app.
- **Voice chains:** a request of several parts gets a call per part plus one (at most 6), instead of
  two; `controls set` takes a number for its text value; `ui:arrange` parses as `ui arrange`, which
  is the Assistant's own window beside an app (two apps side by side: `tileWindows`); `ui act`
  takes an app id string as its target.
- **Undo scope:** settings history records the conversation that made a change; the Assistant's
  "undo that" (no id) walks back only its own conversation's changes and otherwise says there is
  nothing to undo. `rememberWindowPlace` answers `previous` and `undo` (forget or the old place).
- **Thread model:** a conversation on the default model is judged by the model the default resolves
  to, so "think harder" saves high; a level the model does not offer saves the highest it offers
  below it, with a note saying so.

### 7.4.4 Run 160108 fixes: parts, lasting choices, best fits left unrun, made-up ids (2026-12-07)

Run 160108 (test laptop, the failures of 145323/153529 plus 40 regression cases, 85/103, 9 false claims;
one-call finish was still on, `be97ccf8` turned it off after) and its turn trace:

- **Ranking:** two heard words that make one catalogue word are joined ("short cuts", and by sound
  "key bored" → keyboard). A part of a request with no verb takes the verb before it ("pin it to the
  dock and the start menu"). "Silence" is "mute" (so "mute my notifications" is Do Not Disturb).
  Several named apps, each given a side, are one layout: what tiles several apps leads. A lasting
  request ("from now on", "whenever it opens") is led by an entry whose description keeps the choice
  (remember, always, default) when it also fits the request without those words, and nothing is
  marked the one best fit; a request for now ranks such entries lower. A request naming a file
  ranks the actions that take one; "open it" after a file was read or previewed ranks with that file.
- **Claim check:** each verb the request asks for (pin, unpin, maximize, minimize, mute, side by
  side, rename) needs a change of that kind, and a lasting request needs a change that keeps it, or
  the reply must say what is not done. It also runs on the last allowed call (one more call to
  correct it), and on every goodbye: a goodbye that claims again after its check ends the call
  without the claim.
- **Best fit left unrun:** with a clear best fit in the turn's hints that never ran and no change
  that worked, a question answered without its best-fit read, or a request answered with only reads
  (or nothing, e.g. "press Print Screen"), gets one more call to run it. Not when the reply asks back.
- **Hand-over:** after a command this profile cannot run says "hand it over", other changes in the
  turn are refused; reads and the hand-over run.
- **`ui arrange`** is refused unless the request is about the Assistant's own window; the refusal
  names `tileWindows`.
- **Made-up ids:** `do` resolves an id ending in a setting's `group.key`
  (`rpc:SettingRpc.accessibility.magnifierMode`) to that setting, and a method of a class that does
  not exist, found in exactly one class (`rpc:SettingsRpc.setSetting`), to that method. `controls set`
  takes "sound 40" as the volume, "up"/"down" as ±10 and mute/unmute words.
- **Undo and "same":** a result's `previous`/`from`/`undo` survive the 300-character summary; the
  last-results line and the undo note say the value before ("cancel that change" is an undo). "Same
  thing with X" gets a line with the last change's exact call; a leading "right," is a reply word.
- **Catalogue text:** `triggerShortcut` lists the screenshot toolbar; `openFile` says it opens a
  file in its app; `files read` no longer claims "open my file"; the AI allowance carries
  `percentUsed` and `left`.
- **Latency (p90 5.4 s):** model calls are ~0.97 s each, so a turn's time is its number of calls.
  Of the 12 slowest turns, 8 lost a call to a refused first try (made-up ids, `controls set`
  values, `ui arrange`); the fixes above remove those. The rest are 3-part chains (4-5 calls):
  the next cut is letting one model response carry several tool calls (the Gemini adapter already
  returns them; the loop runs only the first).

### 7.5 After the core passes

1. The build check across **all** RPCs, commands and app commands; fix each one the check flags.
2. The coverage report (§6), then close the gaps app by app, Settings first, until each is at 100%.
3. Grow the corpus with real sessions; it runs on every change to the agent.
4. Workers for long work, and skills for complex jobs ([Voice workers and shortcuts](voice-workers-and-shortcuts.md) §3, reduced).
