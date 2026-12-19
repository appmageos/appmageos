#pragma once

#include <wayfire/plugins/ipc/ipc-method-repository.hpp>

namespace wf
{
namespace events
{
/**
 * Window list and input/window event stream for capture event logs, the avatar and
 * window identity.
 *
 *   appmage/list-views        -> {views: [view summary]}
 *   appmage/subscribe-input   {pointerHz?: 1-120 (default 30)} -> stream of
 *     appmage/pointer#  {x, y, output}                     (only when it moved)
 *     appmage/button#   {button, state, x, y}
 *     appmage/axis#     {orientation, delta, x, y}
 *     appmage/key#      {key, state, modifiers}  key is a name for non-text keys and
 *                        shortcuts (with Ctrl/Alt/Super), otherwise "char": typed
 *                        text is never reported
 *     appmage/view#     {change: mapped|unmapped|focused|geometry|minimized|title, view}
 *   Every event has `t`: CLOCK_MONOTONIC milliseconds, and global layout coordinates.
 */
class event_stream_t
{
  public:
    static event_stream_t& instance();
    void init(wf::ipc::method_repository_t *ipc);
    void fini();
};
} // namespace events
} // namespace wf
