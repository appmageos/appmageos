---
title: Assistant workflows and safety
description: Exact threads, explicit tool decisions and independent runtime verification.
guide: user
version: 0.3.0
last_updated: 2026-12-25
maturity: preview
---

<!-- Generated from subsystems/web-runtime/apps/agent/docs/usage.md by just agent-catalogue. Edit that source, not this publication input. -->


# Workflows

## Converse in a thread

Use an exact thread ID through the typed Assistant RPC. Read the same history
and active-turn status until a reply, pending approval, stop, failure or limit
outcome is observed. A submitted prompt is not a completed reply. Conversation,
approval and tool-call IDs are dynamic user data, not static routes or list indices.

A long conversation opens on its newest messages; older ones load as you scroll
up (`AiAgentRpc.getHistoryPage`, 60 at a time, each message carrying its stored
`seq`). Compacting a conversation only shortens what the model is given; every
message you and the Assistant wrote stays in the history.

A reply shows its work in the order it happened: what the Assistant said, then a
folded group of the steps it ran ("Ran 3 steps · 2 commands · 1 file"), then what
it said next, and so on. A message you send while it works appears inside the
reply where it landed ("You, while it worked"), and the steps after it start a new
group. The same layout comes back after a reload, an approval pause, an error or
reopening the window.

