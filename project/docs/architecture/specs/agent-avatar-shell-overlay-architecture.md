---
title: AppMageOS Agent Avatar Shell Overlay Architecture
description: Avatar rendering, animation, interaction and speech requirements within the existing native shell overlay.
guide: architecture
version: 0.2.0
last_updated: 2026-10-21
maturity: preview
document_stage: specification
---

# AppMageOS Agent Avatar

## Complete Shell Overlay, VRM Rendering, Animation, Interaction, Sound and Speech Specification

**Scope:** Avatar only
**Explicitly excluded:** AI agent runtime migration, inference, tools, memory, agent application logic
**Target:** AppMageOS shell
**Rendering host:** Existing full-screen transparent shell overlay already used for menus
**Avatar format:** VRM 1.0, compatible VRM 0.x where supported
**Renderer:** Three.js + `@pixiv/three-vrm`
**Animation:** VRMA through `@pixiv/three-vrm-animation`
**Initial control:** Settings + developer/demo controls
**Future control:** Agent runtime through a stable semantic avatar API

---

# 1. Goal

Create a persistent optional animated character that feels like a native part of AppMageOS.

The avatar must be able to:

* appear above normal applications
* remain inside the existing shell overlay
* move anywhere on the usable desktop
* be dragged by the user
* idle naturally
* blink
* look around
* look toward the pointer
* show facial expressions
* play body animations
* play sounds
* speak/play voice audio
* lip-sync while speaking
* display a small speech bubble
* disappear entirely when disabled
* consume minimal resources while idle
* never interfere with normal desktop input outside its visible interactive area

The avatar is **not yet the AI agent**.

It is an independent shell capability that the agent will control later.

---

# 2. Core Architectural Decision

Do NOT create:

```text
agent-avatar-window
agent-avatar-webview
agent-avatar-process
```

The shell already owns a suitable surface:

```text
AppMageOS Shell
       │
       ▼
Existing full-screen transparent Overlay Window
       │
       ├── existing menus / popovers
       │
       └── AgentAvatarLayer
                │
                ├── transparent WebGL canvas
                ├── avatar
                └── speech bubble
```

This prevents an additional:

* GTK window
* WebKitWebView
* WebProcess
* compositing surface

from existing permanently.

---

# 3. Overlay Z-Order

Inside the existing overlay:

```text
highest
─────────────────────────────

Critical dialogs / permission UI

Menus / context menus / popovers

Speech bubble / avatar interactions

Avatar character

transparent desktop area

─────────────────────────────
normal application windows
desktop
```

The avatar must therefore appear over normal apps but **must never cover or intercept shell menus and important dialogs**.

When a context menu opens over the avatar, the menu wins.

---

# 4. Componentization Rule

Follow the same strict component architecture used for modern AppMageOS apps.

Do NOT create:

```text
AgentAvatar.js
4000 lines
```

or place everything inside the existing overlay controller.

Every logical responsibility gets its own class/module.

---

# 5. Recommended Structure

```text
shell/avatar/

    AgentAvatarLayer.js

    core/
        AgentAvatarController.js
        AgentAvatarState.js

        AvatarLifecycleController.js
        AvatarPositionController.js
        AvatarMovementController.js

        AvatarInteractionController.js
        AvatarInteractionRegionController.js

        AvatarCommandRegistry.js

    renderer/
        VrmAvatarRenderer.js
        VrmModelLoader.js

        AvatarCameraController.js
        AvatarLightingController.js

        AvatarFrameScheduler.js
        AvatarRenderQualityController.js

    animation/
        AvatarAnimationController.js
        AvatarAnimationRegistry.js
        AvatarAnimationStateMachine.js

        AvatarIdleController.js
        AvatarBlinkController.js
        AvatarLookAtController.js
        AvatarExpressionController.js

        AvatarTransitionController.js

    speech/
        AvatarSpeechController.js
        AvatarAudioPlayer.js
        AvatarLipSyncController.js
        AvatarVisemeController.js
        AvatarAudioAnalyser.js

    sound/
        AvatarSoundController.js
        AvatarSoundRegistry.js

    ui/
        AvatarSpeechBubble.js
        AvatarContextMenu.js
        AvatarDragHandle.js

    models/
        AvatarModelRegistry.js
        AvatarModelValidator.js
        AvatarModelMetadata.js

    settings/
        AvatarSettingsController.js
        AvatarSettingsPreview.js
```

Paths/names may follow existing AppMage conventions.

The separation itself is mandatory.

---

# 6. `AgentAvatarLayer`

This is only the shell composition surface.

Responsibilities:

```text
create avatar DOM layer

mount renderer

mount speech bubble

connect avatar controller

connect settings

connect shell overlay lifecycle
```

It does NOT:

* load VRM directly
* animate bones
* perform lip sync
* play sounds
* implement movement
* store settings

---

# 7. `AgentAvatarController`

This is the single public coordinator for the avatar system.

The rest of AppMageOS should eventually communicate with this class rather than touching Three.js.

Initial API concept:

```text
enable()
disable()

show()
hide()

setAvatar(modelId)

setState(state)

playAnimation(animationId)

setExpression(expression, weight)

moveTo(position)

lookAt(target)

speak(request)

playSound(soundId)

showBubble(content)

hideBubble()

getState()
```

Future AI integration will use this same interface.

---

# 8. No AI Logic Inside Avatar

Forbidden:

```text
if LLM is thinking...
if tool is running...
if OpenAI response...
```

inside avatar code.

The avatar only understands semantic commands:

```text
state = thinking

state = listening

state = speaking
```

Later Agent runtime translates its own state into these commands.

---

# 9. Avatar State

Canonical runtime state:

```text
enabled

visible

modelId

position

scale

facing

semanticState

currentAnimation

currentExpression

isMoving

isSpeaking

isDragging

bubbleVisible

soundEnabled

lipSyncEnabled
```

Do not store raw Three.js objects in global application state.

Those stay inside renderer classes.

---

# 10. VRM Renderer

Use:

```text
three

@pixiv/three-vrm

@pixiv/three-vrm-animation
```

Pin exact tested versions.

Initial target:

```text
@pixiv/three-vrm 3.5.3
```

and matching package versions.

No CDN.

No runtime network dependencies.

---

# 11. Rendering Surface

Create one transparent WebGL canvas inside the existing overlay.

Conceptually:

```text
<div id="avatar-layer">
    <canvas id="avatar-canvas"></canvas>

    <div id="avatar-ui-layer">
        speech bubble
    </div>
</div>
```

