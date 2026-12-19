#pragma once

#include "surface-slot.hpp"
#include <wayfire/scene-operations.hpp>
#include <wayfire/toplevel-view.hpp>

namespace wf
{
namespace surface_host
{

class surface_view_controller_t
{
  public:
    static surface_view_controller_t& instance();

    bool attach_view_to_slot(std::shared_ptr<surface_slot_t> slot, wayfire_view view);
    bool update_geometry(std::shared_ptr<surface_slot_t> slot, const wf::geometry_t& new_local_geom);
    bool set_visibility(std::shared_ptr<surface_slot_t> slot, bool visible);
    void detach_view(std::shared_ptr<surface_slot_t> slot);

  private:
    surface_view_controller_t() = default;
};

} // namespace surface_host
} // namespace wf
