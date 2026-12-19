#pragma once

#include "surface-slot.hpp"
#include <wayfire/core.hpp>
#include <wayfire/seat.hpp>

namespace wf
{
namespace surface_host
{

class surface_input_controller_t
{
  public:
    static surface_input_controller_t& instance();

    void init();
    void fini();

    bool focus_slot(std::shared_ptr<surface_slot_t> slot);
    bool unfocus_slot(std::shared_ptr<surface_slot_t> slot);

  private:
    surface_input_controller_t() = default;
    wf::signal::connection_t<wf::input_event_signal<wlr_pointer_button_event>> on_button_event;
};

} // namespace surface_host
} // namespace wf
