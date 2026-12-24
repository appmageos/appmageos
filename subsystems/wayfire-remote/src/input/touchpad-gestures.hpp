#pragma once

#include <wayfire/plugins/ipc/ipc-method-repository.hpp>

namespace wf
{
namespace touchpad
{
/**
 * Touchpad gestures from a phone. The virtual-pointer protocol has none, so appmage-remote-inputd
 * brings them here and they enter Wayfire as those of a pointer device: its plugins (vswipe) and the
 * window under the pointer (pointer-gestures protocol) get them as from a real touchpad.
 *
 * IPC, one gesture at a time, cancelled when the client that began it disconnects:
 *   appmage/touchpad-gesture {gesture: "swipe"|"pinch", phase: "begin"|"update"|"end"|"cancel",
 *                             fingers (begin), dx, dy, scale (update)}
 * dx/dy are pixels since the last update; scale is relative to the beginning.
 */
class gestures_t
{
  public:
    static gestures_t& instance();
    void init(wf::ipc::method_repository_t *ipc);
    void fini();
};
} // namespace touchpad
} // namespace wf
