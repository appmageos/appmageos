#pragma once

#include "surface-slot.hpp"
#include <wayfire/core.hpp>
#include <wayfire/signal-definitions.hpp>
#include <wayfire/toplevel-view.hpp>

namespace wf
{
namespace surface_host
{

class surface_popup_controller_t
{
  public:
    static surface_popup_controller_t& instance();

    void init();
    void fini();

    void handle_child_dialog(wayfire_toplevel_view child, std::shared_ptr<surface_slot_t> slot);

  private:
    surface_popup_controller_t() = default;
};

} // namespace surface_host
} // namespace wf
