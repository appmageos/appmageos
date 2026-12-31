---
title: Making a great video
description: The craft behind a Studio video that people watch to the end - story, pacing, takes that work the first time, privacy, voice and sound, cheap iteration and cost - learned making the AppMageOS showcase film.
guide: user
version: 0.1.0
last_updated: 2026-12-12
maturity: preview
---

<!-- Generated from subsystems/web-runtime/apps/studio/docs/craft.md by just agent-catalogue. Edit that source, not this publication input. -->


# Making a great video

[Workflows](workflows.md) says which command does each step. This guide says
what makes the result worth watching. It comes from making the AppMageOS
showcase, a 20-minute film recorded, narrated and edited entirely with
Studio, and the teaser cut from it. Everything here applies to any video,
whoever makes it: a person, the Assistant or another agent.

Where Studio can check a rule, it does (`studio lint`, the preview's QA
checks). The rest is judgement, and that's what this guide is for.

## 1. Story before Studio

Write the story before opening Studio. Most retakes come from a scene whose
purpose was never clear.

- **Know who it is for and what they do next.** A teaser makes a stranger
  curious in under 90 s and points to more. A launch video shows one product
  in about 30 s. A deep dive shows how it works, for someone who already
  cares. Each is a different video, not the same one at a different length.
- **One message per scene.** If a scene needs two sentences to say why it is
  there, split it or cut it.
- **A shape that works:** a hook within 5 s (the most surprising true thing),
  the problem, the answer, proof, the vision, and an end card that says what
  to do next. Put the product name on screen in the first 3 s of a short
  video.
- **Show outcomes, not steps** in anything short. A teaser shows the app
  already built; the deep dive shows it being built. A teaser cut from a
  longer film then excites without spoiling it: use 2-3 s glimpses of
  results, all-new narration about why, and hold whole topics back for the
  film.
- **Only true claims.** Every line the narrator says and every word on screen
  must be true of what is shown and what ships. The material's README, or a
  scene's `claims`, is the source; if nothing says it, don't say it.

## 2. Pacing: unhurried, never confusing

- **Say what to expect.** Every scene opens with narration or a label
  within its first 2-3 s, and no stretch over 8 s goes unexplained (talk in a
  take does not count). Under the `film` rules the QA checks
  `explained` and `musicgap` fail otherwise.
- **One text at a time.** A label is at most five words, placed at its real
  moment, never over a highlight; a line the picture already shows is spoken
  without a caption (`"caption": false` on its narration clip).
- **Highlights** point at app content: what was asked (input) and what came
  back (result). Never the Assistant's voice box (its pill and cards; the QA
  gate warns).
- **Camera:** let a shot settle before it moves, never move while text must
  be read, and keep a zoom where the text stays sharp. Device frames and
  tilts are for short establishing moments.
- **Breath:** end each scene about 1 s after its last line; never cut as a
  line ends.
- **Music bed** runs the whole video, ducked under speech; it goes quiet only
  under a declared hush or a scene's own music.
- **Cut on marks** in recorded takes, never on computed seconds.
- **Transitions take their time:** about 1 s, never under 0.6 s. A chapter
  card stays still for at least 2.5 s after its animation, long enough to
  read twice.
- **Cut the waiting, not the speech.** While the computer works, speed the
  take up with a ramp and a small time badge; speech always plays at 1x. Let
  a result sit on screen about 1.5 s after it is spoken about.
- **Rest at every join** between takes: the outgoing shot holds a moment on
  its result and the incoming one starts a moment before its action.

## 3. Takes that work the first time

A screen take records a real computer, so the computer must be in a known
state every time. Most failed takes came from leftovers, not from the
action itself.

- **Start from a clean slate.** Whatever an earlier take created (a project,
  a draft, an installed app, a card on screen, a running timer) changes what
  the computer does or answers next ("which tracker?", "already installed").
  Each scene needs a reset for what it creates, and the screen must be clear
  before recording.
- **One look for every take:** the same wallpaper (never a dynamic one), theme,
  text size and window placement, Do Not Disturb on, and account sync paused
  unless sync is the story. Put the person's own settings back afterwards.
- **Park the pointer** where nothing reacts to it; a resting pointer pops
  tooltips and dock previews into the shot.
- **Fictional data only:** names that match no real person, phone numbers
  from the fiction-reserved range (`555-01xx`), addresses at `example.com`.
  A made-up number can belong to someone real.
- **Wait for conditions, not seconds.** A step waits until something is on
  screen or idle, with a timeout. Fixed sleeps break on a slower machine.
- **Rehearse dry first,** then record. Review the take's stills before
  editing with it.
- **Approvals stay real.** In Auto mode, one approval early in the take
  covers routine steps; outward actions (mail, calls, publishing) still ask,
  and an administrator password is always a person's.
- **When something goes wrong mid-take,** retake the scene; don't patch the
  story around it.

## 4. Privacy

- **No phone numbers on screen, ever,** including a contact's number under
  their name in a chat header. Check every still for numbers before a cut is
  shown to anyone.
- **Redact on the recording,** before the camera move, so the blur stays on
  target through zooms. Prefer a frame or scene that never shows the private
  detail over a blur.
- Raw takes with real data stay on the machine that made them; only the
  finished, checked video leaves it.

## 5. Voice and sound

- **One narrator voice per production,** including every cut made from it
  (teaser, short, vertical). A viewer who meets both should hear one brand.
  The person speaking to the computer has a different voice from the
  narrator, and the Assistant keeps its own.
- **Speech recognition mishears brand words** in generated speech; write the
  spoken line the way it sounds, and check that the voice said the script
  (`MISMATCH` means regenerate).
- **Never pay twice for a line:** regenerate only the lines that changed.
- **Loudness:** the finished video sits around −14 LUFS integrated, with the
  bed ducked under every line.

## 6. Iterate cheaply

- **Draft at 540p,** whole cut, then render the final once. Studio's scene
  cache re-encodes only scenes that changed.
- **Machines catch the mistakes, people judge taste.** Run `studio lint` and
  the preview's QA checks until they pass, look at frames from every beat
  yourself, and only then show it to a person. A reviewer's time goes on
  story and feel, not on a typo or a cut-off line.
- **Review through a preview link, not a file.** Share the live preview
  (`studio preview-share <document> --lan --days 2 --label <who>-review`;
  see [Share a link](preview.md#share-a-link)), so the reviewer watches the
  current revision on any device on the network without waiting for a render. Give each
  note or QA finding as a link to its moment (`…/index.html#t=1:23.40`):
  one click takes the reviewer to it. The link shows edits as they land, so
  a fix is checked by reloading, not re-sending. Revoke it
  (`studio preview-revoke <id>`) when the review is done; a link is shared
  only when the person asked for one.
- **Change only what is wrong.** A note on one scene is a retake or a patch
  of that scene, never a rebuild of the story.

## 7. Long productions

- Keep the film as a list of scenes in story order, each with its own script
  (story, take steps, narration, clips). The order list is the cut; moving a
  scene is one line.
- Group scenes into chapters with a card each. Scenes not yet filmed can stand
  in as title cards in a draft, so pacing and order are judged early.
- **Back up what cannot be made again** (raw takes, paid narration,
  generated media) as soon as it exists, with its source and cost. Never
  back up renders or caches.
- A reshoot keeps the previous take until the new one is accepted.

## 8. Cost

- Narration costs per character; keep a ledger of what was generated.
- Generated music and AI video cost far more: ask the person first, with an
  estimate, and use AI video only as short, labelled b-roll.
- Rendering, recording and editing are local and free; prefer a retake to a
  generated shot.
