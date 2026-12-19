# Rice ICE library

This is ystreet/librice v0.4.3, packaged as
appmage-librice 0.4.3-2. The WebKit rebuild ([WebKit WebRTC spec](../../project/docs/architecture/specs/webkit-webrtc.md))
stages this PKGBUILD and patch together in its Rice build stage.
The 1.6 and 1.7 builds retain this version and the same TCP lifetime test.

0001-rice-tcp-unref.patch adds the missing C release operation for TCP
socket references returned to WebKit. Drop when upstream provides the
matching release API and the consumer passes the socket lifetime tests.
Retire the entire override when the qualified WebKit backend no longer
requires this custom library.

The 1.8 trial uses 0.4.3-3. The mixed receive patch returns one result
at a time and rotates the preferred transport after a successful read.
Drop it when upstream passes the mixed UDP and TCP EOF regression as
well as both existing round-trip tests.