Renderer:

```text
WebGLRenderer({
    alpha: true,
    antialias: appropriate
})
```

Clear alpha remains transparent.

Do not create an opaque scene background.

---

# 12. Canvas Strategy

Do NOT create a literal full-resolution 4K render target if the avatar occupies only a few hundred pixels.

Prefer an avatar viewport/scissored renderer that covers:

```text
avatar bounds
+
reasonable motion/animation padding
```

inside the overlay.

The surrounding overlay remains regular transparent DOM.

This reduces:

* fill-rate
* GPU composition cost
* unnecessary rendering

---

# 13. Avatar Model Position

Avatar logical position is expressed in overlay/shell coordinates:

```text
x
y
```

plus:

```text
anchor
```

Recommended anchor:

```text
bottom-center of avatar
```

This makes positioning intuitive:

```text
position = where feet touch desktop
```

---

# 14. User-Visible Size

Do not store size only as Three.js scale.

Canonical setting:

```text
small
medium
large
custom
```

Suggested approximate standing heights:

```text
Small     ~180 px

Medium    ~260 px

Large     ~360 px
```

Exact appearance depends on model proportions.

---

# 15. Built-In Models

Initial installation should bundle a small curated set.

Shipped today (2026-12-12): the package-owned AppMage models registered by
`AvatarModelRegistry` (`appmage-spark-v2`, the default, and `appmage-halo`),
stored under `apps/desktop-shell/assets/avatar/models/`. The earlier plan to
bundle third-party sample models was never carried out; an unshipped
`sample-a` entry was removed. A new built-in model must ship its
asset and license in the package, and `tests/package-boundary.test.js`
checks every built-in resolves to a real package file.

Do not bundle twenty models.

Three distinct choices are enough initially.

---

# 16. Model Registry

`AvatarModelRegistry` provides:

```text
id

displayName

preview image

vrm resource

VRM version

recommended scale

recommended camera framing

license metadata

builtIn
```

Example conceptually:

```json
{
  "id": "sample-a",
  "displayName": "Avatar A",
  "resource": "...",
  "builtIn": true
}
```

---

# 17. User-Imported VRM

Settings exposes:

```text
Import Avatar…
```

using the existing AppMageOS file chooser.

Allowed:

```text
.vrm
```

No raw browser file input.

---

# 18. Imported Model Storage

Imported avatars should be copied into managed user data:

```text
~/.local/share/appmage/avatar/models/
```

or equivalent AppMage user-state location.

Do not leave persistent runtime dependence on an arbitrary removable file.

---

# 19. Model Validation

Before installing:

```text
AvatarModelValidator
```

checks:

* valid glTF/VRM container
* supported VRM version
* parse success
* file-size limit
* geometry count
* vertex count
* texture count
* maximum texture dimensions
* animation data limits
* malformed URI/reference handling
* no arbitrary external asset fetching

---

# 20. Imported Asset Network Rule

Imported VRMs must be self-contained or resolve only to validated local packaged resources.

Do not automatically fetch:

```text
https://...
http://...
```

resources referenced by an imported model.

---

# 21. License Metadata

VRM models can contain usage/license metadata.

Display it in:

```text
Avatar Details
```

where present.

Example:

```text
Creator
License
Commercial usage
Redistribution
Modification
```

Do not enforce arbitrary legal policy from model metadata as executable behavior; treat it as user-visible metadata.

Built-in models require explicit AppMage redistribution permission.

---

# 22. Model Loading

Flow:

```text
settings selects avatar
       ↓
AvatarController
       ↓
VrmModelLoader
       ↓
validate resource
       ↓
GLTFLoader
       +
VRMLoaderPlugin
       ↓
VRM runtime
```

`VrmModelLoader` owns Three.js loading APIs.

---

# 23. Loading UX

Switching avatars:

```text
old avatar remains visible
         ↓
load new model asynchronously
         ↓
new model fully ready
         ↓
short crossfade
         ↓
dispose old model
```

Never show a blank desktop for several seconds.

If new model fails:

```text
keep previous avatar
```

and show an AppMage notification/dialog only if necessary.

---

# 24. Model Disposal

When replacing/disabling avatar, correctly release:

* geometry
* materials
* textures
* animation clips/mixers
* spring-bone runtime
* Three.js object references

No gradual GPU memory leak from switching characters.

---

# 25. Avatar Animation Format

Prefer VRMA for portable semantic animations.

Use:

```text
@pixiv/three-vrm-animation
```

The library provides VRM Animation loading and generation of Three.js animation clips suitable for VRM humanoids.

---

# 26. Built-In Animation Pack

Ship a small, polished, permissively licensed animation set.

Initial target:

```text
idle-neutral.vrma

idle-relaxed.vrma

wave.vrma

listen.vrma

thinking.vrma

speaking.vrma

working.vrma

success.vrma

surprised.vrma

sleep.vrma

walk.vrma
```

Not every model needs bespoke animation files.

VRM humanoid retargeting is the reason for choosing VRMA.

---

# 27. Semantic Animation States

The public state machine understands:

```text
idle

listening

thinking

speaking

working

success

error

attention

sleeping

moving
```

These names are stable AppMage contracts.

Animation filenames are not.

---

# 28. Animation Mapping

Example:

```text
idle
    → idle-neutral.vrma

thinking
    → thinking.vrma

speaking
    → speaking.vrma

success
    → success.vrma
```

If a selected avatar later provides custom animations:

```text
model-specific mapping
```

may override defaults.

---

# 29. Missing Animation Fallback

If:

```text
success.vrma
```

cannot load:

fallback:

```text
happy expression
+
idle animation
```

The avatar should never freeze because a nonessential animation asset is missing.

---

# 30. Animation Mixer

`AvatarAnimationController` owns:

```text
THREE.AnimationMixer
```

No unrelated component touches mixer actions.

---

# 31. Animation Transitions

Never abruptly snap between normal states.

Use cross-fades.

Example:

```text
idle
  ↓ 200–400 ms blend
thinking
```

and:

```text
thinking
  ↓
speaking
```

Transition time can be animation-specific.

---

# 32. One-Shot vs Loop Animations

Loop examples:

```text
idle
listening
thinking
speaking
working
sleeping
```

One-shot examples:

```text
wave
success
surprised
```

After a one-shot animation:

```text
return to previous semantic state
```

unless another command arrived.

---

# 33. Animation Command Queue

Prevent chaos from:

