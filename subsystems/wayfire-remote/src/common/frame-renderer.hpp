#pragma once

// Renders one window (its surfaces only: no decorations, no animation transformers)
// or one workspace of an output into a GPU buffer on demand. Shared by live mirrors
// (dock previews, overview cards) and per-window capture.
//
// It keeps its own render instances alive, so the compositor reports content changes
// through the damage callback (`dirty`), and while ticking it sends frame callbacks
// to the watched surfaces: a window that is minimized, on another workspace or
// covered keeps drawing at the watcher's frame rate instead of freezing.

#include <wayfire/core.hpp>
#include <wayfire/output.hpp>
#include <wayfire/render.hpp>
#include <wayfire/scene-render.hpp>
#include <wayfire/toplevel-view.hpp>
#include <wayfire/util.hpp>
#include <wayfire/view.hpp>
#include <wayfire/workspace-set.hpp>
#include "workspace-layers-node.hpp"
#include <wayfire/nonstd/wlroots.hpp>
extern "C"
{
#include <wlr/types/wlr_compositor.h>
#include <wlr/types/wlr_output.h>
#include <wlr/types/wlr_pointer.h>
#include <wlr/types/wlr_keyboard.h>
#include <wlr/types/wlr_seat.h>
}

#include <algorithm>
#include <functional>
#include <memory>
#include <optional>
#include <time.h>
#include <vector>

namespace appmage
{
class frame_renderer_t
{
  public:
    /** Renders the surfaces of @view. */
    explicit frame_renderer_t(wayfire_view view) : view(view)
    {
        node = view->get_surface_root_node();
        init();
    }

    /**
     * Renders workspace @ws of @output: wallpaper, shell background and its windows (no panel, overlays or
     * mirrors); @content picks only its windows (over transparency) or only the desktop under them.
     */
    frame_renderer_t(wf::output_t *output, wf::point_t ws, workspace_content content = workspace_content::all) :
        output(output), workspace(ws), content(content)
    {
        node = std::make_shared<workspace_layers_node_t>(output, ws, content);
        // The node is not in the scene, so nothing tells it when a window opens, closes or is minimized:
        // follow the scene root's updates of the children lists instead.
        wf::get_core().scene()->connect(&on_root_update);
        init();
    }

    ~frame_renderer_t()
    {
        timer.disconnect();
        on_regen.disconnect();
        on_root_update.disconnect();
        instances.clear();
    }

    frame_renderer_t(const frame_renderer_t&) = delete;
    frame_renderer_t& operator =(const frame_renderer_t&) = delete;

    /** Called (synchronously, possibly often) whenever the content changed. */
    std::function<void()> on_dirty;
    bool dirty = true;

    wf::geometry_t bounding_box()
    {
        return node->get_bounding_box();
    }

    wf::output_t *get_output() const
    {
        return view ? view->get_output() : output;
    }

    float output_scale() const
    {
        auto *o = get_output();
        return (o && o->handle) ? o->handle->scale : 1.0f;
    }

    /**
     * Renders the current content into @buffer at output scale × @extra_scale.
     * Returns false when there is nothing to render (zero-sized content).
     */
    bool render(wf::auxilliary_buffer_t& buffer, float extra_scale = 1.0f)
    {
        auto bbox = bounding_box();
        if ((bbox.width <= 0) || (bbox.height <= 0))
        {
            return false;
        }

        const float scale = std::max(0.05f, output_scale() * extra_scale);
        buffer.allocate(wf::dimensions(bbox), scale);
        wf::render_target_t target{buffer};
        target.geometry = bbox;
        target.scale    = scale;

        wf::render_pass_params_t params;
        params.background_color = {0, 0, 0, 0};
        params.damage    = bbox;
        params.target    = target;
        params.instances = &instances;
        params.reference_output = get_output();
        params.flags = wf::RPASS_CLEAR_BACKGROUND;
        wf::render_pass_t::run(params);
        dirty = false;
        return true;
    }

    /**
     * Ticks at @fps while someone watches: sends frame callbacks to the watched
     * surfaces, then calls @on_tick (where the owner re-renders if dirty).
     */
    void start_ticks(int fps, std::function<void()> on_tick)
    {
        tick     = std::move(on_tick);
        interval = static_cast<uint32_t>(std::max(1, 1000 / std::clamp(fps, 1, 120)));
        timer.disconnect();
        timer.set_timeout(interval, [this] ()
        {
            send_frame_done();
            if (tick)
            {
                tick();
            }

            return true;
        });
    }

    void stop_ticks()
    {
        timer.disconnect();
        tick = nullptr;
    }

    wayfire_view get_view() const
    {
        return view;
    }

    workspace_content get_content() const
    {
        return content;
    }

    std::optional<wf::point_t> get_workspace() const
    {
        if (view)
        {
            return {};
        }

        return workspace;
    }

  private:
    wayfire_view view;
    wf::output_t *output = nullptr;
    wf::point_t workspace{0, 0};
    workspace_content content = workspace_content::all;
    wf::scene::node_ptr node;
    std::vector<wf::scene::render_instance_uptr> instances;
    wf::wl_timer<true> timer;
    std::function<void()> tick;
    uint32_t interval = 33;

    wf::signal::connection_t<wf::scene::node_regen_instances_signal> on_regen = [this] (auto)
    {
        regen();
    };

    wf::signal::connection_t<wf::scene::root_node_update_signal> on_root_update =
        [this] (wf::scene::root_node_update_signal *ev)
    {
        if (ev->flags & (wf::scene::update_flag::CHILDREN_LIST | wf::scene::update_flag::ENABLED))
        {
            regen();
        }
    };

    void init()
    {
        node->connect(&on_regen);
        regen();
    }

    void regen()
    {
        instances.clear();
        auto *o = get_output();
        node->gen_render_instances(instances, [this] (const wf::regionf_t&) { mark_dirty(); }, o);
        mark_dirty();
    }

    void mark_dirty()
    {
        dirty = true;
        if (on_dirty)
        {
            on_dirty();
        }
    }

    static bool is_on_screen(wayfire_view v)
    {
        auto toplevel = wf::toplevel_cast(v);
        auto *o = v->get_output();
        if (!toplevel || !o || toplevel->minimized || !toplevel->get_wset())
        {
            return false;
        }

        return toplevel->get_wset()->get_view_main_workspace(toplevel) ==
               toplevel->get_wset()->get_current_workspace();
    }

    static void frame_done_surface(wlr_surface *surface, timespec *now)
    {
        wlr_surface_for_each_surface(surface, [] (wlr_surface *s, int, int, void *data)
        {
            wlr_surface_send_frame_done(s, static_cast<timespec*>(data));
        }, now);
    }

    void send_frame_done()
    {
        timespec now;
        clock_gettime(CLOCK_MONOTONIC, &now);
        if (view)
        {
            // A window shown on its output already gets frame callbacks at the
            // refresh rate; adding ours would make it draw twice per refresh.
            if (is_on_screen(view))
            {
                return;
            }

            if (auto *surface = view->get_wlr_surface())
            {
                frame_done_surface(surface, &now);
            }

            return;
        }

        if (!output)
        {
            return;
        }

        for (auto& v : output->wset()->get_views())
        {
            if (v->minimized || (output->wset()->get_view_main_workspace(v) != workspace) ||
                is_on_screen(v))
            {
                continue;
            }

            if (auto *surface = v->get_wlr_surface())
            {
                frame_done_surface(surface, &now);
            }
        }
    }
};
} // namespace appmage
