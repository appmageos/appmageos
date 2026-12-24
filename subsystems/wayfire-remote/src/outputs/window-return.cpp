#include "window-return.hpp"

#include <wayfire/core.hpp>
#include <wayfire/geometry.hpp>
#include <wayfire/output.hpp>
#include <wayfire/output-layout.hpp>
#include <wayfire/signal-definitions.hpp>
#include <wayfire/toplevel-view.hpp>
#include <wayfire/util.hpp>
#include <wayfire/util/log.hpp>
#include <wayfire/window-manager.hpp>
#include <wayfire/workspace-set.hpp>

#include <algorithm>
#include <map>
#include <string>
#include <vector>

extern "C"
{
#include <wlr/types/wlr_output.h>
}

namespace wf::window_return
{
namespace
{
/** The stand-in Wayfire shows while no monitor is connected. */
bool is_stand_in(wf::output_t *output)
{
    return std::string(output->handle->name).rfind("NOOP", 0) == 0;
}

/** The same monitor again: its maker, model and serial, and the connector for two alike. */
std::string identity(wf::output_t *output)
{
    const auto text = [] (const char *value) { return std::string(value ? value : ""); };
    auto *handle = output->handle;
    return text(handle->make) + "|" + text(handle->model) + "|" + text(handle->serial) + "|" + text(handle->name);
}

struct spot_t
{
    std::string output;
    wf::point_t workspace{0, 0};
    bool operator ==(const spot_t& other) const
    {
        return output == other.output && workspace == other.workspace;
    }
};

struct place_t
{
    std::string home; // the monitor it goes back to
    wf::point_t workspace;
    wf::geometry_t geometry; // on that workspace, as if it were shown
    wf::dimensions_t screen;
    spot_t landed; // where it was put when the monitor went
};

wayfire_toplevel_view find_window(uint32_t id)
{
    for (auto view : wf::get_core().get_all_views())
    {
        if (view && (view->get_id() == id))
        {
            return wf::toplevel_cast(view);
        }
    }

    return nullptr;
}

spot_t spot_of(wayfire_toplevel_view view)
{
    if (!view || !view->get_output() || !view->get_wset())
    {
        return {};
    }

    return {identity(view->get_output()), view->get_wset()->get_view_main_workspace(view)};
}
}

struct window_return_t::impl
{
    std::map<uint32_t, place_t> places;
    std::vector<uint32_t> leaving; // the windows of the monitor that is going now, topmost first
    std::vector<uint32_t> order;   // every kept window, topmost first
    wf::wl_idle_call give_back_later;

    wf::signal::connection_t<wf::output_pre_remove_signal> on_going = [this] (wf::output_pre_remove_signal *event)
    {
        leaving.clear();
        auto *output = event->output;
        if (is_stand_in(output) || !output->wset())
        {
            // Windows that waited on the stand-in still belong to their own monitor.
            if (output->wset())
            {
                for (auto& view : output->wset()->get_views())
                {
                    leaving.push_back(view->get_id());
                }
            }

            return;
        }

        const auto screen = wf::dimensions(output->get_relative_geometry());
        const auto shown  = output->wset()->get_current_workspace();
        for (auto& view : output->wset()->get_views(wf::WSET_SORT_STACKING))
        {
            if (view->parent || !view->is_mapped())
            {
                continue; // a dialog goes with its window
            }

            const auto id = view->get_id();
            leaving.push_back(id);
            const auto known = places.find(id);
            if ((known != places.end()) && (known->second.landed == spot_of(view)))
            {
                continue; // only a guest here: it still belongs to the monitor that went before
            }

            const auto ws = output->wset()->get_view_main_workspace(view);
            auto geometry = view->get_pending_geometry();
            geometry.x -= (ws.x - shown.x) * screen.width;
            geometry.y -= (ws.y - shown.y) * screen.height;
            places[id]  = {identity(output), ws, geometry, screen, {}};
            order.erase(std::remove(order.begin(), order.end(), id), order.end());
            order.push_back(id);
        }
    };

