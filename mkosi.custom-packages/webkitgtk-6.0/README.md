# WebKitGTK 6.0

This is the Arch webkitgtk-6.0 override: 2.54.5-1.1
is the candidate (not built yet), 2.54.3-1.9 is admitted. The recipe pins the Arch
PKGBUILD digest and enables GStreamer WebRTC with Rice. Since 2.54.5 Arch enables
WebRTC too, with its own librice; ours takes its place, because it carries our Rice
patches and the pinned package snapshot has no librice.
See the [WebKit WebRTC spec](../../project/docs/architecture/specs/webkit-webrtc.md).

- 0001-webkit-rice-sockets.patch releases the returned Rice socket references.
  Drop with the paired Rice change when upstream releases them correctly.
- 0002-webkit-rice-runloops.patch stops network and ICE loops on close and
  keeps the agent alive through pending DNS callbacks. Drop when upstream
  handles both shutdown and pending resolution safely.
- 0003-webkit-reload-expired.patch revalidates expired subresources on normal
  reload. Drop when the upstream reload fixture passes without it.
- 0004-webkit-h2-scheduling.patch raises the low-priority cap only for
  observed HTTP/2 origins. Drop when upstream schedules these efficiently.
- 0005-webkit-browser-warmup.patch exposes existing WebKit preconnect and
  process prewarming to the dedicated Browser. Drop when GTK exposes both
  operations or measurements no longer justify speculation.

- 0006-webkit-turn-transport.patch accepts explicit UDP and TCP TURN queries.
  Drop once upstream passes the URL regression.
- 0007-webkit-turn-pairs.patch pairs local sockets with owned TURN configs.
  Drop once upstream passes the multi-interface regression and live calls.

- 0008-webkit-turn-policy.patch negotiates username anonymity and excludes
  direct pairs in relay-only mode. Drop once both policy checks pass upstream.
- 0009-webkit-turn-close.patch retires only the closed TCP tuple. Drop when
  a TCP close leaves the shared receive source operational upstream.
- 0010-webkit-turn-recv-component.patch maps Rice's 1-based component ids to
  GStreamer's RTP/RTCP enum for queued (TURN and TCP) data, which otherwise
  reached an unlinked RTCP transport and was dropped. Drop once upstream
  delivers relayed DTLS in a relay-only call.
- 0011-webkit-fullscreen-button.patch moves the fullscreen button of a page's
  video from the top left to the end of the bottom controls bar, where other
  browsers put it. A video too narrow for it there keeps the top left place.
  Drop when the GTK controls put the button in the bottom bar upstream.
- 0012-webkit-styled-select.patch stops the GTK theme from painting its own
  button over a select whose background or border the page has set. Drop when
  a select with a dark background and white text is readable upstream.
- 0015-webkit-msaa-canvas-only.patch is upstream 70b9cf361204, adapted to
  2.54.3 and unchanged for 2.54.5. Without it every CSS filter is drawn with 8x antialiasing into
  buffers of nine times the normal size, which fills the graphics memory of
  a laptop and freezes the page for seconds. Drop with the first release
  that contains 329741@main.
- 0016-webkit-tile-height.patch is upstream ca1f3c88ef3e, adapted to the older
  folder. It makes layer tiles a multiple of 256 pixels high, so the graphics
  driver doesn't pad them. Drop with the first release that contains 329368@main.
- 0017-webkit-msaa-probe-purge.patch is upstream e4c677362420. It frees 9 MiB of
  graphics memory in every web process. Drop with the first release that
  contains 329888@main.
- 0018-webkit-hidden-page-memory.patch is ours and off by default: with
  WEBKIT_RELEASE_HIDDEN_PAGE_MEMORY set, a page gives back its filter and mask
  buffers 10 s after it is hidden, and at once when it is kept for going back.
  It is in the recipe so that one build can be measured with and without it.
  Drop it if the measurement shows no gain; otherwise remove the switch.

The 1.6 trial keeps the 1.5 Release and ThinLTO flags, adds the
[libsoup3 override](../libsoup3/README.md), and requires the Browser's
own process for opt-in. Recheck both optional exports, the admission
matrix and the rollback in the [spec](../../project/docs/architecture/specs/webkit-webrtc.md).

Recheck the 100-close descriptor and thread baseline and close-during-DNS
case after either removal. Retire both patches if a qualified replacement
backend bypasses Rice. Retire the override when stock passes the same
WebRTC gates.
