#pragma once

// One workspace of an output as a picture of the desktop: the wallpaper and shell
// background (BACKGROUND, BOTTOM) and that workspace's windows (WORKSPACE).
//
// Unlike wf::workspace_stream_node_t, it leaves out the TOP, OVERLAY and DWIDGET
// layers. Those hold the panel, the avatar, full-screen overlays such as the
// workspace overview that shows the preview, and the live mirror nodes
// themselves: a workspace preview drawn with them shows the overview inside its
// own card and renders a mirror into its own buffer. Overview thumbnails
// (GNOME's included) show only the wallpaper and the windows.
//
// content: `windows` draws only the windows the overview lists, over a transparent clear;
// `desktop` draws only the wallpaper and shell background (BACKGROUND, BOTTOM), no windows. The desktop
// background is one global layer-shell web view that shows the *current* workspace's widgets,
// so any picture of another workspace that includes it shows the wrong desktop; the overview
// card draws that workspace's own wallpaper and widgets underneath instead.
//
// Modelled on wayfire 0.11 src/output/workspace-stream.cpp: windows of another
// workspace are translated by (ws - current) * output size; desktop-environment
// views (layer-shell surfaces) are on every workspace and keep their position.

#include <wayfire/core.hpp>
#include <wayfire/output.hpp>
#include <wayfire/region.hpp>
#include <wayfire/scene-render.hpp>
#include <wayfire/scene.hpp>
#include <wayfire/view.hpp>
#include <wayfire/workspace-set.hpp>
#include <wayfire/toplevel-view.hpp>

#include "overview-windows.hpp"

#include <memory>
#include <string>
#include <vector>

namespace appmage
{
/** What a workspace picture holds: everything, only its windows, or only the desktop under them. */
enum class workspace_content
{
    all,
    windows,
    desktop,
};

class workspace_layers_node_t : public wf::scene::node_t
{
  public:
    // Topmost first, like the scene root's own children: instructions are scheduled front to back.
    static constexpr wf::scene::layer LAYERS[] = {
        wf::scene::layer::WORKSPACE, wf::scene::layer::BOTTOM, wf::scene::layer::BACKGROUND,
    };

    workspace_layers_node_t(wf::output_t *output, wf::point_t ws,
        workspace_content content = workspace_content::all) :
        node_t(false), output(output), ws(ws), content(content),
        background(content == workspace_content::windows ? wf::color_t{0.0, 0.0, 0.0, 0.0} :
            wf::color_t{0.0, 0.0, 0.0, 1.0})
    {}

    wf::output_t *const output;
    const wf::point_t ws;
    const workspace_content content;
    wf::color_t background;

    wf::geometry_t get_bounding_box() override
    {
        return output->get_relative_geometry();
    }

    std::string stringify() const override
    {
        return "appmage workspace layers " + std::to_string(ws.x) + "," + std::to_string(ws.y);
    }

    void gen_render_instances(std::vector<wf::scene::render_instance_uptr>& instances,
        wf::scene::damage_callback push_damage, wf::output_t*) override
    {
        instances.push_back(std::make_unique<instance_t>(this, push_damage));
    }

  private:
    class instance_t : public wf::scene::render_instance_t
    {
        workspace_layers_node_t *self;
        std::vector<wf::scene::render_instance_uptr> instances;
        std::vector<bool> is_desktop_environment;

        wf::pointf_t get_offset()
        {
            auto g   = self->output->get_relative_geometry();
            auto cws = self->output->wset()->get_current_workspace();
            return wf::pointf_t{
                static_cast<double>((self->ws.x - cws.x) * g.width),
                static_cast<double>((self->ws.y - cws.y) * g.height),
            };
        }

      public:
        instance_t(workspace_layers_node_t *self, wf::scene::damage_callback push_damage) : self(self)
        {
            auto translated = [this, push_damage] (wf::regionf_t damage)
            {
                damage += -get_offset();
                damage &= this->self->get_bounding_box();
                if (!damage.empty())
                {
                    push_damage(damage);
                }
            };

            if (self->content == workspace_content::windows)
            {
                // Exactly the windows the overview lists (overview_lists_view), topmost first.
                // Walking the WORKSPACE layer would also draw shell surfaces the list leaves out.
                const auto views = self->output->wset()->get_views(
                    wf::WSET_MAPPED_ONLY | wf::WSET_EXCLUDE_MINIMIZED | wf::WSET_SORT_STACKING);
                for (auto& view : views)
                {
                    auto node = view->get_root_node();
                    if (!overview_lists_view(view) || !node || !node->is_enabled())
                    {
                        continue;
                    }

                    const size_t before = instances.size();
                    node->gen_render_instances(instances, translated, self->output);
                    is_desktop_environment.insert(is_desktop_environment.end(), instances.size() - before, false);
                }

                return;
            }

            for (auto layer : LAYERS)
            {
                if ((self->content == workspace_content::desktop) && (layer == wf::scene::layer::WORKSPACE))
                {
                    continue;
                }


                auto layer_node = self->output->node_for_layer(layer);
                if (!layer_node)
                {
                    continue;
                }

                for (auto& ch : layer_node->get_children())
                {
                    if (!ch->is_enabled())
                    {
                        continue;
                    }

                    auto view = wf::node_to_view(ch);
                    const bool is_de = view && (view->role == wf::VIEW_ROLE_DESKTOP_ENVIRONMENT);
                    const size_t before = instances.size();
                    ch->gen_render_instances(instances, is_de ? push_damage : translated, self->output);
                    is_desktop_environment.insert(is_desktop_environment.end(), instances.size() - before, is_de);
                }
            }
        }

        void schedule_instructions(std::vector<wf::scene::render_instruction_t>& instructions,
            const wf::render_target_t& target, wf::regionf_t& damage) override
        {
            auto bbox = self->get_bounding_box();
            auto our_damage = damage & bbox;
            if (our_damage.empty())
            {
                return;
            }

            auto offset = get_offset();
            wf::render_target_t subtarget = target.translated(offset);
            our_damage += offset;
            for (size_t i = 0; i < instances.size(); i++)
            {
                if (is_desktop_environment[i])
                {
                    our_damage -= offset;
                    instances[i]->schedule_instructions(instructions, target, our_damage);
                    our_damage += offset;
                } else
                {
                    instances[i]->schedule_instructions(instructions, subtarget, our_damage);
                }
            }

            our_damage += -offset;
            damage ^= bbox;
            instructions.push_back(wf::scene::render_instruction_t{
                .instance = this,
                .target   = target,
                .damage   = our_damage,
            });
        }

        void render(const wf::scene::render_instruction_t& data) override
        {
            data.pass->clear(data.damage, self->background);
        }

        void compute_visibility(wf::output_t *output, wf::regionf_t& visible) override
        {
            wf::scene::compute_visibility_from_list(instances, output, visible, -get_offset());
        }
    };
};
} // namespace appmage