```text
wave
success
wave
thinking
happy
```

arriving simultaneously.

Use:

```text
AvatarAnimationStateMachine
```

with priorities.

Example priority:

```text
dragging/moving

explicit user action

speaking

attention

semantic state

idle
```

---

# 34. Natural Idle Behaviour

Idle should feel alive without being distracting.

Combine:

```text
gentle breathing

tiny posture movement

occasional weight shift

blink

subtle head movement

occasional gaze change
```

Do NOT constantly wave, bounce or wander.

---

# 35. Blink Controller

VRM provides procedural blink expressions.

`AvatarBlinkController` handles:

```text
blink

blinkLeft

blinkRight
```

Typical behavior:

```text
random interval approximately 2–6 seconds
```

with human-like variation.

Avoid perfectly periodic blinking.

---

# 36. Blink Suppression

During expressions that explicitly override blink according to VRM metadata:

respect:

```text
overrideBlink
```

Do not force the procedural blink on top.

The VRM expression model explicitly provides override semantics for blink, mouth and look-at.

---

# 37. Look-At

VRM 1.0 defines a formal LookAt system for animating gaze toward a target.

Implement:

```text
AvatarLookAtController
```

---

# 38. Default Gaze Behaviour

When idle:

```text
softly follow pointer occasionally
```

not:

```text
eyes glued to cursor 100% of the time
```

Recommended:

* modest smoothing
* limited angular range
* small delay
* occasionally return gaze forward

This feels less uncanny.

---

# 39. Active Gaze

When avatar is interacted with:

```text
look toward pointer/user
```

more directly.

When speech bubble appears:

```text
briefly look toward bubble/content area
```

then back toward the user.

---

# 40. Pointer Tracking

Use shell overlay pointer coordinates.

Do not subscribe to expensive global input streams unnecessarily.

Only update gaze at a controlled cadence.

---

# 41. Facial Expressions

VRM preset expressions include:

```text
happy

angry

sad

relaxed

surprised

neutral
```

plus procedural mouth/blink/look expressions.

Use:

```text
AvatarExpressionController
```

---

# 42. Expression API

Conceptually:

```text
setExpression("happy", 0.7)

clearExpression("happy")

resetExpressions()
```

Expressions can be blended when model metadata permits it.

---

# 43. Semantic Expression Mapping

Suggested defaults:

```text
idle
   → relaxed 0.1

thinking
   → neutral

speaking
   → neutral/relaxed

success
   → happy 0.7

error
   → sad 0.3

attention
   → surprised 0.4
```

Keep expressions subtle.

Do not make the avatar melodramatic.

---

# 44. Spring Bones

Allow `three-vrm` spring-bone simulation for:

* hair
* clothes
* accessories

But expose quality control.

If performance becomes poor:

```text
reduce update rate
```

rather than removing the feature universally.

---

# 45. User Movement

Avatar must be draggable.

Mouse/touch press on avatar:

```text
begin drag
```

Move:

```text
avatar follows pointer
```

Release:

```text
settle
remember position
```

---

# 46. Drag vs Click Detection

Do not trigger avatar click action after a drag.

Threshold:

```text
movement > few pixels
```

means drag.

Short press without movement means click.

---

# 47. Movement Model

Avatar has two types of movement:

### User placement

```text
drag avatar anywhere
```

### Animated movement

```text
moveTo(target)
```

for later Agent behavior/demo controls.

---

# 48. Animated Movement

For movement across screen:

```text
current position
      ↓
calculate safe path
      ↓
play walk/move animation
      ↓
translate avatar smoothly
      ↓
stop
      ↓
return to semantic animation
```

The system does not need full pathfinding initially.

---

# 49. Movement Modes

Setting:

```text
Movement

Subtle
Full
None
```

### None

Avatar remains at remembered position.

### Subtle

Small localized movement/leaning only.

### Full

Explicit commands may move it around desktop.

Default:

```text
Subtle
```

---

# 50. Movement Bounds

Never move avatar:

* entirely outside visible workspace
* behind panel where impossible to interact
* under shell popovers
* onto inaccessible monitor geometry

Keep a configurable minimum visible region.

---

# 51. Safe Desktop Areas

`AvatarPositionController` should be informed of:

* work area
* panel bounds
* dock bounds
* open menu/popover bounds
* dialog bounds
* virtual keyboard bounds if applicable

Movement attempts to avoid these areas.

---

# 52. Menu Interaction

Because menus already render in the same overlay:

avatar must yield to menu bounds.

If a menu opens where avatar currently sits:

```text
avatar does not jump instantly
```

Instead either:

* menu renders above avatar, or
* avatar subtly shifts only if interaction becomes impossible

Menus always have higher hit-testing priority.

---

# 53. Existing Overlay Input Region

This is an important shell requirement.

The full-screen transparent window must not become fully interactive simply because the avatar exists.

GTK's `gdk_surface_set_input_region()` allows mouse events outside specified reactive regions to pass to surfaces below.

Extend the existing overlay's region manager.

---

# 54. Unified Overlay Interaction Regions

Conceptually:

```text
OverlayInteractionRegionManager

    menu regions
      +
    popover regions
      +
    avatar hit region
      +
    speech bubble region

      ↓

combined GDK input region
```

Do NOT have Avatar code independently overwrite the existing menu input region.

---

# 55. Avatar Hit Region

Do not simply use the entire canvas rectangle if the canvas has large transparent margins.

Approximate interactive bounds around visible avatar.

Initially:

```text
tight rectangular bounds
```

is sufficient.

Later optional:

```text
alpha/shape-aware hit testing
```

if worthwhile.

---

# 56. Input Region Updates

Update shell input region only when:

```text
avatar position changes

avatar size changes

bubble opens/closes

menu bounds change
```

Do not continuously submit GDK input-region updates every animation frame.

---

# 57. Click Action

Initial avatar click can show a tiny avatar control bubble.

Until AI runtime exists:

```text
Avatar

Wave
Speak
Sound
Move
Change Avatar
Hide
```

This doubles as a pleasant demo/debug interface.

Later `Ask Agent` replaces/extends it.

---

# 58. Right-Click Menu

Use existing AppMage context menu system.

Initial:

```text
Wave

Play Animation >
Expression >

Speak Test
Play Sound

Move to >
    Bottom Right
    Bottom Left
    Center

Change Avatar

Avatar Settings

Hide Avatar
```

This makes the avatar visibly useful/testable even before AI exists.

---

# 59. Speech Bubble