    wf::signal::connection_t<wf::output_removed_signal> on_gone = [this] (wf::output_removed_signal*)
    {
        for (const auto id : leaving)
        {
            const auto it = places.find(id);
            if (it != places.end())
            {
                it->second.landed = spot_of(find_window(id));
            }
        }

        leaving.clear();
    };

    wf::signal::connection_t<wf::output_added_signal> on_back = [this] (wf::output_added_signal *event)
    {
        if (!is_stand_in(event->output) && !places.empty())
        {
            // Once the monitor has its size and place.
            give_back_later.run_once([this] { give_back(); });
        }
    };

    wf::signal::connection_t<wf::view_unmapped_signal> on_closed = [this] (wf::view_unmapped_signal *event)
    {
        const auto id = event->view->get_id();
        if (places.erase(id))
        {
            order.erase(std::remove(order.begin(), order.end(), id), order.end());
        }
    };

    void give_back()
    {
        for (auto *output : wf::get_core().output_layout->get_outputs())
        {
            const auto home = identity(output);
            // From the lowest up, so the windows keep their order.
            const auto ids = order;
            for (auto id = ids.rbegin(); id != ids.rend(); ++id)
            {
                const auto it = places.find(*id);
                if ((it == places.end()) || (it->second.home != home))
                {
                    continue;
                }

                const auto place = it->second;
                places.erase(it);
                order.erase(std::remove(order.begin(), order.end(), *id), order.end());
                auto view = find_window(*id);
                if (view && view->is_mapped() && !view->parent && (spot_of(view) == place.landed))
                {
                    put(view, output, place);
                }
            }
        }
    }

    static void put(wayfire_toplevel_view view, wf::output_t *output, const place_t& place)
    {
        const auto before = view->get_pending_geometry();
        // Full-screen, maximised and snapped windows are fitted to the monitor by this.
        wf::move_view_to_output(view, output, (unsigned)wf::VIEW_TO_OUTPUT_FLAG_RECONFIGURE);
        const auto grid = output->wset()->get_workspace_grid_size();
        const wf::point_t ws{std::min(place.workspace.x, grid.width - 1), std::min(place.workspace.y, grid.height - 1)};
        if (!view->pending_fullscreen() && !view->pending_tiled_edges())
        {
            const auto screen = wf::dimensions(output->get_relative_geometry());
            auto geometry     = place.geometry;
            if ((screen.width != place.screen.width) || (screen.height != place.screen.height))
            {
                geometry.x     = geometry.x * screen.width / std::max(1, place.screen.width);
                geometry.y     = geometry.y * screen.height / std::max(1, place.screen.height);
                geometry.width  = std::min<double>(geometry.width, screen.width);
                geometry.height = std::min<double>(geometry.height, screen.height);
            }

            const auto now = view->get_pending_geometry();
            view->set_geometry(geometry);
            for (auto& dialog : view->enumerate_views())
            {
                if (dialog != view)
                {
                    const auto at = dialog->get_pending_geometry();
                    dialog->move(at.x + geometry.x - now.x, at.y + geometry.y - now.y);
                }
            }
        }

        view->get_wset()->move_to_workspace(view, ws);
        LOGD("window ", view->get_id(), " is back on ", output->to_string(), " from ", before);
    }
};

window_return_t::window_return_t() : priv(std::make_unique<impl>())
{}

window_return_t::~window_return_t() = default;

void window_return_t::init()
{
    auto& layout = wf::get_core().output_layout;
    layout->connect(&priv->on_going);
    layout->connect(&priv->on_gone);
    layout->connect(&priv->on_back);
    wf::get_core().connect(&priv->on_closed);
}

void window_return_t::fini()
{
    priv = std::make_unique<impl>();
}
}
