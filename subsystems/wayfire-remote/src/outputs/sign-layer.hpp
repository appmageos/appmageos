#pragma once

#include "../capture/client-policy.hpp"
#include "under-lock.hpp"

#include <wayfire/output.hpp>
#include <wayfire/scene.hpp>
#include <wayfire/scene-operations.hpp>
#include <wayfire/util/log.hpp>
#include <wayfire/view.hpp>

#include <filesystem>
#include <string>
#include <system_error>

namespace wf::sign_layer
{
/** Whether the system's own shell opened this surface: any program may choose any app id. */
inline bool from_shell(wayfire_view view)
{
    auto *client = view->get_client();
    if (!client)
        return false;
    pid_t pid = 0;
    wl_client_get_credentials(client, &pid, nullptr, nullptr);
    if (appmage::in_container(pid))
        return false;
    std::error_code error;
    auto program = std::filesystem::read_symlink("/proc/" + std::to_string(pid) + "/exe", error).string();
    // An update replaces the file while the shell runs.
    const std::string deleted = " (deleted)";
    if ((program.size() > deleted.size()) && (program.compare(program.size() - deleted.size(), deleted.size(), deleted) == 0))
        program.resize(program.size() - deleted.size());
    return !error && (program == APPMAGE_SHELL_PATH);
}

/**
 * The small surface that says a remote session shows this desktop (RemoteSignSurfaces.js) stays above every other
 * one. A click brings the clicked surface to the front of its layer, so a full-screen Experience, which is in the same
 * layer, would cover it. It goes to the back of the lock layer: above every overlay, below the lock screen.
 * Only a layer surface (never a window) of the shell itself.
 */
inline void keep_on_top(wayfire_view view)
{
    if (!view || !view->get_output() || (view->get_app_id() != "appmage-remote-sign"))
        return;
    if ((view->role != wf::VIEW_ROLE_DESKTOP_ENVIRONMENT) || !from_shell(view))
    {
        LOGW("sign: a surface that is not the shell's own calls itself the sign of a remote session; it stays where it is");
        return;
    }
    wf::scene::remove_child(view->get_root_node());
    wf::under_lock::add(view->get_output(), view->get_root_node());
}
}