Build:

```text
AvatarSpeechBubble
```

as a normal AppMage overlay component.

It is not rendered inside WebGL.

---

# 60. Bubble Position

Bubble anchors intelligently:

```text
above
left
right
```

depending on available screen space.

Never let text render off-screen.

---

# 61. Bubble Content

For this avatar-only phase:

```text
plain text

short action buttons
```

No arbitrary HTML.

Later agent can provide structured content.

---

# 62. Bubble Size

Keep short messages compact.

Example:

```text
┌─────────────────────────┐
│ Hello! I'm ready.       │
└─────────────────────────┘
             avatar
```

Long content:

```text
truncate/limit
```

because full AI conversation belongs in the future Agent application.

---

# 63. Bubble Lifetime

Modes:

```text
temporary
persistent-until-click
speech-duration
```

Speaking bubble should remain through speech and disappear shortly afterward unless pinned.

---

# 64. Sound Support

Avatar should be able to play short non-speech sounds.

Create:

```text
AvatarSoundController
```

---

# 65. Bundled Sound Pack

Optional subtle sounds:

```text
greeting

attention

success

error

notification
```

Do not use cartoon noises constantly.

Default sounds should be restrained.

---

# 66. Sound Command

Public API:

```text
playSound(soundId, options)
```

Options:

```text
volume

interruptPrevious

spatialHint
```

No AI dependency.

---

# 67. Avatar Sound Setting

Settings:

```text
Character Sounds
On / Off
```

Default can be:

```text
On
```

with conservative volume.

Speech has a separate toggle.

---

# 68. Audio Output

Avatar sound should use normal browser/WebKit audio output and therefore AppMageOS/PipeWire system routing.

Do not create another audio device manager.

---

# 69. Speech Architecture

Speech support belongs to the avatar subsystem, but **speech synthesis provider logic is not hard-wired**.

Use:

```text
AvatarSpeechController
```

with inputs such as:

```text
audio source
text
optional viseme timeline
```

---

# 70. Speech Request

Conceptually:

```json
{
  "text": "Hello, welcome to AppMageOS.",
  "audio": "...",
  "visemes": [],
  "showBubble": true
}
```

A request may contain:

```text
audio only

text + audio

text + visemes + audio
```

---

# 71. Current Avatar-Only Talking

Before AI migration, support talking in two ways.

### Mandatory

Bundle one or more tiny test voice/audio samples.

Example:

```text
"Hello. Welcome to AppMageOS."
```

This lets us test:

* sound
* speech state
* mouth movement
* bubble timing

with zero provider dependency.

### Optional

If `speechSynthesis` works in the exact AppMageOS WebKit build, expose:

```text
Speak Test…
```

and allow typed text to be synthesized locally.

WebKitGTK added speech-synthesis support years ago, but the feature depends on how WebKitGTK was built and supporting speech dependencies, so this must be treated as a capability test rather than assumed.

---

# 72. Do Not Block on Browser TTS

The avatar is complete even if:

```text
speechSynthesis
```

is not currently enabled.

The permanent speech contract accepts externally generated audio.

Later AppMage AI/TTS can simply feed that contract.

---

# 73. Speech States

Flow:

```text
request received
      ↓
prepare
      ↓
speaking animation starts
      ↓
audio starts
      ↓
lip sync
      ↓
audio ends
      ↓
mouth returns neutral
      ↓
speaking animation fades
      ↓
previous state restored
```

---

# 74. Lip Sync Architecture

Use:

```text
AvatarLipSyncController
```

not ad-hoc animation callbacks.

---

# 75. Lip Sync Priority

Support three levels.

### Level 1 — Viseme Timeline

Best:

```text
audio
+
timestamped phoneme/viseme sequence
```

Maps directly into:

```text
aa
ih
ou
ee
oh
```

---

# 76. VRM Mouth Presets

VRM 1.0 explicitly defines these procedural lip-sync expressions:

```text
aa

ih

ou

ee

oh
```

for application-generated lip sync.

This is the primary face interface.

---

# 77. Viseme Format

Define an AppMage-neutral timeline now.

Example concept:

```json
[
  {
    "timeMs": 0,
    "viseme": "aa",
    "weight": 0.7
  },
  {
    "timeMs": 90,
    "viseme": "ih",
    "weight": 0.5
  }
]
```

Do not make it OpenAI/Gemini/any-provider-specific.

---

# 78. Level 2 — Audio Analysis

If no visemes exist:

```text
audio
 ↓
AvatarAudioAnalyser
 ↓
energy/envelope
 ↓
mouth opening
```

Use WebAudio `AnalyserNode` only after an AppMage WebKit smoke test.

WebKitGTK exposes WebAudio support settings, historically enabled by default in supported builds.

---

# 79. Amplitude Lip Sync

Do not just map:

```text
volume → aa
```

at full strength.

Smooth it:

```text
RMS/energy

noise gate

attack

release

clamp

mouth weight
```

Then vary between several mouth forms modestly.

This looks much better than mechanical open/close.

---

# 80. Level 3 — Speaking Animation Fallback

If audio analysis is unavailable:

```text
speaking animation
+
gentle procedural aa/ih mouth cycling
```

This remains visibly alive.

Speech playback must never fail because lip sync did.

---

# 81. Lip Sync and Expressions

Respect VRM:

```text
overrideMouth
```

semantics.

If an active facial expression blocks mouth control:

do not fight it with lip-sync weights.

---

# 82. Mouth Reset

On:

```text
speech end

speech cancel

audio failure

avatar hide

model change
```

immediately/faded-reset:

```text
aa = 0
ih = 0
ou = 0
ee = 0
oh = 0
```

Never leave mouth frozen open.

---

# 83. Speech Cancellation

`speak()` returns/creates a speech session.

Support:

```text
cancelSpeech()
```

Cancellation:

* stops audio
* stops lip sync
* hides timed bubble
* resets expression
* returns to previous avatar state

---

# 84. Sound vs Speech Priority

Speech has priority over incidental character sound.

If avatar begins speaking:

```text
cancel/defer greeting chirp
```

Do not mix multiple character sounds chaotically.

---

# 85. Settings Integration

For now, add only an **Avatar** section under the existing AI Settings area.

Do NOT build the full Agent settings UI yet.

Example:

```text
AI
 └── Avatar
```

---

# 86. Avatar Settings UX

Recommended:

