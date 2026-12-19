#pragma once
// A program that stops reading for a moment must not lose its connection. libwayland's server keeps at
// most 4 KB of unsent events per client unless told otherwise; moving the pointer over a busy window
// fills that (after the socket's own buffer) and the client is disconnected: "Data too big for buffer".
// 2026-12-18: the whole desktop shell ended that way while an app was installing on a slow USB disk.
// The queue grows only while a client is behind, so an idle or well-behaved client costs nothing.

#include <wayfire/core.hpp>
#include <wayland-server-core.h>

#include <cstddef>

namespace wf::client_queue
{
constexpr std::size_t MAX_UNSENT_BYTES = 1024 * 1024;

inline void allow_slow_clients()
{
    auto *display = wf::get_core().display;
    wl_display_set_default_max_buffer_size(display, MAX_UNSENT_BYTES);
    // Clients that connected before this plugin started.
    wl_client *client;
    wl_client_for_each(client, wl_display_get_client_list(display))
    {
        wl_client_set_max_buffer_size(client, MAX_UNSENT_BYTES);
    }
}
}
