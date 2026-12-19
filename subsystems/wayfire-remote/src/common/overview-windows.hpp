#pragma once

// Which windows the workspace overview shows. One predicate for both the
// window list (appmage-remote describe_target, DesktopWindowRpc.getWorkspaceState) and
// the windows-only workspace pictures (workspace_layers_node_t), so a picture never
// shows a window the overview does not list: on a test laptop an unlisted shell surface
// was drawn as a black box in an empty workspace's thumbnail (2026-12-16).

#include <wayfire/view.hpp>

#include <string>

namespace appmage
{
// Hosted applications share the native shell's app id, but their title carries the
// stable AppMage window identity suffix. Only the shell's own surfaces and the desktop
// are left out; filtering every com.appmage.shell view would also drop Browser windows.
inline bool overview_lists_view(wayfire_view view)
{
    if (!view || !view->is_mapped())
    {
        return false;
    }

    const auto app_id = view->get_app_id();
    const bool hosted_app = view->get_title().find(" - AppMageOS - ") != std::string::npos;
    return !((app_id == "com.appmage.shell" && !hosted_app) || app_id == "org.appmage.desktop");
}
} // namespace appmage
