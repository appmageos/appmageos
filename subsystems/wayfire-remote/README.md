# AppMage Wayfire Remote POC

This narrow Wayfire 0.11 plugin exposes compositor-owned capture-target
identity through the existing Wayfire IPC socket. It does not render, capture,
encode, inject input, or interact with PipeWire.

Methods:

- `appmage-remote/list-targets`
- `appmage-remote/get-target`
- `appmage-remote/select-target` with `{ "targetId": "..." }`

- `appmage/keyboard-state`, `appmage/set-keyboard-layout` (`index`, `next` or
  `latin`), `appmage/keyboard-configure`; event `appmage/keyboard-layout#`. See
  [Keyboard Layouts](../../project/docs/architecture/specs/keyboard-layouts.md).

Each target identifies an output, workspace set, and workspace coordinate. The
selection is intentionally metadata-only in the POC; the session broker uses
it to choose the standard xdg-desktop-portal-wlr/PipeWire capture source.

The plugin has been compiled against Wayfire 0.11 and validated in a nested
Wayfire compositor. With a two-column workspace grid it reported independent
stable targets for `(0,0)` and `(1,0)` without touching rendering or capture.

Build both POC artifacts with:

```bash
just build-remote-capture-poc
```

The native probe supports portal video and desktop audio modes:

```bash
run-portal-video-probe.py ./pipewire-capture-probe
./pipewire-capture-probe --audio-monitor
```