```text
Avatar

[ Enable Avatar                         ○/● ]

Character

 ┌──────────┐ ┌──────────┐ ┌──────────┐
 │ preview  │ │ preview  │ │ preview  │
 │ Avatar A │ │ Avatar B │ │ Avatar C │
 └──────────┘ └──────────┘ └──────────┘

[ Import VRM… ]


Appearance

Size
Small     Medium     Large


Behaviour

Movement
None      Subtle     Full

Follow Pointer
○/●

Lip Sync
○/●

Speech Bubble
○/●

Character Sounds
○/●


Position

[ Reset Position ]


Preview

[ Wave ]
[ Think ]
[ Speak Test ]
```

Keep it compact.

---

# 87. Avatar Selection UX

Selecting a model should immediately update the shell avatar.

No Save/Apply button needed unless Settings conventions require it.

Selection:

```text
click avatar
   ↓
load
   ↓
preview
   ↓
setting persists
```

---

# 88. Settings Preview

The actual shell avatar can serve as the preview.

There is no need to create a second 3D renderer inside Settings.

This saves RAM/GPU.

When user clicks:

```text
Wave
```

Settings calls:

```text
AgentAvatarController.playAnimation("wave")
```

and the real avatar waves.

---

# 89. Settings Character Thumbnail

Use pre-generated static thumbnails.

Do NOT render three live Three.js avatar previews simultaneously.

That is unnecessary GPU usage.

---

# 90. Enable/Disable

When:

```text
Enable Avatar = Off
```

perform:

```text
hide avatar

stop animation frame loop

stop blink timers

stop audio

destroy/release VRM model

release renderer resources where appropriate

remove avatar interaction region
```

The existing overlay remains because the shell needs it for menus.

---

# 91. Disable Does Not Remove Settings

Remember:

```text
selected model

position

size

movement setting
```

so re-enabling restores the user's avatar.

---

# 92. Position Persistence

Persist:

```text
monitor/work-area identity

normalized horizontal position

normalized vertical position
```

rather than only physical pixels.

This handles resolution changes better.

---

# 93. Default Position

First enable:

```text
bottom-right work area
```

with safe padding from:

* panel
* dock
* screen edge

This is familiar and unobtrusive.

---

# 94. Multi-Monitor

If the overlay architecture spans multiple displays:

remember which display the avatar belongs to.

If that display disappears:

```text
move to primary/current monitor
```

Never strand avatar off-screen.

---

# 95. Avatar Movement Between Monitors

Not required initially.

User dragging across monitors may be supported if the existing overlay geometry naturally permits it.

Otherwise migration can happen on release/regrab.

Do not turn this into a blocker.

---

# 96. Screen Changes

Respond to:

```text
resolution change

scale-factor change

panel resize

monitor attach/remove
```

by clamping avatar back into valid work area.

---

# 97. Lock Screen

Avatar must not remain rendered over the lock/security surface.

On lock:

```text
hide avatar

stop rendering

stop avatar audio
```

Restore after unlock according to setting.

---

# 98. Screen Off

When outputs are blanked:

```text
stop render loop completely
```

No reason to animate an invisible character.

---

# 99. Workspace Changes

Default:

avatar belongs to the shell, not a workspace.

So:

```text
change workspace
```

avatar remains.

This reinforces that it is the OS assistant, not an application object.

---

# 100. Fullscreen Applications

Setting/initial policy:

```text
hide avatar over exclusive/fullscreen video/game
```

or reduce to edge presence.

I recommend:

```text
automatically hide in fullscreen apps
```

unless avatar is actively interacting.

User can later override.

Do not place a character over movies by default.

**As built (2026-12-17):** `OsSystemOverlay.updateAvatarCover()` applies the shared rule
`fullscreenCovers()` (`desktop-shell/src/client/FullscreenWindows.js`) to the window list and
compositor state it already receives; there is no second detection. The avatar is hidden, with
its click region, while a full-screen window is in front on the current workspace of the
overlay's output: the same moment the compositor covers the panel and dock. Another screen's
full-screen window does not hide it. It shows over the full-screen window while the Assistant's
pill is out, while the Assistant has it do something (and 4 s after), and after an explicit
`show` until the full screen ends. An avatar the person hid, or that stepped out for arranged
windows, is not brought back. The overlay is one surface that follows the active output,
so the avatar is on one screen at a time.

**Known limit in 0.3 (accepted 2026-12-17):** with two screens, the avatar does not move to the
free one. While the film's screen is the active output, the overlay is there too, so the avatar is
hidden and the other screen shows none. It is visible again when the full screen ends, or when a
screen with nothing full screen becomes the active output.

---

# 101. Do-Not-Disturb

When DND/focus mode is active:

```text
avatar remains visible if user wants
```

but suppress:

* unsolicited sounds
* attention animation
* speech bubble popups

User interaction still works.

---

# 102. Reduced Motion

Respect AppMageOS accessibility preference.

If Reduce Motion is enabled:

```text
no walking

minimal idle motion

no bouncing

slow/subtle transitions

blinking preserved

lip sync preserved
```

---

# 103. Rendering Frame Scheduler

Use:

```text
AvatarFrameScheduler
```

rather than unconditional:

```text
requestAnimationFrame(renderForever)
```

---

# 104. Active Frame Rates

Suggested targets:

### Moving / speaking / major animation

```text
60 FPS maximum
```

### Normal idle

```text
24–30 FPS
```

### Almost static idle

Potentially:

```text
12–20 FPS
```

if spring bones and visual quality remain acceptable.

### Hidden

```text
0 FPS
```

---

# 105. Adaptive Rendering

If frame cost exceeds budget:

`AvatarRenderQualityController` may reduce:

* internal pixel ratio
* shadow quality
* spring simulation cadence
* antialiasing

before reducing app responsiveness.

The avatar must never make the desktop sluggish.

---

# 106. Device Pixel Ratio

Cap avatar renderer pixel ratio.

For a 250px-tall avatar on a HiDPI monitor, rendering at extreme device pixel ratios is wasteful.

Suggested maximum:

```text
1.5–2.0
```

after visual testing.

---

# 107. Lighting

Use very simple avatar lighting.

Example:

```text
ambient/hemisphere light

single soft directional light
```

Do not implement cinematic multi-light scenes.

The avatar has to sit naturally over arbitrary desktop backgrounds.

---

# 108. Shadows

Do NOT enable expensive full dynamic floor shadows initially.

There is no actual 3D ground plane.

Instead optional:

```text
small CSS/2D soft contact shadow
```

under feet.

This can make the character feel grounded at negligible cost.

