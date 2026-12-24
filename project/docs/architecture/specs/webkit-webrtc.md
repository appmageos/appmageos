---
title: WebKitGTK WebRTC package for the Browser and shell
description: Why and how AppMageOS rebuilds WebKitGTK with WebRTC, the pinned inputs, admission, acceptance and the engine defects found on the way.
guide: architecture
version: 1
last_updated: 2026-12-24
maturity: preview
---

# WebKitGTK WebRTC

Arch's stock WebKitGTK is built without WebRTC. AppMageOS rebuilds it, with
the matching Rice ICE library and libsoup3, so the Browser and the desktop
shell can make peer connections (remote desktop, calls). The packaging lives in
`mkosi.custom-packages/`; this page explains the inputs, how a build is
admitted and accepted, and the defects found while qualifying it.

## Package ownership

The override convention (`mkosi.custom-packages/README.md`) applies
before any sync or image build. Keep the pinned transformation, Dockerfile,
container entry point and ordered WebKit patches in
`mkosi.custom-packages/webkitgtk-6.0/`. Keep the Rice PKGBUILD and TCP patch
in `mkosi.custom-packages/librice/`. Every build stages the same
flat container inputs from these directories. The build, guest transport
and admission controls stay under `scripts/just/`. Relocation must preserve
the exact prepared PKGBUILD and every payload byte. The placement check
covers tracked and new non-ignored files, including host-only overrides
under `tools/custom-builds/`, which never enter the image.

## Upstream inputs