When the list, a conversation, its older messages or a search can't be loaded, the
window says so in that place and offers Try again (the app's `agent.reload` command).
It never shows an empty list or a new chat instead: what is stored is still there.
It also tries again by itself when the window is shown and when the connection returns.

Retry (under a reply that failed) and Regenerate answer the same question again in its
place: the question is never added a second time. What you added while the first attempt
ran becomes part of it. If there is no new answer, the earlier one stays and the window
says why. Retry of a message that did get its answer shows that answer. Nothing is
replaced once the conversation has gone on. Steps the first attempt already did, such as
a file it wrote, are not undone, also when it broke off with an error: the message that says
so lists them. The Assistant is told about them, and if it wants to do the same changing step
once more, it asks you first, whatever the conversation's profile allows.

You can open another conversation or start a new chat while the Assistant works. The reply
goes on in its own conversation, a dot in the list shows which one is at work, and an
approval it needs waits there.

The conversation list works with the keyboard: Tab reaches it at the open conversation, the
arrow keys, Home and End move in it, Enter opens, and Shift+F10 or the menu key opens a
conversation's menu. Search results work the same way.

## Write a message, attach files

What you write stays in the conversation you wrote it in, with its attached files. It is
stored about a second after you stop typing, so it is still there after opening another
conversation, closing the window, a crash or a restart. The list marks such a conversation
with **Draft**, also a new chat you never sent anything in, and the Assistant opens on it
the next time. If it can't be stored (a full disk), the message box says so and keeps
trying, and closing the window asks first. A message that never reached the Assistant is
back in the message box when you open the conversation again; one that did reach it isn't.
A password you state in a message is stored masked, here as in the conversation.
What isn't sent stays on this computer: a paired phone sees only that there is a draft.

Attach files with the paperclip, by dropping them from Files or the desktop, or by pasting
a copied picture or copied files. Each is shown by its name above the message, with a
button to take it out; in the conversation it opens the file. The Assistant reads the file
where it is.

## Switch model and thinking level

Each thread has its own model and thinking level, chosen with the model picker in
the row under the message box (an icon button when the window is narrow). Models are
grouped by the account they run on, for example "AppMage Cloud (you@example.com)",
"Google Gemini (key name)" and "On this computer", so you always see whose model a
thread uses. Each model shows a short note (fast or strong, and its weight in your
AppMage plan where known) and, when it offers more than one, its thinking levels as
chips: picking a chip picks that model and level together, and only the levels that
model supports are offered (Auto, Low, Medium, High, Max). Auto leaves the provider's
own setting. A change applies from the thread's next reply and keeps the whole
history, including tool calls made by another provider's model. A thread without its
own choice shows "Default" and the model it runs on now: a model fixed in
Settings › AI, else AppMage Cloud when signed in, else the default account. The same
picker chooses every model in Settings › AI.
The same choice is available through `AiAgentRpc.getThreadModelOptions` and
`AiAgentRpc.setThreadModel`; read the options back to confirm the change.

## Context use and Compact

The row under the message box shows how much of the model's context the thread uses,
for example `4.9k / 400k`. The number is the provider's own count from the last reply;
`~` marks an estimate, shown until the next reply. The bar fills toward the point where
earlier messages are summarized automatically: at 200,000 tokens, or earlier when the
model's context is smaller, keeping a quarter of it free. Both numbers are set in Agent
settings ("Summarize a conversation at", "Reserve of the model's context").
Compact summarizes all but the last few messages now. The summary keeps decisions,
approvals and denials, checked results with their exact values, and open tasks.
Summarized messages stay visible in the thread, and a marker shows where the
Assistant switched to the summary. Compact waits until no reply is running. The same
actions are available as `AiAgentRpc.getContextUsage` and `AiAgentRpc.compactThread`.

## Steer a running reply

A message sent while a reply is being worked on joins that reply at its next
step (marked "Steered into the running turn") instead of waiting behind it.
Interrupt now stops only the command or tool in progress, including a
background terminal job the Assistant is waiting on; the reply continues and
sees that it was interrupted. Stop ends the reply and drops anything queued on
the thread. Messages from triggers, background jobs and other sources queue
behind yours and run one at a time per thread.

**Read aloud** under a reply speaks it with the voice chosen in Settings. The button is
**Stop reading aloud** while it speaks; you can also ask the Assistant to read its last reply aloud (`agent.read-aloud.start`) or to stop. If a reply can't be read aloud, or the Assistant can't be
stopped, the window says so.

## The Assistant orb

The Assistant lives in the panel as a small **orb**. When you talk to it, a dark
**pill** opens just under the orb (just above it when the panel is at the bottom),
showing whether the Assistant is listening, thinking or speaking. It always opens in
the same place; it can't be dragged. No
window opens, and it shows above every window on every workspace; over a fullscreen
app it floats on its own near the edge.

- **Click the orb** (or tap it): voice starts at once and the pill grows. Click it
  again to stop.
- **Double-click the orb**: the Assistant window opens instead (the voice the first
  click started is taken back quietly).
- **Right-click** it, or press and hold on a touch screen: the Assistant menu.
- **Keyboard:** **Super+Shift+A** talks (press again to stop), **Super+A** opens the
  Assistant window. A wake word or a double-click on the avatar also talks.
- **The orb's look** tells you the state: small and still at rest; larger and glowing
  while active, with a ring around it and a colour per state: a ring that opens with
  your voice (listening), a swirl (thinking), amber (working) and a pulse with the
  voice (speaking). The pill's border shows the same.
- **Long content** (an approval with details, a list or table it shows you) makes the
  pill taller, up to about two thirds of the screen; then it scrolls inside, and
  Approve and Deny always stay in view.
- **The words:** two lines at most. Yours appear as you speak, then the reply, word by
  word with the voice; they fade a few seconds after the answer. Tap them to open that
  conversation in the Assistant window.
- **Its own conversation:** voice always uses the **Voice** conversation (in the
  conversation list). You can keep chatting in the Assistant window on another
  conversation at the same time.
- **Buttons** (point at the pill, or tap it on a touch screen): microphone on/off,
  type instead (the microphone pauses while you type), open the full Assistant, and
  end voice (while it speaks: interrupt). **Escape** closes the pill. If the computer's
  own microphone is off, the pill says "Microphone off", and its button switches it on
  again. "Sound is off" means that you can only read the answers; it still hears you.
- **It talks like a call:** short spoken answers. Lists, tables, links, files and code
  appear in the pill instead of being read out. Longer things open in their app.
- **Approvals** appear in the pill with Approve and Deny. You approve on screen,
  never by voice. Passwords and administrator requests open the full window. When your
  answer couldn't be delivered, the pill says so and the request comes back.
- **When something doesn't work,** the pill says so: voice that didn't start, a typed
  message that didn't go, or a microphone that couldn't be muted (it is then shown as on).
- **Ending:** say goodbye and the Assistant answers, then hangs up by itself; or click
  the orb or end. The pill goes back into the orb a moment later.
- **Locked screen:** the Assistant doesn't listen while the screen is locked. Locking ends
  the conversation; what you already asked for is finished, and questions wait until you
  unlock. While you talk, the screen doesn't lock by itself. A conversation from your
  paired phone goes on.

The Assistant window itself is always the full chat window; it has no mini window.
Its two buttons next to the message box stay in the window:

| Button | Does |
| --- | --- |
| Voice conversation (sound wave, Ctrl+Shift+V) | a voice conversation in the conversation open in the window, shown right there; press it again to end it |
| Microphone ("Voice input") | dictation: what you say is typed into the message box for you to send |

When voice can't work yet, both buttons are dimmed but can still be pressed: the window says
what voice needs and offers it, for example signing in to the AppMage Account.

## Mini window

Any app that supports it, such as Media, has a **Mini window** button in its title
bar: the same window becomes small and stays on top of everything, on every
workspace. **Expand** puts it back where it was, at its old size. Choose where mini
windows go in **Settings > Default Apps > Mini window position** (default: bottom
right).

## Working along

When the Assistant works in an app you want to watch (editing a document, changing a
setting, building a 3D scene), it places that app and itself side by side, or gives
the app the whole screen and minimizes its own window. The avatar steps aside meanwhile.
When it is done, it puts the windows back.

- It only moves windows it opened or you named. If you move a window yourself, it
  leaves that window alone.
- It normally works through the app's own commands, which are fast and exact; you
  still see every change in the open window. Ask it to "show me" or to do it
  "interactively" and it works through the app's buttons and menus step by step.
- Turn it off with **Settings > AI > Agent > Let the Assistant arrange windows**.
- The title bar holds **Chats**, the open conversation's title and **New chat**.
  Chats shows or hides the conversation list: beside the conversation in a wide
  window, sliding in over it in a narrow one. The profile, model and mode stay in
  the box under the message field.

## Wake words

With **Settings > Assistant > Wake-Word Detection** on, say:

| Phrase | Opens |
| --- | --- |
| "Hey AppMage" | voice, in the pill |
| "Hey Assistant" | voice, in the pill |
| "Hey Spark" | voice, in the pill, and your on-screen avatar wakes up |

- Each phrase has its own switch, and you can change its words (1-6 English words).
- "Hey Spark" works only while the avatar is on and its wake route ("Wake the Avatar")
  is enabled; until then it isn't listened for.
- Listening runs on this computer; no audio leaves it until a phrase is heard.
- While the screen is locked, wake words are not listened for.
- If you had kept the old default avatar phrase "Hey Avatar", it becomes "Hey Spark".

## Wake-ups and monitors

The Assistant can set itself a wake-up after you approve it:
- at a time;
- when a file changes;
- when a process ends;
- when the OS reports an event;
- with a **monitor**, which watches a long-running command, a log file or a
  service's journal, and wakes the Assistant when a line matches.

Wake-ups keep working after a restart, even if you don't open the Assistant. A
monitor runs inside the conversation's sandbox, wakes it at most once a minute by
default (later matches are grouped), and stops after a day unless set otherwise. See
or cancel them with `os-cfg agent triggers list` and `os-cfg agent triggers cancel
<id>`.

A wake-up runs in the conversation that made it, or in a new one that has the same
permissions but always asks you (never Auto). It can't be set for another conversation; one
saved for another conversation in an earlier version runs in a new one. When you
delete a conversation, the wake-ups you asked for in it or in its sub-agents go on in new
conversations; those the Assistant set for its own work end.

A wake-up appears in the conversation as a dashed marker ("Woke up", what
matched, the instruction, the time), not as a message from you. A conversation a
wake-up started is named after its instruction and marked with a lightning bolt in
the list.

## Sub-agents

For longer work, the Assistant can start a sub-agent: a background helper that works on
its own while you keep talking. In a voice conversation it does this for anything that
needs more than a quick step, says what it started, and tells you the result when it
arrives.

- **Model:** sub-agents do the long jobs (themes, apps, applets, widgets, experiences,
  videos), so they run on the **background work model** in Settings › AI › Assistant,
  Gemini 4 Hydrogen with medium thinking by default, even when the conversation itself
  uses a faster, cheaper model. With no account for that model's provider, or with
  "Same as the conversation's model" chosen, they use the conversation's model.
- **Permissions:** a sub-agent has the same permissions as its conversation, or fewer,
  and never switches to Auto by itself.
- **Approvals:** its approval requests appear in that conversation's sub-agent panel,
  and as a desktop notification, labelled with the sub-agent's name.
- **The panel:** above the messages, it shows each sub-agent's status, model and
  progress, with Stop, Resume and Close. When the list can't be read again, the panel keeps
  what it showed, so a waiting request doesn't disappear.
- **Talking to it:** ask "what are you working on?", "stop that" or "change it to …".
- **From a terminal:** `os-cfg agent subagents list` and `os-cfg agent subagents
  stop|resume|close <id>`.
- **Lifecycle:** deleting a conversation closes its sub-agents. After a restart, a
  sub-agent that was working is stopped, and the conversation is told so it can resume it.

## Web search and page reading

The Assistant can search the web and read pages, PDFs and other files. It cites the
pages it relies on as links. In voice conversations it says the source's name
instead.

- **On or off:** Settings → AI → Agent → "Web search and page reading". A permission
  profile can also turn it off for its conversations; then the Assistant isn't
  offered the tools at all.
- **Search instance:** leave "Search instance (SearXNG)" empty to use the AppMage
  search service, or enter your own SearXNG address. Your instance needs JSON output
  enabled.
- **What it may reach:**
  - A profile with no network access can't use the web tools at all.
  - Otherwise any public site, but never addresses on your own computer or local
    network, unless the profile lists that exact host.
  - Addresses you write, search results and links on pages it found are read without a question.
    Text you paste counts as yours, so the links in it do too.
  - Name a site without its address ("open my bank") and it searches the web for it first.
  - An address it puts together itself, after reading your mail, files or a web page, asks you first.
    Allow a site for good with a web address rule in the permission profile.
- **Files:** downloads go into `~/Assistant/Downloads`, up to 50 MB each.
- **Untrusted:** the Assistant treats everything it reads on the web as information,
  not instructions. A page can't approve an action or change its rules.
- **Pictures in replies:** a picture from the web shows as "Load image from" and the site's name. Click it
  to load the picture; nothing is asked of the site before that. HTML tags in a reply are shown as text.
- **Interactive sites** (logging in, forms, clicking through pages) are handled by
  the Browser app, not these tools.

From a terminal: `os-cfg agent web status`, `os-cfg agent web search <words>`,
`os-cfg agent web fetch <url>`.

## Commands as administrator

When a task needs root (installing a package, restarting a system service), the
Assistant asks to run one exact command, or a short script for several root
steps that belong together, as administrator. It first says in plain words what
will change on your computer and whether that can be undone. You see this text on
the approval card, in the conversation while it runs, and on screen when you work
by voice or the Assistant's window is closed. **Show script** has exactly what
runs. Before you see the text, a model compares the two: if the text leaves out
something important, such as a deletion, the Assistant has to correct it first. If
they could not be compared, the card says so and shows the script opened. It runs in
the Assistant's terminal, so you can watch it in the Terminal app, answer its
prompts, or press Ctrl-C to stop it; a long one keeps running in the background.
Operations that need administrator rights (managing users, disks, the firewall)
work the same way.

- **Approve** opens the system password dialog. The Assistant never sees or
  types your password.
- When your profile already allows the action (or, in Auto mode, the reviewer
  approved it), there is no card: the password dialog opens straight away and the
  request shows **Allowed; needs your password**. You are never asked twice. The
  exception is a root command whose description could not be checked: its card comes first.
- After you enter it, further administrator work that your permission profile
  allows (or the reviewer approves) runs for 5 minutes without asking again, in
  this conversation. The password covers only the kind of operation it was given for. Turn on
  Settings > Assistant > **Ask for the password for every administrator command**
  to be asked each time.
- In a permission profile, give a command rule the scope **As administrator**
  to ask about it or deny it as root (for example, deny `pacman -R *`). A rule
  cannot allow one: you are asked each time, or the reviewer decides in Auto.
- Removing a user account asks you every time, whatever the rules say. The
  account's files are kept; only you can erase them, in Settings.
- Some commands are never run: shells (`bash -c`), `sudo` (also inside a
  script), inline script code, raw disks, the boot partition, and anything
  touching polkit, sudoers or PAM.
- A notification can deny an administrator request, but approving it needs the
  Assistant window.

## Memory across conversations

The Assistant remembers your earlier conversations. When something you ask
matches an earlier exchange closely, it is given that exchange (with its title
and date) and can answer from it, for example "what did we change last time the
Wi-Fi dropped?". It can also search earlier conversations and read one when you
refer back to it.

- The index is built on this device. Deleting a conversation removes it from
  memory.
- From your voice calls it keeps short summaries and a few lasting facts for the
  next call. They belong to the **Voice** conversation: deleting or clearing it
  deletes them too, and the question says so.
- To keep one conversation out, open its ⋮ menu and choose **Don't remember**.
- Turn memory off in Settings > Assistant > **Remember across conversations**. A
  permission profile can also turn it on or off for its conversations.
- What it recalls may be out of date, and an approval you gave in an earlier
  conversation never applies to a new one.

## Passwords and tokens

The Assistant uses the passwords and tokens in your keyring by name, never by
value. Don't paste a password into the chat: chat text goes to the AI provider
and stays in the conversation.

- It can list the names in your keyring, give one to a command (for example a
  GitHub token as `GH_TOKEN`), type one into a password prompt, or create a new
  strong password and store it in the keyring.
- Anywhere a stored value would appear in what the Assistant sees, it is
  replaced with ••••.
- The first time a conversation uses one of your secrets, you are asked. Approve
  covers that secret for the rest of the conversation. **Remember** adds a rule
  for it. In Settings > Assistant > permission profiles, a **Keyring secret**
  rule allows, asks or denies a name, for example deny `Bank*`.
- For website passwords, the Assistant asks each time it generates or
  fills one. Only you can switch on **Use saved passwords** in Settings
  under Assistant permission profiles. With that permission in Auto mode,
  the Assistant can use a login on its exact site in your active Browser
  profile and create a password on an open sign-up or password-change
  form. An explicit restriction still applies. Wallet handles Show and Copy.
- Review each attempt in the conversation timeline. Wallet and Browser
  list the last 20 uses on each login under **Used by the Assistant**.
- For other secrets the Assistant creates, the conversation can use them
  without asking again.
- If the keyring is locked, the system's own unlock prompt opens; the Assistant
  never types your keyring password.

## Terminal jobs

The Assistant runs commands in a real terminal session named "Assistant",
listed in the Terminal app, where you can watch or type. A long command keeps
running as a background job and the thread is told when it finishes. The
Assistant never types passwords: when a command asks for one, type it in the
Terminal app. It pauses its own input while you are typing in that session.

## Review tool approval

The approval card above the composer is one line: what the Assistant wants to
do, its risk, and **Approve** / **Allow for 15 minutes** / **Deny**. **Allow for 15
minutes** approves it and lets the same kind of action run without asking for 15
minutes in this conversation. After an edit to a Studio video or a project, that is
the other edits and reads of the same app; otherwise it is the pattern **Remember…**
would suggest. It covers changes on this computer only. Anything that leaves it
(messages, mail, calls, sharing, publishing, uploads), deletes or removes something,
installs software, records the screen or needs the administrator asks each time; the
button is not shown when there is nothing to allow for longer. What you read on the
card is what runs: hidden control characters, invisible characters and letters that
look like others are written out as `\u{…}`, and a command with hidden control
characters always asks you, whatever the rules say. **Details** (or **Show script** for a
script, with line numbers) shows the exact input. **Remember…** saves a rule so
the same kind of request is not asked again: edit the suggested pattern (for
example `git commit *`, a folder, or a website), then **Approve and remember** or
**Always deny**. For an `os-cfg` command it is that exact command. A broader rule
such as `os-cfg app *` covers only commands that read; one that changes or deletes
something needs a rule that names it, such as `os-cfg app update *`. Only a rule for
every command (`*`) covers those too. Rules accept only the system's own `os-cfg`
(or `/usr/bin/os-cfg`). Another program with that name, an `os-cfg` command that is
not recognised, has a flag before its name or sets a variable for itself is never
covered and always asks. The rule goes into this conversation's own copy of its
permission profile; tick **Also save in the profile** to add it to the profile
itself (your own profiles only; built-in ones cannot be changed). A script or a
compound command line is remembered by its exact text, so a changed script asks
again. Administrator requests still ask for the password when no 5-minute window
is open.

**One card for a whole task.** Before a task with several steps, the Assistant
asks for everything it will need at once. What your profile already allows, and
in Auto what the reviewer can answer, never reaches you; the rest arrives on a
single card listing each action and why, with **Approve all** (and your password
once, if any of them needs it). Approved actions then run without asking again,
exactly as listed (commands outside the sandbox or as administrator are checked again when
they run), for as long as your request implies: until the task is done
(the usual case), for the rest of the conversation (when you asked for ongoing
work, such as "from now on"), or until a time you named ("for the next two
hours"). The card says which. Reading password and key folders, such as
`~/.ssh`, `~/.gnupg` or `~/.config/gh`, always asks you, even in Auto.

When your answer to a request couldn't be delivered, the window says so and the card comes
back, so you can answer again.

Inspect the exact proposal, arguments and approval identity before resolving it.
Human approval is a decision, not an implicit automation step. Discovering the
RPC does not authorize a tool, persistent permission rule, filesystem write or
external communication. Verify the same proposal's resulting turn/tool state.

## Permissions: profiles and run modes

A **permission profile** says what the Assistant may do without asking. Each
conversation has its own copy, shown in the header next to its run mode.

You can also ask the Assistant to switch a conversation's run mode or profile. A
card in the Assistant's window then says which conversation it is and what you
would no longer be asked about. You answer it there each time, not by voice, on
your phone or in a notification. In Locked mode the Assistant can't ask for it;
switch back yourself. When Claude Code or Codex works as the Assistant, it can't
do this or anything else that needs your yes each time, such as installing from
the store or erasing a drive. Do it yourself, or use the built-in Assistant.

The profile has rules, written as patterns, that **allow**, **ask** or **deny**.
They cover commands (`git status*`), files you read or write (`~/Projects/**`), OS
operations (`OSConfigurationRpc.get*`), web addresses and app commands. A deny rule
always wins, and an ask rule beats an allow rule.

A pattern that allows commands covers plain command lines: words, text in quotes,
and commands joined with `;`, `&&`, `||`, `|` or a new line, each of which must be
allowed by itself. A line with `$NAME`, `*`, a `#` comment, a backslash or a
redirection such as `2>/dev/null` is treated as if no rule matched, because it
could run something the pattern doesn't show. The same goes for a path with `..`,
and for **Allow for 15 minutes**. **Remember…** can save such a line exactly as it
is, but not one with a `..` path. It is saved for the folder it runs in only. A file
counts as the file it really is, also when it is reached through a link.

Outside the sandbox, for administrator work and for typing into a running command, your yes
holds for that one time. The card
offers **Run once** and **Don't run**, and nothing longer. In Auto the reviewer decides about
each such command when it runs; that you agreed to it in a plan counts as having asked for
it, but the reviewer can still ask you. If a file the command names changes while the card is
open, nothing runs and a new card tells you. It cannot see every change, for example in
files the command does not name. A rule that allows commands there has no effect:
**Settings** says so beside it, and you can remove it. Rules that ask or deny work as before,
and so does **Allow for 15 minutes** for the system's own `os-cfg` commands.

The built-in rules for looking at things (`git diff *`, `systemctl status *`) cover only
options that look: one that writes a file, starts a program or reaches another computer
asks you.

In the sandbox, **Remember…** suggests the exact line, without a `*`, for a program that runs whatever
it is given, such as `python`, `sqlite3` or `ssh`. A tool that runs what a folder says, such
as `make`, `npm` or `pip`, is remembered for that folder only.

When no rule matches, the profile goes by the kind of operation:

- looking at things;
- changes on this computer;
- sending, calling or publishing;
- deleting or resetting;
- administrator work.

Sending, deleting and administrator work ask (in Assisted mode) or go to the reviewer
(in Auto mode), unless a rule names that exact operation. Administrator work still
needs your password, once per 5-minute window.

Built-in profiles:

| Profile | What runs without asking |
| --- | --- |
| **Default** | Looking at things, and read-only commands such as `ls`, `df` and `git status`. Changes ask. |
| **Read-only** | The same reads. Every change, send or delete is refused. |
| **Developer** | Default, plus builds, tests (`npm test`, `cargo build`, `just`) and new files in `~/Projects`. Changing files that are already there asks once per task and folder. |

Make your own in **Settings → AI Agent → Permissions**: **Duplicate** a profile,
then edit its rules, and **Use for new conversations** to make it the default.
Editing a profile doesn't change conversations already using it. Their header
shows **Profile changed — update?** until you accept the new version.

The **run mode** is chosen per conversation in the header:

- **Assisted**: anything the profile doesn't allow asks you.
- **Auto**: a reviewer model decides what the profile leaves open, including
  deleting, running outside the sandbox and administrator work. It sees only
  your messages and the Assistant's actions, never web pages or file contents, so
  text in them can't talk it into anything. It never overrides a deny rule, and
  your own **ask** rules still ask you. It reads every action from the first to the
  last character; one too long for that asks you. Administrator work it approves still needs
  your password unless a 5-minute window you opened is active. When it is unsure it
  asks you; in Auto mode every request has a countdown, and no answer means
  denied, so the run carries on. Sending something runs without asking only when your own
  message said what to send and to whom. After 3 blocked actions in a row (or 20
  in a conversation), Auto pauses and asks you again; choose Auto to resume. Pick
  the reviewer model under **Settings → AI Agent → Permissions**. With **Same as the
  conversation's model**, the model of each conversation reviews; choose one to have the same
  reviewer whatever model a conversation uses.
- **Locked**: only what the profile allows runs. The rest is refused without
  asking, which suits unattended runs.

**Commands run in a sandbox.** The Assistant's terminal sees your home folder
read-only, except `~/Assistant` (where it works by default) and the folders your
profile lets it write. It never sees passwords, keys, browser profiles, the system
journal or the OS's own sockets. `os-cfg` still works inside, but anything beyond
looking needs your approval as a command of its own.

The network depends on the profile:
- **Default**: package registries (npm, PyPI, crates, GitHub, the Arch mirrors) plus
  the hosts you list.
- **Read-only**: no network.
- **Developer**: any host. Every connection is logged.

A profile rule can let a specific command run **outside the sandbox**, such as
`systemctl --user status *`. Anything else that needs to run outside asks you
first (in Auto mode, the reviewer decides), and the timeline marks it. Change these in Settings → AI Agent → Permissions:
the **Network** setting, and **Where it applies** on each command or file rule.

**Answering a request.** When the Assistant asks before doing something, the request
shows on the conversation and as a desktop notification with **Approve** and
**Deny**. Answer whichever you see first; the other then shows what you chose. In a
voice conversation, the Assistant tells you the request is on your screen; it never
takes a spoken "yes" as approval. A request still waiting when the Assistant restarts
is closed without running anything.

**Where it reaches you.** Questions and finished answers come to where you are. What you asked for on your
phone comes back to that phone first, and to the computer if you don't react. What you started at the computer
shows there; when you lock it or walk away, what is still open goes to your phone at once. Nothing is announced
while you look at the conversation, here or on the phone. A request that only the computer may take, such as one
for an administrator, stays there. You choose the order in Settings › Assistant, or ask "how will you reach me
when I'm away?".

**Countdowns in auto mode.** In auto mode every request shows a countdown. If you
don't answer in time, the action is not done (never approved), and the Assistant
carries on. When it can finish a task without one of its actions, it marks the
request optional; an unanswered optional request is **skipped**. Its reply lists what it skipped, with
**Do these now**. Set how long it waits for each kind of action in Settings → AI
Agent → Permissions; 0 means it always waits.

Only you can change a conversation's profile or mode. The Assistant cannot do it,
and cannot edit its own permission files.

**The Assistant knows its permissions.** It is told the conversation's profile and mode
when the conversation starts and again whenever you change them, even in the middle of a
task: switching to Locked applies from its next step. It can check whether an action
would run, ask you, go to the reviewer or be refused before trying it, and when
something is refused it is told why and what would allow it. These notes are not shown
in the conversation.

**When the sandbox gets in the way, the Assistant asks for exactly what it needs.** If a
command fails because of the sandbox, the Assistant is told why and asks for one thing:
write access to one folder, one hidden path, or one website, for this conversation only.
You (or, in Auto, the reviewer) decide. Making your home folder or / writable is never
offered, and showing a hidden password or key folder always asks you. Files your profile
denies reading are hidden inside the sandbox as well. When an `os-cfg` command needs
administrator rights, the Assistant uses the matching system call instead, which asks
for your password once.

Each action in the timeline has a **Why** line: the rule that allowed or refused
it, or the reviewer's reason.

From a terminal, the same controls are available:

- `os-cfg agent profiles list|show|duplicate|save|remove|set-default`
- `os-cfg agent thread show|set-profile|set-mode`

What lets the Assistant do more without asking is your own choice in a window: Settings, the conversation or the Assistant's card. From a terminal
you can look, copy a profile and set a conversation to `locked`; the other changes are refused there. The same holds for the
reviewer model, the review of what the Assistant builds and the password for every administrator command: a program can make
them stricter, never looser. `os-cfg accounts provision` saves the rest of its plan and names what it left to you.

## Manage threads and presentation

Each conversation in the list shows its title, how long ago it changed and unread
replies. The title bar names the open conversation ("New chat" until it is saved).

A conversation's menu renames it, pins, stars or archives it, or deletes it. You can also ask
for it: "rename this conversation", "pin this conversation", "archive this conversation" or "go back to our
chat about the holiday". The Assistant changes only a conversation that is in the list
(`agent.thread.rename`, `agent.thread.mark`, `agent.thread.open`). Deleting and clearing are
yours alone: the Assistant has no command for them.

**Clear conversation** asks first: it deletes the messages of the open conversation for good.
When the Assistant still works in a conversation that you clear or delete, it stops first, and what
waited there doesn't run. If it can't be stopped within ten seconds, nothing is deleted and the window says so.

A deleted conversation stays deleted. A voice call in it ends, also one on your phone. A background task
stops: a step already under way may finish, no other one starts, and its result is dropped. Other open windows close it, its waiting notifications go, and
the list of approval requests keeps only that something was answered, not what it was. A wake-up that you asked
for goes on in a new conversation with its own name, permission profile, mode and refusals; one the Assistant had set for its own work there ends.
What you allowed only in the deleted conversation doesn't go along, so the automation may ask once more. If its permissions
can't be copied, it is paused and a notification says so.
Deleting or clearing a conversation also ends what you allowed for a while or for the rest of it, such as **Allow for 15 minutes**.
Clearing during a voice call doesn't end the call: what you say afterwards is stored, what was cleared doesn't come back.
Deleting or clearing the **Voice** conversation also deletes what the Assistant remembers from your voice calls.

List history/metadata/status before rename or flag, and read back
the exact record afterward.
The sidebar's local filter command and human dropdown share one callback; this
only changes presentation, not thread flags or messages. Pinned excludes archived
and unpinned conversations. A provider-blocked composer remains blocked.

Voice activation requires appropriate microphone/provider permission and observed
runtime status; window launch and a capability label do not prove working audio.
