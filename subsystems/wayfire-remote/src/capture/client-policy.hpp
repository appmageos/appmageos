// Which compositor protocols a client is offered, by where it runs. No Wayfire or wlroots here, so the
// decision has its own test (tests/client-policy-test.cpp, run by tests/test_wayland_client_policy.py).
#pragma once

#include <fstream>
#include <set>
#include <sstream>
#include <string>
#include <sys/types.h>

namespace appmage
{
// Everything a program in a container (a Linux, Windows or Android Box, a sandboxed app) is offered: showing
// windows, its own input while focused, ordinary copy and paste. Whatever is not here does not exist for it,
// so a protocol added later stays closed until someone decides. Never here: anything that injects input,
// reads or sets the clipboard without focus, captures the screen, lists or controls other windows, draws
// layers over the desktop or changes the displays.
inline const std::set<std::string> CONTAINER_GLOBALS = {
    "wl_compositor", "wl_subcompositor", "wl_shm", "wl_drm", "wl_seat", "wl_output", "wl_data_device_manager", "wl_fixes",
    "xdg_wm_base", "xdg_activation_v1", "xdg_wm_dialog_v1", "xdg_toplevel_icon_manager_v1", "xdg_system_bell_v1",
    "zxdg_decoration_manager_v1", "org_kde_kwin_server_decoration_manager", "zxdg_output_manager_v1",
    "zxdg_exporter_v1", "zxdg_exporter_v2", "zxdg_importer_v1", "zxdg_importer_v2", "gtk_shell1",
    "zwp_linux_dmabuf_v1", "zwp_linux_explicit_synchronization_v1", "wp_linux_drm_syncobj_manager_v1",
    "wp_viewporter", "wp_presentation", "wp_fractional_scale_manager_v1", "wp_single_pixel_buffer_manager_v1",
    "wp_content_type_manager_v1", "wp_tearing_control_manager_v1", "wp_alpha_modifier_v1", "wp_color_manager_v1",
    "wp_color_representation_manager_v1", "wp_cursor_shape_manager_v1", "wp_fifo_manager_v1", "wp_commit_timing_manager_v1",
    "zwp_primary_selection_device_manager_v1", "zwp_text_input_manager_v1", "zwp_text_input_manager_v3",
    "zwp_relative_pointer_manager_v1", "zwp_pointer_constraints_v1", "zwp_pointer_gestures_v1", "zwp_tablet_manager_v2",
    "zwp_idle_inhibit_manager_v1",
};

// How many PID namespaces deep a process is (the NSpid line, readable for every process); 0 when unknown.
inline int pid_namespace_depth(const std::string& proc, const std::string& pid)
{
    std::ifstream status(proc + "/" + pid + "/status");
    std::string line;
    while (std::getline(status, line))
    {
        if (line.rfind("NSpid:", 0) == 0)
        {
            std::istringstream ids(line.substr(6));
            std::string id;
            int depth = 0;
            while (ids >> id)
            {
                ++depth;
            }

            return depth;
        }
    }

    return 0;
}

// A Box and a sandboxed app have a PID namespace of their own; programs of the session and system services
// share the compositor's. (A user namespace says less: systemd gives one to an ordinary user service that only
// protects its files.) A process that cannot be told is treated as contained.
inline bool in_container(pid_t pid, const std::string& proc = "/proc")
{
    const int own = pid_namespace_depth(proc, "self");
    return (pid <= 0) || (own == 0) || (pid_namespace_depth(proc, std::to_string(pid)) != own);
}
}
