---
schemaVersion: 1
id: architecture/specs/device-permissions
title: "What a MageLink device may do on this computer"
description: A phone or another device is paired once, on the computer, with a switch for each thing it may do. A remote desktop, a resumed one too, opens only with the computer's own yes.
guide: architecture
version: 0.3.1
created: 2026-12-23T08:30:00.000Z
updated: 2026-12-23T18:00:00.000Z
tags: [magelink, devices, remote, privacy]
links: [architecture/design/subsystems/core/magelink-connector-app]
last_updated: 2026-12-23
maturity: preview
---
# What a MageLink device may do on this computer

**Requirement.** What a device may do is decided at the computer, for each device, and once. Pairing works as
people know it from Bluetooth: a new device is asked about one time, for everything. After that nothing asks at
the moment of use, unless the person chose that. A remote desktop belongs to it like everything else, and so
does one that is resumed, and so do this computer's virtual machines. Unattended computers and automated runs must be able to work after one yes, or after a
setting made at the computer.

## 1. The first question

**Pair this device?** names the device and its AppMage account, and has a switch for each use: **Screen and
control**, **Assistant**, and **Remember for this device**. All are on. The answers are **Allow** and
**Don't allow**; Escape and no answer within 60 seconds count as Don't allow.

| Answer | Result |
| --- | --- |
| Allow, remembered | The device is paired. A use that was switched off is Off. |
| Allow, not remembered | The same until the device has disconnected. Nothing is written down. |
| Don't allow | Nothing is stored. The device can ask again after 60 seconds. |
| The question could not be shown | Not an answer. The device hears why, also that the screen is locked, and can ask again at once. |

*Additions of ours:* a device that isn't remembered counts as disconnected two minutes after its last connection
ended, so that a short loss of the network asks nobody again. When nobody waits for the answer any more, the
question leaves the screen.

The rule "Allow my own devices" pairs a device of a login that is also signed in here without the question, with
everything allowed.

## 2. Settings, Paired devices

Each device has **Allow**, **Ask** or **Off** for each use.

| Setting | When the device wants it |
| --- | --- |
| Allow | It starts, without a question. |
| Ask | The person at the computer is asked each time. |
| Off | Refused without a question. What is running ends at once. |

- A device that was allowed before this version keeps what it could do: both uses are on Allow. Its
  camera, which was asked about each time, now starts without a question too.
- A use that a later version adds starts on Ask for the devices that are paired already. That question has
  Remember on, so one yes is enough. When the person chose Ask, Remember is off.
- **Forget this device** ends everything of the device and refuses it.
- With Ask, a device that has a shared desktop open and loses the line isn't asked about again for that one.
- Only the person changes these settings, on that page, "Allow my own devices" too. The Assistant, `os-cfg`, a job
  and the portal can read them (`DeviceTrustRpc.list`) and not change them.

They are kept in the device's entry of `DeviceTrust`, one list for each local user:
`permissions: { desktop, assistant }`, each `"allow"`, `"ask"` or `"off"`. An entry without `permissions` is
from before this version. A missing or unknown single value is Ask.

**Camera and microphone** a device sends to this computer belong to **Screen and control**. The camera of a paired
device on Allow starts without a question. With Ask, and for a viewer that isn't paired, it is asked about each time.
The microphone has no question of its own. While the camera is on, the panel shows the camera sign, and the sign of the
remote session ends both. Restarting the computer keeps its own questions.

## 3. Remote desktop

A remote desktop is set up through the portal, whose ticket names the device. The ticket is checked like every device ticket: signature, computer, person,
purpose, age, single use, and the key this computer has for the device.

**The computer opens and resumes only by its own yes.** The agent manager sends `ask-remote-session` first. The
session of the person whose desktop it is answers from the list above, or asks. That yes counts for exactly this
remote session, kind and person, once, within 60 seconds. `create-remote-session` and `reconnect-remote-session`
without it are refused, whatever the command says.

| Remote session | Rule |
| --- | --- |
| Shared desktop, and controls only | the device's setting |
| Private desktop, new, or resumed at its login screen | no question: its login screen asks for the computer's password |
| Private desktop somebody is signed in to, resumed | the device at which the password was typed: no question, unless it is Off or was forgotten. Every other device: its setting |
| Shared login screen (nobody is signed in) | opens after the request. When its person signs in, it shows and controls nothing until the device's setting, or the answer to the question, is yes. Then their desktop appears; otherwise it ends |
| Screen of a virtual machine | the device's setting, in the session of the person whose machine it is |

**The shared login screen.** Root1 marks a session that may show it (`awaitsYes` in its descriptor) when it is
created and at every resume, whoever is at the screen then. At the sign-in
the worker ends the picture of the login screen and waits; the input broker doesn't start. The new desktop needs a
moment before it can show a question, so its session tries again for up to 30 seconds while the question can't be
shown; a viewer that resumes meanwhile waits as well. An answer, a question nobody answered in time, a locked screen and a sign-out are final. After the yes the machine
agent has Root1 release it (`RemoteSessionReconnect` with `desktopAllowed: true`). A viewer that resumes the session
without a yes gets a fresh worker, never the one that runs. A machine agent that was started
again asks the person who signed in as well, as for a device it can't recognise.

Turning Screen and control off, or forgetting the device, ends its open desktops and virtual machine screens. This also works after the machine
agent or the session's server was restarted. A refusal ends no session that is already there.

