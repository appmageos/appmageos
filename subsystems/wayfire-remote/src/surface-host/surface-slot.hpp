#pragma once

#include <wayfire/core.hpp>
#include <wayfire/toplevel-view.hpp>
#include <wayfire/unstable/translation-node.hpp>
#include <wayfire/signal-definitions.hpp>
#include "surface-clip-node.hpp"

#include <chrono>
#include <memory>
#include <string>

namespace wf
{
namespace surface_host
{

enum class slot_state_t
{
    RESERVED,
    WAITING_CLAIM,
    CLAIMED,
    ATTACHED,
    HIDDEN,
    DESTROYED
};

struct surface_slot_t
{
    std::string slot_id;
    std::string token;
    uint32_t host_view_id = 0;
    wayfire_toplevel_view host_view = nullptr;
    wayfire_view bound_view = nullptr;

    std::shared_ptr<wf::scene::translation_node_t> container_node;
    std::shared_ptr<surface_clip_node_t> clip_node;
    wf::geometry_t local_geometry = {0, 0, 0, 0};
    wf::geometry_t host_resize_anchor_geometry = {0, 0, 0, 0};
    int host_resize_anchor_width = 0;
    int host_resize_anchor_height = 0;
    bool resize_with_host_x = false;
    bool resize_with_host_y = false;

    bool visible = true;
    bool focused = false;
    slot_state_t state = slot_state_t::RESERVED;

    std::chrono::steady_clock::time_point created_at;

    // Lifecycle connections on the bound view
    wf::signal::connection_t<wf::view_mapped_signal> on_mapped;
    wf::signal::connection_t<wf::view_unmapped_signal> on_unmapped;
    wf::signal::connection_t<wf::view_disappeared_signal> on_disappeared;

    // Host view geometry tracking for synchronized window movement
    wf::signal::connection_t<wf::view_geometry_changed_signal> on_host_geometry_changed;

    surface_slot_t(const std::string& id, const std::string& tok, uint32_t host_id)
        : slot_id(id), token(tok), host_view_id(host_id),
          created_at(std::chrono::steady_clock::now())
    {}

    bool is_expired(int timeout_seconds = 15) const
    {
        if (state != slot_state_t::RESERVED && state != slot_state_t::WAITING_CLAIM)
        {
            return false;
        }
        auto now = std::chrono::steady_clock::now();
        return std::chrono::duration_cast<std::chrono::seconds>(now - created_at).count() > timeout_seconds;
    }
};

} // namespace surface_host
} // namespace wf