---

# 109. Camera

Use a fixed perspective/orthographic-ish framing appropriate for full-body avatar.

Camera is managed by:

```text
AvatarCameraController
```

not model-specific UI code.

---

# 110. Model Framing

On model load:

calculate humanoid bounds.

Normalize apparent height.

Model metadata may override:

```text
camera offset

scale

feet offset
```

so wildly different VRMs still look consistent.

---

# 111. Animation Root Motion

Do not blindly allow VRMA root motion to relocate the character inside Three.js independently of shell position.

Separate:

```text
body animation
```

from:

```text
desktop movement
```

For walk:

* animation provides walking pose
* `AvatarMovementController` moves desktop x/y

This keeps logical position correct.

---

# 112. Avatar Click Bounds During Animation

Avatar may wave/stretch outside normal body bounds.

Give the interactive rectangle modest padding.

Do not recompute exact skeletal bounds every frame.

---

# 113. Context Bubble vs Speech Bubble

Do not combine them into one giant class.

```text
AvatarSpeechBubble
```

displays avatar speech/status.

```text
AvatarContextMenu
```

is the shell context menu invoked by right-click.

---

# 114. Demo Controls

Until AI exists, the avatar needs to be enjoyable/testable.

Settings/right-click should allow:

```text
Idle

Wave

Think

Listen

Work

Celebrate

Sleep

Happy

Surprised

Speak Test

Play Sound

Move Left

Move Right

Return Home
```

This proves all runtime capabilities.

---

# 115. Developer Debug Surface

Development builds may expose:

```text
Avatar Debug
```

showing:

* FPS
* model ID
* VRM version
* animation
* semantic state
* expression values
* mouth values
* spring bones enabled
* render dimensions

Do not expose this in normal user UI.

---

# 116. Logging

Use existing AppMageOS logger.

No:

```text
console.log
console.warn
console.error
```

in AppMage avatar code.

Log:

```text
component

modelId

operation

animation

duration

errorCode
```

Never spam frame-by-frame logging.

---

# 117. Third-Party Console Noise

If Three.js/three-vrm emits unavoidable development warnings, leave library internals alone.

Do not globally replace `console`.

AppMage-authored code itself uses AppMage logger.

---

# 118. Error Isolation

If avatar renderer crashes/fails:

```text
overlay menus MUST continue working
```

The avatar layer must not take down the entire shell overlay.

Catch failures at the avatar subsystem boundary.

---

# 119. Model Load Failure

If built-in/current model fails:

fallback:

```text
previous working model
```

or:

```text
default built-in model
```

If all fail:

disable avatar gracefully.

Never crash system UI.

---

# 120. WebGL Failure

If WebGL unavailable:

```text
Avatar unavailable
```

should be logged/displayed in Settings.

Menus and overlay remain fully functional.

Do not implement software 3D fallback for 0.2.

---

# 121. Audio Failure

If sound fails:

avatar animation continues.

If TTS fails:

bubble can still show text.

If lip sync fails:

speech still plays.

Every subsystem degrades independently.

---

# 122. Asset Packaging

Bundle:

```text
avatar models

VRMA animation pack

sound effects

test speech sample

static preview thumbnails
```

inside AppMageOS immutable application assets.

No CDN.

No first-run download.

---

# 123. Lazy Loading

Do NOT load Three.js/VRM assets when avatar is disabled.

When avatar enabled:

```text
overlay initializes normally
       ↓
lazy import avatar-engine bundle
       ↓
load selected VRM
```

Menus should not pay avatar startup cost.

---

# 124. Lazy Animation Loading

Core:

```text
idle
```

loads immediately.

Less common animations may load lazily:

```text
success
sleep
wave
```

but all are local.

Cache after first use.

---

# 125. Asset Size Budget

Keep initial bundled avatar package disciplined.

Targets should be established after actual model measurements.

General rule:

* compressed textures
* reasonable resolution
* avoid unnecessarily huge textures
* only a few models
* only essential animations/sounds

Do not ship hundreds of MB just for the assistant character.

---

# 126. Security Boundary

The avatar renderer does not need:

* Accounts Authority
* keyring
* Mail
* Contacts
* Chat
* filesystem
* shell execution
* `os-cfg`

Its current permissions are effectively:

```text
read bundled/imported avatar assets

render

play permitted audio

receive semantic commands

write avatar settings through settings service
```

Nothing more.

---

# 127. Imported Model Limits

Suggested initial limits should be conservative, e.g.:

```text
VRM package size ceiling

texture dimension ceiling

total texture memory estimate

vertex count ceiling
```

Exact values should be tuned using the bundled samples.

Reject unreasonable models with a clear native dialog:

```text
This avatar is too large to use safely.

The model exceeds AppMageOS avatar limits.
```

---

# 128. No Model Scripts

VRM/glTF extension metadata is data.

Do not support arbitrary:

```text
JavaScript plugins

external scripts

custom executable extensions
```

from avatar packages.

---

# 129. Settings Persistence

Use the existing AppMageOS settings service.

Suggested logical keys:

```text
ai.avatar.enabled

ai.avatar.modelId

ai.avatar.size

ai.avatar.position

ai.avatar.movement

ai.avatar.followPointer

ai.avatar.lipSync

ai.avatar.speechBubble

ai.avatar.sounds

ai.avatar.hideFullscreen
```

Follow existing naming/config conventions rather than inventing a separate avatar JSON file if Settings already has a canonical mechanism.

---

# 130. Settings Live Updates

Settings changes propagate:

```text
Settings
   ↓
existing settings event system
   ↓
AgentAvatarController
```

No polling.

---

# 131. Avatar Enable Lifecycle

```text
setting enabled
      ↓
lazy load engine
      ↓
load selected model
      ↓
load idle animation
      ↓
restore position
      ↓
show
      ↓
begin idle loop
```

---

# 132. Avatar Disable Lifecycle

```text
setting disabled
      ↓
cancel speech
      ↓
stop audio
      ↓
remove input region
      ↓
stop animations
      ↓
dispose model
      ↓
release GPU objects
      ↓
hide avatar DOM
```

No extra shell window is destroyed because none was created.

---

# 133. Shell Restart

After shell restart:

if:

```text
ai.avatar.enabled = true
```

restore avatar.

Do not require Settings to be opened first.

---

# 134. Upgrade Safety

Built-in model/animation IDs must remain stable across updates.

If a previously selected built-in is removed:

fallback to default model.

Imported avatars remain user data.

