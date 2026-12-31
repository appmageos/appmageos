---
title: Phone usage and safety
description: Inspect lines, navigate panels and verify shared call state without guessing.
guide: user
version: 0.2.0
last_updated: 2026-12-25
maturity: preview
---

<!-- Generated from subsystems/web-runtime/apps/phone/docs/usage.md by just agent-catalogue. Edit that source, not this publication input. -->


# Usage and safety

Launch `org.appmage.Phone` through the normal registry. It reuses its singleton;
tel/SIP startup targets prefill the dialpad and do not grant call authorization.
A number from a link is marked as such and is called only with the Call button:
Enter calls a number you typed, never one a link put there.
Use `phone.view.select` to choose a panel, and the `voip` commands to read accounts,
registration and calls. Generated contracts supply exact schemas; Markdown does not duplicate them.

Inspect exact SIP account IDs, registration state and service-scoped default
before choosing a line. The title bar shows the current view as its title and
the calling account as a menu (label and registration state); each row runs
`phone.account.select`, which makes that account the default line. Use typed VoIP operations for the authorized destination
or incoming call ID, then read back that canonical call's state. Hold/resume,
mute, transfer and agent attachment must target that same call, never a guessed
foreground call. Registration failures and media failures remain distinct.

## Without a calling account

Calls need a phone (SIP) account from a provider or an office. Until there is
one, the dial pad and Voicemail say so and **Add a phone account** opens
Settings > Online Accounts. The account menu in the title bar leads there too.

## Typing and searching

A field you are typing in keeps your text and the cursor when the page changes
under it: the list follows the search as you type, and a call that starts or
ends does not take away a half-typed number, name or search.

## Finding a person

The search in Contacts and Favorites looks through all your contacts that have
a number, by name and by number, however the number is written. A contact with
several numbers shows each with its label and its own call button. Long lists
show the first 100 rows; **Show more** brings the next.

On the dial pad, type part of a number or a name, or spell the name with the
letters on the keys (Anna is 2662): up to four fitting numbers appear above the
field, and pressing one calls it.

Someone who is not in your contacts is shown by their number. **Add to
contacts** saves that number: Enter saves, Escape closes the window.

## During a call

**Mute** is offered while the call is connected, and is for that call alone: another
call starts with your microphone on, and a call you go back to is muted or not as
you left it. **Keypad** sends key tones, for
example to a phone menu; with the keypad open you can also type the digits on the
keyboard. **Transfer** hands the call to a number or to an extension of the same
line. The keys and the transfer are cleared when the call ends, so a PIN you
typed is not shown in the next one. If a button does not work, Phone says what
did not happen, and you can press it again.

A connected call says "Microphone off" while your voice isn't sent, whether you
pressed Mute in the call, the microphone key or the switch in Quick Settings.
Unmute in the call also switches the computer's microphone on again. If Phone
can't tell whether you are heard, the call says so. "Sound is off" means that
you don't hear the call; the other side still hears you.

## What the Assistant can do here

It can open a view, search the open list, show only missed calls, show more of a
list, choose the calling account and fill in a number on the dial pad. A number
it filled in is marked, and only the Call button calls it. Deleting a call or
clearing the list needs your yes.

It also needs your yes for whatever lets the other side hear you or the room:
calling, answering, joining a call, taking a held call back and switching the
microphone on. Ending a call, holding it and switching the microphone off need
none. A line you set to be answered by the Assistant in Settings is answered
without a question each time.

Your calls are as personal as your chats. Ask "who called me today?" and it reads
them at once. When it has read a web page, a file or somebody's message and wants
to look at your calls by itself, it asks you first. This holds for current calls,
the call list and what was said in a call.

## When something could not be loaded

If calls, contacts, voicemail or the calling accounts cannot be loaded, the page
says so and offers **Try again**. An empty list means that there really is
nothing in it. What was loaded before stays on the page.

## The dial pad's keys

Every key can be reached with Tab and pressed with Enter or Space. Hold **0**
for +, and hold the erase button to empty the field. You can also just type:
digits go to the field, Backspace removes one, Enter calls. Clicking the keys
does not change what Enter does: it still calls the number.

The title bar says in words how the calling account is doing: Ready,
Connecting, Offline, Paused, Turned off, Sign-in needed, Server not reachable,
No secure connection, Limited or Not working.

## Recents

Each call shows whether you made it or received it, when it was and how long
you talked. **Missed** lists the calls you received and did not answer, also
those turned away because the line was busy; a call you declined yourself is
marked as declined and is not among them.

The bin beside a call deletes that one call; the bin at the top clears the whole
list. Both ask first, because there is no undo. What was written down of a call
the Assistant spoke on (transcript and outcome) goes with it. A call that is
still going on cannot be deleted.

The search looks through all your calls, by name and by number, however the
number is written. **Missed** does too. **Show more** brings the next 100.

Deleting calls gives the Assistant neither new call minutes for the day nor more
calls to the same number. For that, the time and length of its calls are kept
for two days, with a coded mark in place of the number.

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
