#include "move-window.hpp"

#include <wayfire/core.hpp>
#include <wayfire/output-layout.hpp>
#include <wayfire/workarea.hpp>
#include <wayfire/workspace-set.hpp>

#include <algorithm>
#include <cmath>
#include <limits>

namespace wf::move_window
{
wf::output_t *beside(wf::output_t *from, const std::string& direction)
{
    const auto outputs = wf::get_core().output_layout->get_outputs();
    if (direction == "next")
    {
        const auto it = std::find(outputs.begin(), outputs.end(), from);
        if ((it == outputs.end()) || (outputs.size() < 2))
        {
            return nullptr;
        }

        return std::next(it) == outputs.end() ? outputs.front() : *std::next(it);
    }

    const auto here = from->get_layout_geometry();
    wf::output_t *best = nullptr;
    double least = std::numeric_limits<double>::max();
    for (auto *output : outputs)
    {
        const auto there = output->get_layout_geometry();
        const double dx  = there.x + there.width / 2.0 - here.x - here.width / 2.0;
        const double dy  = there.y + there.height / 2.0 - here.y - here.height / 2.0;
        const bool sideways = (direction == "left") || (direction == "right");
        const double ahead  = direction == "left" ? -dx : direction == "right" ? dx : direction == "up" ? -dy : dy;
        const double aside  = std::abs(sideways ? dy : dx);
        // On that side means mostly so: a monitor above and a little to the left is above.
        if ((output == from) || (ahead <= 0) || (aside > ahead * 2))
        {
            continue;
        }

        const double distance = ahead + aside * 2;
        if (distance < least)
        {
            least = distance;
            best  = output;
        }
    }

    return best;
}

void to_output(wayfire_toplevel_view view, wf::output_t *output)
{
    while (view->parent)
    {
        view = view->parent;
    }

    auto *old = view->get_output();
    if (!old || (old == output))
    {
        return;
    }

    const auto from = old->workarea->get_workarea(), to = output->workarea->get_workarea();
    const auto screen = old->get_relative_geometry();
    const auto shown  = old->wset()->get_current_workspace();
    const auto its    = old->wset()->get_view_main_workspace(view);
    auto place = view->get_pending_geometry();
    // As if its workspace were the one shown.
    place.x -= (its.x - shown.x) * screen.width;
    place.y -= (its.y - shown.y) * screen.height;

    wf::move_view_to_output(view, output, (unsigned)wf::VIEW_TO_OUTPUT_FLAG_RECONFIGURE);
    if (view->pending_fullscreen() || view->pending_tiled_edges() || (from.width < 1) || (from.height < 1))
    {
        return;
    }

    const double across = double(to.width) / from.width, down = double(to.height) / from.height;
    const auto now = view->get_pending_geometry();
    wf::geometry_t next = place;
    next.width  = std::max(std::round(place.width * across), std::min(120.0, double(place.width)));
    next.height = std::max(std::round(place.height * down), std::min(80.0, double(place.height)));
    next.x = to.x + std::round((place.x - from.x) * across);
    next.y = to.y + std::round((place.y - from.y) * down);
    // Its title bar stays in reach.
    next.x = std::clamp(double(next.x), double(to.x) - next.width + 48, double(to.x) + to.width - 48);
    next.y = std::clamp(double(next.y), double(to.y), double(to.y) + to.height - 32);
    view->set_geometry(next);
    for (auto& dialog : view->enumerate_views())
    {
        if (dialog != view)
        {
            const auto at = dialog->get_pending_geometry();
            dialog->move(at.x + next.x + (next.width - now.width) / 2 - now.x, at.y + next.y + (next.height - now.height) / 2 - now.y);
        }
    }
}
}
