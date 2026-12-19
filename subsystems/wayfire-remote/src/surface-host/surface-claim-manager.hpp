#pragma once

#include "surface-slot.hpp"
#include <wayfire/core.hpp>
#include <wayfire/signal-definitions.hpp>

struct wlr_surface;

namespace wf
{

struct view_pre_map_signal
{
    wf::view_interface_t *view;
    struct wlr_surface *surface;
    bool override_implementation = false;
};

namespace surface_host
{

class surface_claim_manager_t
{
  public:
    static surface_claim_manager_t& instance();

    void init();
    void fini();

  private:
    surface_claim_manager_t() = default;

    wf::signal::connection_t<wf::view_pre_map_signal> on_view_pre_map;
    void handle_view_pre_map(wf::view_pre_map_signal *ev);
};

} // namespace surface_host
} // namespace wf