### Virtual machines

**Screen and control** covers the owner's virtual machines too: seeing their screen, and starting, stopping,
restarting, creating, changing or removing one through the portal. The one pairing question covers them and says so.

- The machine's owner decides, whoever sits at the screen. The computer looks the owner up in each person's own list,
  by the engine's name for the machine; what the portal says is only compared with it. A request that names somebody
  else is refused, and a job runs in the account of the person it was decided for; decided for nobody, in nobody's.
- A list that can't be read, or an owner whose session is just starting again, is not "nobody": refused.
- The screen follows the rule above: `ask-remote-session` with `mode: "vm"`, `vmName` and `ownerUser`. Its yes
  counts for that machine only.
- A job (`execute-job`, `machines.instance.*` other than `list` and `status`) carries `requestedBy` beside its
  payload. The question, if one is due, appears while the job waits, so a job can take 68 seconds longer.
- `stream.start` as a job follows the same rule as `create-remote-session`.
- When the owner has no session on this computer, nobody can be asked. Only the administrator's `"allow"` (below)
  lets it through. Hosts that create and start machines by themselves need that setting.
- The list and the state of virtual machines stay open to the signed-in account.

*Addition of ours:* creating a machine under a name that another person's machine has is refused.

Boxes can't be reached through the portal. A job that names one is checked in the same way.

### Devices that can't be recognised

MageLink in a web browser is a device like a phone: the browser keeps a key of its own, is paired once, and is known
again after a restart and a new sign-in. One that keeps no data, such as a private window, is a new device each time.

An older MageLink, and a browser that can't make a key, bring no ticket. Such a device can't be paired or remembered.
What happens then is a setting of its own on the same page:

- **Ask** (from the start): "Allow this remote desktop?", or the same for a virtual machine by its name, each time,
  for that remote session or job. One at a time.
- **Allow**: it opens. This is the computer's own yes, so no request is needed before it. Only the shared login
  screen still needs the request, because nobody's setting can be read there.
- **Off**: refused, and open ones end.

For a computer nobody sits at, an administrator can set the start value in a file of root's,
`/etc/appmage/paired-devices.json`: `{ "unrecognisedRemoteDesktops": "allow" }` (or `"ask"`, `"off"`). It counts
for every account whose person hasn't chosen in Settings.

With Allow, anyone who is signed in to the AppMage account can open that desktop and use that person's virtual machines. Pairing the device is the better
way where somebody can answer once.

### Refusals

| Code | Meaning |
| --- | --- |
| `DESKTOP_NOT_ALLOWED` | Don't allow, no request before it, or the device's key changed |
| `DESKTOP_OFF_FOR_DEVICE` | Off |
| `DESKTOP_QUESTION_NOT_SHOWN` | the question could not be shown, or another one is open |
| `DEVICE_SCREEN_LOCKED` | the computer is locked |
| `DEVICE_REVOKED` | the device was forgotten |
| `SESSION_NOT_ANSWERING` | the person's session didn't answer, or the owner of the virtual machine isn't signed in here |
| `SESSION_CLOSED` | to `ask-remote-session`: the question was taken back, by a cancel or a newer one. To a reconnect: there is no such session |

Each refusal is one line in the machine agent's log with its step and code, without a person, device or ticket.

### Messages

From the agent manager, to computers whose heartbeat says `asksForDevices: true`:

- `ask-remote-session { sessionId, mode, username, allowLoginScreen?, requestedBy?: { deviceId, ticket } }`:
  `{ ok: true }` or a refusal, within 68 seconds. For a resumed session the computer takes the kind and the person
  from its own record.
- The same for a virtual machine's screen: `{ sessionId, mode: "vm", vmName, ownerUser, requestedBy? }`. The ticket
  names the owner as its person.
- `execute-job { jobId, operation, payload, requestedBy? }`: a refusal is the job's failure, with the same codes.
- `cancel-ask-remote-session { sessionId }`: takes the question or an unused yes back; closes nothing.
- `requestedBy: { deviceId }` without a ticket, when a private desktop opens or is resumed at its login screen:
  only remembered, as the device at which the password will be typed. It allows nothing until a ticket proves it.

Between the machine agent (`DeviceDesktopGate`) and the session (`DeviceDesktops`), on a connection of its own for
each remote session, kept as long as the desktop is open: `device-desktop`, `device-desktop-state`,
`device-desktop-end`.

## 4. The Assistant's channel

The device signs for its own channel, and the channel waits for the same question. With **Off** it is refused, or
closed, with `DEVICE_ASSISTANT_OFF`, and the Assistant stops what it was doing for that device.

## 5. Checks

`tests/device-permissions.test.js`: one question for both uses; what is off stays off; not remembered; not shown;
devices from before; an added use; the phone's camera; Ask, Off and Forget while a desktop is open; tickets that are missing, false, used
or somebody else's; the setting for unrecognised devices; create and reconnect without a request, with a used, old,
cancelled or other yes; the private desktop and the login screen; the heartbeat while a question is open; virtual machines and their jobs; restarts of the session's server and the machine agent.

`tests/root1/test_shared_screen.py`: the real worker script shows and controls nothing between the sign-in and the yes.

With a real phone and a browser: pair, open, lose the line, come back, Off, Forget, the phone's camera, the locked screen, a sign-in at the shared login screen, and a virtual machine's start and screen.
