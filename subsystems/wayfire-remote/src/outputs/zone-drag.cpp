#include "zone-drag.hpp"

#include <wayfire/core.hpp>
#include <wayfire/output.hpp>
#include <wayfire/output-layout.hpp>
#include <wayfire/plugins/common/preview-indication.hpp>
#include <wayfire/plugins/grid.hpp>
#include <wayfire/seat.hpp>
#include <wayfire/signal-definitions.hpp>
#include <wayfire/toplevel-view.hpp>
#include <wayfire/workarea.hpp>

#include <algorithm>
#include <cmath>

extern "C"
{
#include <wlr/types/wlr_keyboard.h>
}

namespace wf::zone_drag
{
namespace
{
/** The columns are those of WindowSlots.js (columnsOf). */
int columns_of(const wf::geometry_t& area)
{
    const double shape = double(area.width) / std::max(1.0, double(area.height));
    return shape >= 3 ? 4 : shape >= 2 ? 3 : 2;
}

wf::geometry_t zone_at(const wf::geometry_t& area, wf::point_t input)
{
    const int columns   = columns_of(area);
    const double across = std::clamp((input.x - area.x) / double(area.width), 0.0, 0.9999) * columns;
    const double down   = (input.y - area.y) / double(area.height);
    int first = int(across), last = first;
    const double within = across - first;
    if ((within < 0.15) && (first > 0))
    {
        --first;
    } else if ((within > 0.85) && (last < columns - 1))
    {
        ++last;
    }

    const double left   = std::round(area.x + double(area.width) * first / columns);
    const double right  = std::round(area.x + double(area.width) * (last + 1) / columns);
    const double middle = std::round(area.y + area.height / 2.0);
    const double top    = down > 0.8 ? middle : double(area.y);
    const double bottom = down < 0.2 ? middle : double(area.y + area.height);
    return {left, top, right - left, bottom - top};
}
}

struct zone_drag_t::impl
{
    std::shared_ptr<wf::preview_indication_t> preview;
    wf::output_t *shown_on = nullptr;

    void hide(wf::point_t at)
    {
        if (preview)
        {
            preview->set_target_geometry(wf::pointf_t{double(at.x), double(at.y)}, 0, true);
        }

        preview  = nullptr;
        shown_on = nullptr;
    }

    wf::signal::connection_t<wf::grid::grid_handle_move_signal> on_move = [this] (wf::grid::grid_handle_move_signal *ev)
    {
        const auto at = ev->input;
        const bool picks = (ev->operation != wf::grid::MOVE_OP_CLEAR_PREVIEW) &&
            (wf::get_core().seat->get_keyboard_modifiers() & WLR_MODIFIER_SHIFT);
        if (!picks)
        {
            hide(at);
            return;
        }

        const auto zone = zone_at(ev->output->workarea->get_workarea(), at);
        // Away from every edge, so that the grid plugin shows and does nothing of its own.
        const auto screen = ev->output->get_relative_geometry();
        ev->input = {int(screen.width / 2), int(screen.height / 2)};
        if (ev->operation == wf::grid::MOVE_OP_DROP)
        {
            hide(at);
            ev->view->toplevel()->pending().tiled_edges = 0;
            ev->view->set_geometry(zone);
            return;
        }

        if (shown_on != ev->output)
        {
            hide(at);
            preview  = std::make_shared<wf::preview_indication_t>(wf::pointf_t{double(at.x), double(at.y)}, ev->output, "move");
            shown_on = ev->output;
        }

        preview->set_target_geometry(zone, 1);
    };

    wf::signal::connection_t<wf::output_pre_remove_signal> on_gone = [this] (wf::output_pre_remove_signal *ev)
    {
        if (ev->output == shown_on)
        {
            hide({0, 0});
        }
    };
};

zone_drag_t::zone_drag_t() : priv(std::make_unique<impl>())
{}
zone_drag_t::~zone_drag_t() = default;

void zone_drag_t::init()
{
    wf::get_core().connect(&priv->on_move);
    wf::get_core().output_layout->connect(&priv->on_gone);
}

void zone_drag_t::fini()
{
    priv = std::make_unique<impl>();
}
}
