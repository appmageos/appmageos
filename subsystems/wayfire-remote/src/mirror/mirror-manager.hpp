#pragma once

#include <wayfire/output.hpp>
#include <wayfire/plugins/ipc/ipc-method-repository.hpp>

namespace wf
{
namespace mirror
{
/**
 * Live mirrors: a scaled, live copy of a window or a workspace drawn by the
 * compositor at a rectangle that a shell surface reserves (dock hover previews,
 * workspace overview cards). No copy leaves the GPU, nothing is encoded.
 *
 * IPC (owned by the calling IPC client; removed when it disconnects):
 *   appmage/mirror-set    {id, view | workspace:{x,y}, output?, rect:{x,y,width,height}, fps?, opacity?,
 *                          windowsOnly? | desktop?}
 *     windowsOnly: only the workspace's listed windows, over transparency.
 *     desktop: only its wallpaper and shell background: live for the current workspace, otherwise the
 *       picture taken when that workspace was last left ("no picture of that desktop yet" before that).
 *   appmage/mirror-remove {id}
 *   appmage/mirror-clear  {}
 * `rect` is in output-local logical coordinates (what a full-output layer surface sees
 * as its client coordinates). Mirrors draw above every layer and take no input.
 */
class mirror_manager_t
{
  public:
    static mirror_manager_t& instance();
    void init(wf::ipc::method_repository_t *ipc);
    void fini();
    /** Keeps a picture of @workspace's desktop as it is now, as the user leaves it. */
    void workspace_left(wf::output_t *output, wf::point_t workspace);
};
} // namespace mirror
} // namespace wf
