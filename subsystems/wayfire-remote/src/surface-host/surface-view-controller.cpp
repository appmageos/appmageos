#include "surface-view-controller.hpp"
#include "surface-input-controller.hpp"
#include <wayfire/core.hpp>
#include <wayfire/scene-operations.hpp>
#include <wayfire/toplevel.hpp>
#include <wayfire/workspace-set.hpp>

namespace wf
{
namespace surface_host
{

surface_view_controller_t& surface_view_controller_t::instance()
{
    static surface_view_controller_t inst;
    return inst;
}

bool surface_view_controller_t::attach_view_to_slot(std::shared_ptr<surface_slot_t> slot, wayfire_view view)
{
    if (!slot || !view || !slot->container_node || !slot->clip_node)
    {
        return false;
    }

    slot->set_bound_view(view);

    // Detach from current parent in workspace scene
    if (view->get_root_node()->parent())
    {
        wf::scene::remove_child(view->get_root_node());
    }

    // Graft under slot container translation node
    wf::scene::add_front(slot->clip_node, view->get_root_node());

    // Mark role as UNMANAGED so workspace switchers and window rules do not treat it as a top-level window
    view->set_role(wf::VIEW_ROLE_UNMANAGED);

    // Configure initial logical geometry matching slot dimensions
    if (auto toplevel = wf::toplevel_cast(view))
    {
        toplevel->set_geometry({0, 0, slot->local_geometry.width, slot->local_geometry.height});
    }

    // Set enabled state based on slot visibility
    view->get_root_node()->set_enabled(true);
    set_visibility(slot, slot->visible);
    slot->state = slot->visible ? slot_state_t::ATTACHED : slot_state_t::HIDDEN;

    wf::scene::update(slot->container_node,
        wf::scene::update_flag::CHILDREN_LIST | wf::scene::update_flag::ENABLED);

    if (slot->visible)
    {
        surface_input_controller_t::instance().focus_slot(slot);
    }

    // Keep the toplevel in its workspace set. The workspace set supplies its
    // output, focus and transaction context even though its scene root is
    // visually parented below the SurfaceHost slot. Removing it makes
    // seat->focus_view() unable to retain keyboard focus and detaches resize
    // configures from normal toplevel transactions.
    slot->on_mapped = [slot] (wf::view_mapped_signal *ev)
    {
        if (ev && ev->view == slot->bound_view())
        {
            if (auto toplevel = wf::toplevel_cast(slot->bound_view()))
            {
                toplevel->set_geometry({0, 0, slot->local_geometry.width, slot->local_geometry.height});
            }
            if (slot->bound_view()->get_root_node()->parent() != slot->clip_node.get())
            {
                if (slot->bound_view()->get_root_node()->parent())
                {
                    wf::scene::remove_child(slot->bound_view()->get_root_node());
                }
                wf::scene::add_front(slot->clip_node, slot->bound_view()->get_root_node());
            }
            slot->bound_view()->get_root_node()->set_enabled(true);
            wf::scene::update(slot->container_node,
                wf::scene::update_flag::CHILDREN_LIST | wf::scene::update_flag::ENABLED | wf::scene::update_flag::GEOMETRY);
            if (slot->visible)
            {
                surface_input_controller_t::instance().focus_slot(slot);
            }
        }
    };
    view->connect(&slot->on_mapped);

    // Watch for view unmapping (process exit or destruction)
    slot->on_unmapped = [slot] (wf::view_unmapped_signal *ev)
    {
        if (ev && ev->view == slot->bound_view())
        {
            surface_view_controller_t::instance().detach_view(slot);
            slot->state = slot_state_t::DESTROYED;
        }
    };
    view->connect(&slot->on_unmapped);

    return true;
}

bool surface_view_controller_t::update_geometry(std::shared_ptr<surface_slot_t> slot, const wf::geometry_t& new_local_geom)
{
    if (!slot || !slot->container_node)
    {
        return false;
    }

    // translation_node_t::set_offset() deliberately does not damage the old or
    // new location. Damage both rectangles so pixels from the previous SPICE
    // buffer cannot survive a host resize as a stale strip.
    auto damage_parent = [&] (const wf::geometry_t& geometry)
    {
        if (slot->container_node->parent())
        {
            wf::scene::node_damage_signal damage;
            damage.region = geometry;
            slot->container_node->parent()->emit(&damage);
        }
    };
    damage_parent(slot->local_geometry);

    slot->local_geometry = new_local_geom;
    slot->container_node->set_offset({(double)new_local_geom.x, (double)new_local_geom.y});
    if (slot->clip_node)
    {
        slot->clip_node->set_size(new_local_geom.width, new_local_geom.height);
    }
    damage_parent(new_local_geom);

    if (slot->bound_view())
    {
        if (auto toplevel = wf::toplevel_cast(slot->bound_view()))
        {
            toplevel->resize(new_local_geom.width, new_local_geom.height);
        }
    }

    wf::scene::node_ptr updated_node = slot->clip_node;
    wf::scene::update(updated_node,
        wf::scene::update_flag::GEOMETRY | wf::scene::update_flag::INPUT_STATE);
    return true;
}

bool surface_view_controller_t::set_visibility(std::shared_ptr<surface_slot_t> slot, bool visible)
{
    if (!slot || !slot->container_node)
    {
        return false;
    }

    slot->visible = visible;
    // set_enabled() counts: it is said once per change, and to the place's own node. The view's count is raised by
    // several others, so taking one from it left the picture on the screen.
    if (slot->container_enabled != visible)
    {
        slot->container_enabled = visible;
        wf::scene::set_node_enabled(slot->container_node, visible);
    }

    slot->state = visible ? slot_state_t::ATTACHED : slot_state_t::HIDDEN;
    return true;
}

void surface_view_controller_t::detach_view(std::shared_ptr<surface_slot_t> slot)
{
    if (!slot)
    {
        return;
    }

    slot->on_host_geometry_changed.disconnect();

    if (slot->bound_view())
    {
        slot->on_mapped.disconnect();
        slot->on_unmapped.disconnect();
        slot->on_disappeared.disconnect();
        if (slot->bound_view()->get_root_node()->parent() == slot->clip_node.get())
        {
            wf::scene::remove_child(slot->bound_view()->get_root_node());
        }
        slot->set_bound_view(nullptr);
    }
}

} // namespace surface_host
} // namespace wf