---

# 135. Public Avatar Control Contract

Even though AI isn't being integrated now, establish the contract correctly.

Future caller API:

```text
avatar.setState("thinking")

avatar.play("wave")

avatar.expression("happy", 0.7)

avatar.moveTo({
    x,
    y
})

avatar.speak({
    text,
    audio,
    visemes
})

avatar.showBubble(...)
```

This is the only bridge the future Agent runtime needs.

---

# 136. No Direct Renderer Access

Future AI code MUST NOT receive:

```text
VRM object

Three.js scene

bones

AnimationMixer

canvas
```

It receives the semantic controller.

This keeps avatar models interchangeable.

---

# 137. Position Command Safety

Even an explicit caller cannot request:

```text
x = -100000
```

and lose the avatar.

`AvatarPositionController` validates/clamps all movement.

---

# 138. Sound Command Safety

External caller selects:

```text
registered sound ID
```

or a validated permitted speech/audio resource.

Do not allow arbitrary filesystem URLs through:

```text
playSound("/etc/...")
```

---

# 139. Speech Queue Policy

Initial:

one active speech at a time.

New speech can:

```text
queue

or

interrupt
```

depending on request.

Default semantic behavior later:

```text
agent response
→ interrupt prior response
```

But implement generic queue now.

---

# 140. Sound Mixing

Use separate buses conceptually:

```text
speech

character sounds
```

When speech begins:

duck/suppress character sounds.

Normal system audio continues according to PipeWire/WebKit behavior.

---

# 141. Volume

Avatar setting:

```text
Avatar Volume
```

optional later.

Initially use:

```text
Character Sounds On/Off
```

and normal system output volume.

Avoid bloating Settings immediately.

---

# 142. First-Run Experience

Do not show a wizard.

Avatar default can be:

```text
Off
```

or enabled according to AppMageOS product decision.

AI Settings simply exposes:

```text
Enable Avatar
```

Turning it on immediately brings the selected/default character onto desktop.

---

# 143. Recommended Initial Default

For Technical Preview:

I recommend:

```text
Avatar = Off by default
```

because this is initially a new/experimental shell feature.

Settings makes it easy to enable.

Later, when agent capability is mature, AppMageOS can reconsider the default.

---

# 144. First Avatar Interaction

When enabled for the first time:

avatar may:

```text
fade in

wave once

show:
"Hi! You can move me anywhere."
```

Then remain quiet.

Do not repeatedly replay onboarding.

---

# 145. Sound On First Enable

A tiny subtle appearance sound is acceptable.

Do not auto-speak unexpectedly unless user explicitly clicked:

```text
Speak Test
```

or onboarding is deliberately designed to include it.

---

# 146. Settings Test Speech

Button:

```text
Speak Test
```

should:

```text
show bubble

play bundled sentence

animate speaking body

lip-sync mouth

return to idle
```

This gives us an end-to-end acceptance test without AI.

---

# 147. Suggested Bundled Test Sentence

Something simple:

```text
Hello. Welcome to AppMageOS.
```

Use an audio asset with rights appropriate for redistribution.

No cloud request.

---

# 148. Settings Wave Test

```text
Wave
```

calls:

```text
avatar.playAnimation("wave")
```

and returns to idle.

---

# 149. Settings Thinking Test

```text
Think
```

temporarily:

```text
setState("thinking")
```

for several seconds then idle.

This makes it easy to visually validate state transitions.

---

# 150. Performance Acceptance

Measure avatar enabled vs disabled.

Required:

### Disabled

```text
no avatar render loop

no Three.js bundle loaded if never enabled

no avatar GPU resources
```

### Idle

low, stable CPU/GPU usage.

### Speaking/moving

smooth without noticeable shell/input slowdown.

---

# 151. Overlay Responsiveness Acceptance

While avatar animates:

* menus open instantly
* context menus remain responsive
* application input outside avatar works normally
* dragging windows remains smooth
* panel remains responsive

If avatar impacts shell responsiveness significantly, it is not ready.

---

# 152. Input Passthrough Acceptance

Test:

```text
click application button beneath empty overlay
```

must work.

```text
click avatar
```

must target avatar.

```text
click speech bubble
```

must target bubble.

```text
click menu
```

must target menu.

This is one of the most important shell tests.

---

# 153. Movement Acceptance

Test:

```text
drag avatar around screen

release

position persists

restart shell

position restored
```

Also:

```text
change resolution
```

avatar stays visible.

---

# 154. Animation Acceptance

For each built-in avatar:

```text
idle

wave

thinking

listening

speaking

working

success

sleep
```

must load/play without broken limbs or major retargeting problems.

---

# 155. Face Acceptance

For each built-in avatar:

```text
blink

lookAt

happy

sad

relaxed

surprised

aa

ih

ou

ee

oh
```

test available presets.

If optional preset absent:

fallback gracefully.

---

# 156. Lip-Sync Acceptance

Test three paths where possible:

### Bundled viseme timeline

```text
audio + visemes
```

### Audio analyser

```text
audio only
```

### Procedural fallback

```text
audio with analyser disabled
```

All must end with neutral mouth.

---

# 157. Sound Acceptance

Verify:

```text
play sound

stop sound

speech overrides sound

mute setting works

output follows system audio device
```

---

# 158. Speech Acceptance

Bundled test:

```text
Speak Test
```

must:

* transition to speaking
* show bubble
* play audio
* lip sync
* blink naturally
* preserve body animation
* finish
* return to idle
* hide bubble

---

# 159. Model Switch Acceptance

Switch:

```text
A → B → C → A
```

repeatedly.

Verify:

* no GPU growth
* animations still work
* settings persist
* current position unchanged
* no overlay crash

---

# 160. Imported Avatar Acceptance

Test:

```text
valid VRM 1.0

valid VRM 0.x

corrupt VRM

oversized VRM

VRM with huge texture

VRM missing some expression presets
```

No invalid model may destabilize the shell.

---

# 161. Lock/Unlock Acceptance

```text
avatar visible

lock screen

avatar disappears/render stops

unlock

avatar restores
```

No avatar should appear over security UI.

---

# 162. Fullscreen Acceptance

Play fullscreen video/open fullscreen app.

Default:

```text
avatar hides
```

Exit fullscreen:

```text
avatar returns
```

without reloading model if memory policy permits.

---

# 163. Settings Acceptance

Changing:

```text
Enable

Avatar

Size

Movement

Follow Pointer

Lip Sync

Speech Bubble

Sounds
```

