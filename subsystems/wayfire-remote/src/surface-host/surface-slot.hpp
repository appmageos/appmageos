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

    /** The window that shows the slot, or nullptr once the compositor no longer knows it. */
    wayfire_toplevel_view host_view() const
    {
        auto view = host_ref.lock();
        return view ? wf::toplevel_cast(wayfire_view(view.get())) : nullptr;
    }

    /** The view drawn in the slot, or nullptr once the compositor no longer knows it. */
    wayfire_view bound_view() const
    {
        return wayfire_view(bound_ref.lock().get());
    }

    void set_host_view(wayfire_toplevel_view view)
    {
        host_ref = view ? view->weak_from_this() : std::weak_ptr<wf::view_interface_t>{};
    }

    void set_bound_view(wayfire_view view)
    {
        bound_ref = view ? view->weak_from_this() : std::weak_ptr<wf::view_interface_t>{};
    }

    std::shared_ptr<wf::scene::translation_node_t> container_node;
    std::shared_ptr<surface_clip_node_t> clip_node;
    wf::geometry_t local_geometry = {0, 0, 0, 0};
    wf::geometry_t host_resize_anchor_geometry = {0, 0, 0, 0};
    int host_resize_anchor_width = 0;
    int host_resize_anchor_height = 0;
    bool resize_with_host_x = false;
    bool resize_with_host_y = false;

    bool visible = true;
    bool container_enabled = true; // what container_node was told last
    bool focused = false;
    slot_state_t state = slot_state_t::RESERVED;

    std::chrono::steady_clock::time_point created_at;

    // Lifecycle connections on the bound view
    wf::signal::connection_t<wf::view_mapped_signal> on_mapped;
    wf::signal::connection_t<wf::view_unmapped_signal> on_unmapped;
    wf::signal::connection_t<wf::view_disappeared_signal> on_disappeared;

    // The window that shows the slot is gone: the slot goes with it (surface_host_manager_t::release_slot)
    wf::signal::connection_t<wf::view_unmapped_signal> on_host_unmapped;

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

  private:
    // Never a plain pointer: a window can end at any time, also by a crash of its program.
    std::weak_ptr<wf::view_interface_t> host_ref;
    std::weak_ptr<wf::view_interface_t> bound_ref;
};

} // namespace surface_host
} // namespace wf