The 2026/11/30 mirror supplied webkitgtk-6.0 2.54.3-1. The cached package's
.BUILDINFO matches the [Arch PKGBUILD](https://gitlab.archlinux.org/archlinux/packaging/packages/webkitgtk-6.0/-/raw/2.54.3-1/PKGBUILD)
SHA-256 04a77a223ae73ef92b8f76d110260ed687dba36f6cd4fcc4276c93bda1b6f447.
It sets neither feature. [GTK defaults](https://github.com/WebKit/WebKit/blob/webkitgtk-2.54.3/Source/cmake/OptionsGTK.cmake)
enable MediaStream and Skia but disable ENABLE_WEB_RTC. The stock library
contains getUserMedia and API names, so a string search alone is misleading.
The shell already requests both settings in bridge.rs and external_app.rs.
Changing JavaScript settings cannot add a compiled-out peer connection.

[Dependencies](https://github.com/WebKit/WebKit/blob/webkitgtk-2.54.3/Source/cmake/GStreamerDependencies.cmake)
gate USE_GSTREAMER_WEBRTC on ENABLE_WEB_RTC. Enable both plus ENABLE_MEDIA_STREAM.
[Checks](https://github.com/WebKit/WebKit/blob/webkitgtk-2.54.3/Source/cmake/GStreamerChecks.cmake)
select GStreamer WebRTC >=1.20 with OpenSSL (4.1.0 in this snapshot), disabling LibWebRTC. Keep
libnice ICE and verify the [webrtcbin](https://gstreamer.freedesktop.org/documentation/webrtc/)
plugin, DTLS, SRTP, Opus, VP8 and H.264 decode at runtime. Preserve the Arch
Clang/lld, CET exception for JIT, GTK4, Skia and Wayland DMA-BUF path.
Keep stock Arch LTO policy for the baseline. Compare against
the stock image before changing JIT tiers or rendering defaults.
[Epiphany](https://github.com/GNOME/epiphany/blob/master/embed/ephy-embed-prefs.c)
requests MediaStream at runtime and relies on its distributor's engine.
[Nix packaging](https://github.com/NixOS/nixpkgs/blob/master/pkgs/by-name/we/webkitgtk_6_0/package.nix)
groups WebRTC dependencies under experimental features. Neither proves
working RTC on this pinned Arch build.

## Build and admission

Use just build-webkit --estimate on any x86-64 Docker host. Only after
approval use --build with a fresh output directory outside the source tree.
Resolve the shell builder's digest and archive mirror, check the PKGBUILD
before evaluating it, keep upstream source hashes and signature checks,
and take the versions from `scripts/just/webkit-admission.py`. Capture the package, SHA-256 and CMake cache.
Verify two independent builds and compare .BUILDINFO and payloads before
claiming bit reproducibility. A maintainer reviews and admits the main
package and its matching Rice dependency to .runtime/custom-packages/ for the existing mkosi.conf
PackageDirectories input in build-os.sh. Verify installed version and ABI.
Never add binaries to mkosi.extra. Remove the override once stock Arch passes
the same tests. No build, image, credential transfer or host creation is
implicit in preparing this recipe.

Refresh the pinned Arch release keys by full fingerprint before verification.
Require an unexpired public key and retain makepkg checksum and signature checks.

For 2.54.3 the 18 November 2026 signature uses
`013A0127AC9C65B34FFA62526C1009B693975393`. The project download and
Ubuntu keyserver initially showed an April 2026 expiry. The same key from
keys.openpgp.org carries renewed signatures through 19 April 2028. Keep
the expiry warning and renewal in the log. Admission depends on both
Arch-pinned SHA-256 and BLAKE2 digests matching the source.

## Build resources

A full WebKit build needs a large builder: about 200 GiB of free scratch space
and 128 GiB of RAM or more. Standard public CI runners have too little disk;
free CI can run the plan tests only. `just build-webkit --estimate` prints the
plan on any x86-64 Docker host. A build never starts implicitly, never retries
automatically, and keeps no tokens, signing keys or unrelated workspace in its
cache. Only a complete archive that matches its SHA-256 manifest and recipe is
accepted.

### Local admission

Only an explicit `just build-webkit --admit` retrieves the reviewed
private result. Prefer the pinned job's local result.tar, rejecting
symlinks and malformed content. Download only on absence. Verify the
archive digest on the staged copy before extraction. Validate
all three package digests, metadata, exact Rice dependency and libsoup3
dependency before any install. Serialize admission, link Rice, libsoup3
and WebKit in that order without clobbering any file and
roll back only newly linked files on failure. Reject partial, changed,
symlinked and competing versions before mkosi. Report all three digests
or the stock selection. No automatic download or OS build on clean clones.

**Admission comes before the image build.** `scripts/build-os.sh` only checks
what is in `.runtime/custom-packages`. A partial, changed or older set stops it.
With no set at all it says "No local WebKit override. Using stock." and goes on,
and the image has the stock engine, without WebRTC and without our patches. So
an image that needs our engine starts with `just build-webkit --admit`, and the
build log has to name the three packages
(`project/workflows/image-build.md`).

## Acceptance

1. Inspect the CMake cache and dynamic linkage, run gst-inspect-1.0 on the
   required elements and confirm the stock-versus-rebuilt feature difference.
2. On test machines, inspect Browser and shell with os-cfg ui. On HTTPS
   check navigator.mediaDevices.getUserMedia with grant, denial and track
   stop. No persistent permission bypass. Test local peer data channel,
   offer/answer, ICE completion and teardown.
3. From Quick Settings and Browser connect to MageLink on another computer
   over direct ICE and forced TURN. Verify changing decoded frames, keyboard
   and pointer, reconnect, sound and clean session termination.
4. Compare three identical runs of startup time, idle and active RSS, CPU,
   GPU path, dropped frames and p95 input latency at 1080p. Investigate
   regressions above 10 percent before promotion. No runtime pass claimed.

### TURN URI constructor regression, 2026-12-14

In the test VM's 1.6 secure Browser context a bare TURN URI created a peer.
Both explicit UDP and TCP threw SyntaxError before signaling. The
existing shadow desktop showed closed ICE, signaling and connection
states with zero frames. Earlier offers belonged to other viewers.

In WebKitGTK 2.54.3, RTCPeerConnection.cpp line 558 searches the query
for a leading question mark already removed by URL.query(). The
nonzero not-found sentinel triggers the exception. For the 1.7 build
apply 0006 with the 0007 gathering fix. Keep the admitted 1.6 digests fixed.
Accept absent queries or a full case-insensitive match for
`transport=udp` or `transport=tcp` on TURN and TURNS. Reject empty,
extra, repeated and unsupported parameters. Preserve credentials,
scheme checks and transport selection. This intentionally limits
[RFC 7065 §3.1](https://www.rfc-editor.org/rfc/rfc7065#section-3.1)
to the two supported transports. Recheck the constructor in a built
engine before claiming runtime success. A parser test cannot prove relay
connectivity.

### TURN gathering crash (2026-12-14)

Three WebProcess crashes on 1.6 from Browser and Quick Settings share
the same Rice 0.4.3 fault. The matching ELF build ID
`1a38fbf665c5ee71bae8277737702b08562d44ef` maps 0x134dba to
`StunGatherer::new` via `ComponentMut::gather_candidates` and
`rice_component_gather_candidates`. WebKit 2.54.3 passes the socket count
for two arrays but supplies just one config per server. Rice consumes one
owned config per socket. Multiple interfaces can exhaust the config array.

At the WebCore boundary, pair each valid local TURN socket with every
server of matching client transport and IP family. Append both pointers
together, keep the local address alive through the call and transfer an
independent config copy per pair. Exercise zero, malformed, multi-interface,
multi-server and mixed transport inputs against the actual gathering block.
Verify both launch paths with direct and forced TURN, advancing frames,
keyboard, pointer, audio, reconnect and clean shutdown before admission.

### Relay negotiation and candidate selection (1.8 proposal)

In 1.7 a relay-only Browser session still selected a host pair. The
GStreamer ICE agent withheld those candidates from JavaScript but
added them to Rice. In relay-only mode skip non-relayed local candidates
before notifying either consumer. Keep all candidates in normal mode.
Confirm the selected local candidate is relayed and a session without
usable relays cannot silently connect directly.

The mesh relay challenges with an ordinary nonce and accepts short-lived
signed USERNAME credentials. Rice's required USERHASH mode rejects that
challenge. Test automatic negotiation with and without advertised RFC 8489
username anonymity. Retain message integrity checks, TLS configuration
and expiration. A relay without anonymity support can see the username
and on plain TURN it is visible in transit. This engine setting affects
all origins and needs maintainer review before admission.
Report both selected candidate types separately. A requested relay policy
is insufficient evidence of the selected path.

### ice-edge failure root cause: edge permissions, 2026-12-15

In `ice-edge` both sides gathered relay candidates, then the sender's ICE
failed at about 8 seconds. The cause is in the edge, not in WebKit or Rice.
Rice (turn-client-proto 0.7.1) sends CreatePermission with
XOR-PEER-ADDRESS port 0. [RFC 8656 §9](https://www.rfc-editor.org/rfc/rfc8656.html#section-9)
keys permissions by IP address and says the port "is ignored and may be any
arbitrary value". turn-rs 4.1.5 keys permissions by the peer allocation's
relay port, so it answered 403. Without a permission, Rice dropped every
Data indication from the libnice sender and no check could succeed. libnice
names the real port, so libnice to libnice through the same edge connected.

Host reproduction with the edge's new debug trace (`--log-level debug`):
two Rice agents built against the packaged appmage-librice 0.4.3-3, both
relay-only and requesting IPv4 plus IPv6 like WebKit, got
`create-permission signed peers=[edge:0] -> error 403` and failed. With the
fix they connect on loopback and on a non-loopback edge address.
ADDITIONAL-ADDRESS-FAMILY was not a factor: turn-rs grants the IPv4
allocation and Rice accepts it.

The edge now grants a signed CreatePermission for the peer IP, keeps it
tenant-scoped, and installs turn-rs's per-port permission when data first
goes to a same-tenant allocation. The edge has a regression test that fails with 403 on the old code. The
test VM reruns after this fix reached ICE connected, which led
to the second defect below.

### ice-edge second defect: relayed data reaches the wrong transport, 2026-12-15

In the test VM runs 4 and 5, ICE connected at about 1.2 seconds, but DTLS never
completed. The `sender-connection-state-connected` event at 40 seconds is
the fixture's no-data-channel guard tearing the call down, not progress.
The edge's per-router counters (`turn stats`) show the edge delivered
every packet:

- **To WebKit.** The libnice side relayed 26 packets to WebKit, none
  dropped, the largest 1203 bytes. These include the DTLS flights.
- **From WebKit.** WebKit sent only 12 Send indications, none larger than
  184 bytes. It never sent a DTLS reply.

The defect is in WebKit's `GStreamerIceStream.cpp`. Rice returns
application data in one of two ways:

- **Inline.** Data from a direct UDP peer comes back in
  `RiceStreamIncomingData.data`. WebKit pushes it to `rtpTransport`. This
  path works.
- **Queued.** Data that arrived over TURN, and all TCP data, is queued.
  `rice-proto` returns `have_more_data` and WebKit drains the queue with
  `rice_stream_poll_recv()`. This path is broken.

The queued path loses the data because Rice and GStreamer number
components differently:

- `rice_stream_poll_recv()` reports component 1, which is RTP in Rice.
- WebKit casts it directly to `GstWebRTCICEComponent`. GStreamer's enum
  starts at 0 (`GST_WEBRTC_ICE_COMPONENT_RTP = 0`), so 1 becomes
  `GST_WEBRTC_ICE_COMPONENT_RTCP`.
- `webkitGstWebRTCIceStreamFindTransport()` then creates a new RTCP
  transport. With rtcp-mux nothing links that transport's appsrc to DTLS,
  so every relayed DTLS flight is lost without an error.

STUN is handled inside Rice and never reaches this code, so ICE still
connects. This explains every observation: ICE connects, DTLS never does,
and WebKit only sends STUN-sized packets.

Host proof at the Rice boundary: libnice (ChannelData) sent to Rice
relay-only through the edge, using the packaged appmage-librice 0.4.3-3
with a probe on librice's receive path. All 200 × 1200-byte payloads
arrived through `rice_stream_poll_recv()` with `component_id=1`. None came
back inline. librice itself passes the number through as a Rice component,
so its own harness was never affected.

`0010-webkit-turn-recv-component.patch` maps Rice component 1 to RTP and 2
to RTCP. It frees and skips any other id, and keeps draining the queue,
because `rice-proto` panics if the queue is not empty when the next
datagram arrives. The patch applies with `--fuzz=0` after 0001, 0002 and
0006–0009 on 2.54.3. The patch also fixes ICE-TCP data, which takes the
same queued path. It needs a WebKit rebuild, and
`recipe.sh`, the `Dockerfile` `COPY` line and the README must list it.
The live proof is `ice-edge`: DTLS connected and data-channel echo. It
passed with 1.9 (below).

### ice-edge passes with 1.9, 2026-12-16

WebKitGTK 2.54.3-1.9 with `0010`, appmage-librice 0.4.3-3 and the unchanged
libsoup3 3.8.1-1.1 passed two `ice-edge` runs on real hardware with
relay-only candidates on both sides: ICE and DTLS connected in under a second,
the data channel opened and echoed both ways, and 500 frames were decoded at
100 s, with nothing dropped by the edge. WebKit now returns full-size DTLS and
RTCP through the relay. A page with a canvas video track and a data channel
still stalls in ICE checking; the same happens with the earlier 1.5 libraries,
so it is not a 1.9 regression and is followed up separately. Browser-to-remote
desktop over forced TURN and the performance comparison remain open.

### A page finds no camera while the computer is busy, 2026-12-23

A website that asks for the camera or for the screen gets it while the computer is under load, too.

WebKitGTK 2.54.5 gives the desktop portal 10 ms for each answer (`DesktopPortal.cpp`,
`s_dbusCallTimeout`; upstream main is the same on this date). On a test machine under load
`OpenPipeWireRemote` took 5.8 to 13.8 ms. The page then got `OverconstrainedError` in six of six tries, and
nobody was asked anything. `0019-webkit-portal-timeout.patch` (2.54.5-1.2) waits up to 1 s.

- The calls block. They run in the web process, so a portal that does not answer holds up that process, with every
  tab in it, and not the Browser's window. The waits add up: about 2 s at worst for the camera.
- 1 s covers every call with that constant: the camera's `IsCameraPresent` and `OpenPipeWireRemote`, and the
  screen's `version`, `CreateSession`, `SelectSources`, `Start` and `OpenPipeWireRemote`. None of them waits
  for the person: the person's answer comes later, as a signal without a limit.
- The first start of the portal is not part of it. It happens while WebKit connects, with D-Bus's own limit.
- Closing a screen session keeps its 100 ms: the request is sent by then.

Acceptance: in a fresh Browser on a loaded machine a page gets the camera in five of five tries and shares the
screen ten times in a row, a "no" in the Browser's question gives no camera, a video plays and ordinary browsing works.

### A muted live video stays black, 2026-12-23

A muted video that shows a live picture (camera, shared screen or canvas) shows it from the start, like one with
sound. A call shows people their own picture this way.

In WebKitGTK 2.54.5 the player does not know yet that it plays a live stream while its pipeline is created. It then
treats the muted video as one that nobody sees, suspends it and never resumes it. `0020-webkit-mediastream-player.patch`
(2.54.5-1.3) is upstream 149aa30da8b4 (327013@main) without a change: the player looks at the stream it was given.

- Only `MediaPlayerPrivateGStreamer::isMediaStreamPlayer()` changes. Ordinary videos and pages with sound have no
  stream, so nothing is different for them.
- A muted live video that is off the screen is no longer suspended, as in upstream.

Acceptance: camera, screen and canvas, each muted and not muted, show their picture in ten of ten fresh Browsers and
in ten streams in a row in one Browser. An ordinary video and a page with sound play as before, and memory does not
keep growing during a minute of a muted live video.

### Camera and sharing stop after the Browser window is reopened, 2026-12-23

A page gets the camera and shares the screen no matter which windows and tabs were closed before. When the portal refuses with
an error, the page is told "no"; it never stands still.

The desktop portal looks up the running process behind a request by the `instance-id` in `/.flatpak-info`. WebKitGTK
2.54.5 makes that file's content once (`createFlatpakInfo()`), so all later web processes, and the D-Bus proxies the
portal sees as the callers, carry the name of the first one, the Browser window's own frame. After its end every request fails with "Unable to pidfd".
Upstream main is the same on this date.

- `0021-webkit-portal-instance.patch` (2.54.5-1.4) makes the content for every process, and the proxy names the web
  process that it works for, as in Flatpak. That name is in the process's own `bwrapinfo.json` already.
- `0022-webkit-portal-error.patch` (2.54.5-1.4): `accessCamera()` threw away the error of `AccessCamera` and waited
  for a signal that never comes, using a whole processor. The error now ends the wait as a refusal.
- The build gives a patched file its old time back when its content is that of the last build. A warm build then
  compiles only what a new or changed patch touches (an addition for speed; the digests are checked as before).

Acceptance: open the Browser, close its window, open it again: a page then gets the camera, and sharing the screen
works. With the portal's camera request refused, the page gets an error at once.

### Admission of 2.54.5-1.4, 2026-12-24

2.54.5-1.4 (job e0b23644018d) is the engine of 0.3.1. It passed a review and these live tests (–: no result recorded).

| Test | Virtual machine, stand-in camera | Laptop, real camera |
| --- | --- | --- |
| Live video, muted and not muted | canvas 20 of 20, camera 21 of 21 | 640x360, 98 pictures, not black, changing |
| Camera under load | 5 of 5 | – |
| Browser window closed and reopened | 3 of 3 | camera listed after two reopened windows |
| Portal refuses or is stopped | an error within about 2 s | – |
| Question open for 40 s, then allowed | works | – |
| Second page asks after the first was closed | works | – |
| Remembered answers | Allow and Block hold | Block |
| Fresh starts | 32 first page loads without a crash | 26 of 26 |

Known and open:

- Sharing the screen with a website is unreliable with the stock capture program ("started frame without buffer"),
  with older engines too. First share in a fresh Browser with moving content on the laptop: 6 of 20 with 2.54.5-1.4,
  8 of 10 with the engine of 0.3.0. In the virtual machine: 0 of 4, and 0 of 3 with 2.54.5-1.1. So the sharing part of
  the acceptance above is not met, and these numbers do not show whether the engine has a part in the difference.
- Two Browser aborts were seen earlier. Their cause is unknown; they did not happen again in these tests.
