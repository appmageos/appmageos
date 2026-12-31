project('appmage-wayfire-remote', 'cpp',
  version: '0.1.0',
  default_options: ['cpp_std=c++17', 'warning_level=2'])

wayfire = dependency('wayfire')

sources = [
  'src/appmage-remote.cpp',
  'src/surface-host/surface-host-manager.cpp',
  'src/surface-host/surface-claim-manager.cpp',
  'src/surface-host/surface-view-controller.cpp',
  'src/surface-host/surface-clip-node.cpp',
  'src/surface-host/surface-input-controller.cpp',
  'src/surface-host/surface-popup-controller.cpp',
  'src/switcher/appmage-switcher.cpp',
  'src/mirror/mirror-manager.cpp',
  'src/events/event-stream.cpp',
  'src/input/touchpad-gestures.cpp',
  'src/outputs/mirror-shape.cpp',
  'src/outputs/window-return.cpp',
  'src/outputs/window-size.cpp',
  'src/keyboard/keyboard-layouts.cpp',
  'src/outputs/move-window.cpp',
  'src/outputs/arrangement-test.cpp',
  'src/outputs/picture-support.cpp',
  'src/outputs/workspace-mode.cpp',
  'src/outputs/workspace-protocol.cpp',
  'src/outputs/zone-drag.cpp',
]

shared_module('appmage-remote', sources,
  cpp_args: '-DAPPMAGE_SHELL_PATH="' + get_option('shell_path') + '"',
  dependencies: [wayfire, dependency('libdrm')],
  install: true,
  install_dir: wayfire.get_variable(pkgconfig: 'plugindir'))

# Window capture and capture privacy. Separate and not unloadable: wlroots cannot
# remove its protocol globals at runtime (see src/capture/appmage-capture.cpp).
shared_module('appmage-capture', ['src/capture/appmage-capture.cpp'],
  dependencies: [wayfire, dependency('libdrm'), dependency('pixman-1')],
  install: true,
  install_dir: wayfire.get_variable(pkgconfig: 'plugindir'))

# Screen magnifier and colour filters for the whole output, driven over IPC by
# Settings > Accessibility. Reads no wayfire.ini options, so it needs no metadata file.
shared_module('appmage-a11y', ['src/a11y/appmage-a11y.cpp'],
  dependencies: wayfire,
  install: true,
  install_dir: wayfire.get_variable(pkgconfig: 'plugindir'))
