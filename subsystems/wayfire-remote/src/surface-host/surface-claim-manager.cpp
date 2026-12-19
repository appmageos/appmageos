#include "surface-claim-manager.hpp"
#include "surface-host-manager.hpp"
#include "surface-view-controller.hpp"
#include <wayfire/core.hpp>

namespace wf
{
namespace surface_host
{

surface_claim_manager_t& surface_claim_manager_t::instance()
{
    static surface_claim_manager_t inst;
    return inst;
}

void surface_claim_manager_t::init()
{
    on_view_pre_map = [this] (wf::view_pre_map_signal *ev)
    {
        handle_view_pre_map(ev);
    };
    wf::get_core().connect(&on_view_pre_map);
}

void surface_claim_manager_t::fini()
{
    on_view_pre_map.disconnect();
}

void surface_claim_manager_t::handle_view_pre_map(wf::view_pre_map_signal *ev)
{
    if (!ev || !ev->view)
    {
        return;
    }

    auto view = ev->view;
    std::string app_id = view->get_app_id();
    const std::string prefix = "appmage-embed:";
    if (app_id.rfind(prefix, 0) != 0)
    {
        return;
    }

    std::string token = app_id.substr(prefix.length());
    auto slot = surface_host_manager_t::instance().find_and_claim_slot(token, view->self());
    if (!slot)
    {
        return;
    }

    // Zero-Flash Pre-Map Contract:
    // Disable root node immediately before any rendering occurs
    view->get_root_node()->set_enabled(false);

    // Reparent under slot container
    surface_view_controller_t::instance().attach_view_to_slot(slot, view->self());
}

} // namespace surface_host
} // namespace wf
