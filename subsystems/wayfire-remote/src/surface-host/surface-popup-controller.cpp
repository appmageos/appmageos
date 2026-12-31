#include "surface-popup-controller.hpp"

namespace wf
{
namespace surface_host
{

surface_popup_controller_t& surface_popup_controller_t::instance()
{
    static surface_popup_controller_t inst;
    return inst;
}

void surface_popup_controller_t::init()
{
    // Ready for popup and modal dialog events
}

void surface_popup_controller_t::fini()
{
}

void surface_popup_controller_t::handle_child_dialog(wayfire_toplevel_view child, std::shared_ptr<surface_slot_t> slot)
{
    if (!child || !slot || !slot->host_view())
    {
        return;
    }

    // Elevate the child modal dialog to float over the parent host window
    child->set_toplevel_parent(slot->host_view());
}

} // namespace surface_host
} // namespace wf
