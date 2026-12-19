# libsoup3

This override uses the [Arch 3.8.1-1 recipe](https://gitlab.archlinux.org/archlinux/packaging/packages/libsoup3/-/raw/3.8.1-1/PKGBUILD)
from the 2026-11-30 snapshot, upstream recipe SHA-256
`f6039593585df2f2d48703a26d411e1309c058cf94832b3c4d7799a37ca5d218`.
Keep Arch's Git tag and BLAKE2 checksum. Local release 1.1 adds two patches.

- 0001-h2-reuse.patch lets the Browser use established HTTP/2 connections for submissions while preventing transport and 421 replay of non-idempotent methods.
- 0002-h2-post-test.patch checks reuse, explicit fresh connections, a dropped connection after the server receives a POST and a 421 response on loopback.

The dedicated Browser service opts in with `APPMAGE_SOUP_H2_REUSE=1`.
The desktop shell and its embedded Browser keep upstream behavior.
Run the upstream suite with the switch enabled and the focused tests with
it disabled. Drop the override when upstream passes the same reuse and
single-submission checks without the switch. It is rebuilt together with
WebKit ([WebKit WebRTC spec](../../project/docs/architecture/specs/webkit-webrtc.md)).