updates live.

No shell restart.

---

# 164. Failure Acceptance

Simulate:

```text
VRM load failure

animation load failure

WebGL context loss

audio failure
```

Menus and shell overlay remain operational.

---

# 165. Implementation Phases

## Phase 0 — Existing Overlay Audit

Before coding avatar:

identify:

```text
overlay DOM/root

current z-order

current transparent window implementation

current menu region/input passthrough mechanism

shell settings event mechanism

shell logger
```

Reuse them.

Do not create parallel infrastructure.

---

## Phase 1 — Static VRM Smoke Test

Inside existing overlay:

```text
transparent renderer

one built-in VRM

correct alpha

correct size

correct z-order

correct click-through
```

No animation sophistication yet.

---

## Phase 2 — Componentized Runtime

Create:

```text
AgentAvatarController

VrmAvatarRenderer

ModelRegistry

LifecycleController

PositionController

FrameScheduler
```

Move smoke-test code into proper architecture.

---

## Phase 3 — Animation

Add:

```text
VRMA

state machine

idle

wave

thinking

speaking

working

success
```

---

## Phase 4 — Natural Behaviour

Add:

```text
blink

lookAt

subtle idle variation

expressions

spring bones
```

---

## Phase 5 — Interaction

Add:

```text
drag

position persistence

input-region integration

context menu

speech bubble

movement
```

---

## Phase 6 — Sound and Speech

Add:

```text
sound controller

bundled speech sample

speech state

lip-sync

audio analyser fallback
```

Smoke-test optional WebKit speech synthesis separately.

---

## Phase 7 — Settings

Add:

```text
AI → Avatar

enable

character selection

import VRM

size

movement

look-at

lip-sync

bubble

sounds

preview buttons
```

---

## Phase 8 — Lifecycle / Performance

Implement:

```text
fullscreen hiding

lock hiding

screen-off suspension

frame throttling

resource disposal

GPU quality control
```

---

## Phase 9 — Compatibility Test

Test all:

```text
built-in models

animations

input passthrough

speech

model imports

settings

monitor/resolution changes

shell restart

failure cases
```

---

# 166. Explicit Anti-Patterns

Implementations MUST NOT:

### ❌ Create another GTK window

Use the existing overlay.

### ❌ Create another WebView

Use the existing overlay WebView/content layer.

### ❌ Put VRM code into the main overlay/menu class

Create an isolated avatar subsystem.

### ❌ Make the full transparent overlay consume clicks

Maintain/extend native GDK input regions.

### ❌ Let avatar overwrite menu input regions

Use one shared interaction-region manager.

### ❌ Use raw Three.js from Settings

Settings calls AvatarController.

### ❌ Render multiple live avatar previews in Settings

Use static thumbnails.

### ❌ Create one giant avatar class

Separate renderer, movement, animations, facial control, audio, lip sync, settings and UI.

### ❌ Hard-code animations into AI logic

Use semantic states.

### ❌ Require AI runtime

Avatar must fully demo without any AI.

### ❌ Require cloud TTS

Bundle a test speech sample; future TTS feeds the same interface.

### ❌ Let speech synthesis availability block avatar

It is optional.

### ❌ Require external network resources

Models, animations and demo sounds are local.

### ❌ Allow imported VRMs to fetch arbitrary remote dependencies

Validate and contain them.

### ❌ Render continuously while hidden

0 FPS when invisible.

### ❌ Render whole-screen WebGL at unnecessary resolution

Use bounded/scissored avatar viewport.

### ❌ Let avatar appear above lock/permission/security UI

Never.

### ❌ Use `console.log`

Use AppMageOS logger.

### ❌ Use browser alert/confirm

Use existing AppMageOS dialogs if any avatar flow requires one.

### ❌ Use raw browser file input

Import VRM using AppMageOS file chooser.

---

# 167. Definition of Done

The avatar feature is complete when:

1. User opens:

```text
Settings → AI → Avatar
```

2. Turns on:

```text
Enable Avatar
```

3. A polished 3D character appears on the desktop without creating another native window/WebView.

4. User can choose between bundled avatars.

5. User can import a `.vrm`.

6. User can drag avatar anywhere and its position persists.

7. Avatar:

```text
breathes
blinks
looks around
looks toward user/pointer
```

naturally.

8. User can press:

```text
Wave
```

and see a proper animation.

9. User can press:

```text
Think
```

and see a thinking state.

10. User can press:

```text
Speak Test
```

and see:

```text
speech bubble
+
speaking animation
+
audible voice
+
lip-synced mouth
```

11. User can trigger character sounds.

12. Empty transparent areas still pass clicks to applications below.

13. Menus/popovers always render and receive input above the avatar.

14. Avatar hides over lock screen and according to fullscreen policy.

15. Avatar has negligible cost when disabled and low cost when idle.

16. A malformed imported avatar cannot crash the shell.

17. No AI runtime is required for any of the above.

---

# 168. Final Architectural Contract

The finished subsystem should look like:

```text
Existing AppMageOS Overlay
            │
            ├── Menu Layer
            ├── Popover Layer
            │
            └── AgentAvatarLayer
                     │
                     ▼
             AgentAvatarController
                     │
        ┌────────────┼─────────────┐
        ▼            ▼             ▼
 VrmRenderer   AnimationSystem   SpeechSystem
        │            │             │
        ▼            ▼             ▼
 three-vrm        VRMA        Audio/Lip Sync
        │
        ▼
    VRM Model


Settings → AI → Avatar
            │
            ▼
 AgentAvatarController
```

And later, when the AI agent is implemented:

```text
Agent Runtime
      │
      ▼
AgentAvatarController
```

is simply connected above it.

**Nothing in the avatar implementation needs to be rewritten.**

---

# 169. Product Principle

Native mapping ownership: `OsSystemOverlay.render()` maps the shared
native surface once before constructing `AgentAvatarLayer`. Avatar first-enable
must not independently call native visibility/keyboard-mode configuration: doing
so after a cold start reset an active Agent popup and made its commands fail.
Avatar geometry continues through the existing interaction-region manager, which
defers to open menus/popovers. No separate window or input-region system is added.

The avatar should feel alive but never demand attention.

It should be:

> present when useful, quiet when not, delightful when interacted with.

Movement should communicate state, not become visual noise.

Speech should feel like a capability, not an interruption.

And because it lives in the existing AppMageOS overlay rather than another application window, it should feel like **part of the operating system itself** rather than another program floating on top.
