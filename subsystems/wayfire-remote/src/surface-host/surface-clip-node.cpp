#include "surface-clip-node.hpp"

#include <algorithm>
#include <wayfire/scene-render.hpp>

namespace wf
{
namespace surface_host
{

namespace
{
class surface_clip_render_instance_t : public wf::scene::render_instance_t
{
  public:
    surface_clip_render_instance_t(surface_clip_node_t *node,
        wf::scene::damage_callback push_damage, wf::output_t *output)
        : self(std::dynamic_pointer_cast<surface_clip_node_t>(node->shared_from_this())),
          push_damage(std::move(push_damage)), shown_on(output)
    {
        regenerate_children();
        self->connect(&on_regen_instances);
        self->connect(&on_damage);
    }

    ~surface_clip_render_instance_t() override
    {
        on_regen_instances.disconnect();
        on_damage.disconnect();
    }

    void schedule_instructions(std::vector<wf::scene::render_instruction_t>& instructions,
        const wf::render_target_t& target, wf::regionf_t& damage) override
    {
        wf::regionf_t slot_clip = self->get_clip_geometry();
        wf::regionf_t clipped_damage = damage & slot_clip;
        clipped_damage &= target.geometry;
        if (clipped_damage.empty())
        {
            return;
        }

        wf::regionf_t orig_clipped = clipped_damage;
        for (auto& child : children)
        {
            child->schedule_instructions(instructions, target, clipped_damage);
        }

        // Only consume what children inside the slot actually consumed.
        // Never XOR whole clip geometry, which invents spurious damage rects.
        wf::regionf_t consumed = orig_clipped ^ clipped_damage;
        damage ^= consumed;
    }

    void render(const wf::scene::render_instruction_t&) override
    {}

    wf::scene::direct_scanout try_scanout(wf::output_t*) override
    {
        return wf::scene::direct_scanout::OCCLUSION;
    }

    void compute_visibility(wf::output_t *output, wf::regionf_t& visible) override
    {
        wf::regionf_t slot_clip = self->get_clip_geometry();
        wf::regionf_t clipped_visible = visible & slot_clip;
        wf::regionf_t orig_clipped = clipped_visible;
        for (auto& child : children)
        {
            child->compute_visibility(output, clipped_visible);
        }

        wf::regionf_t occluded = orig_clipped ^ clipped_visible;
        visible ^= occluded;
    }

    void presentation_feedback(wf::output_t *output) override
    {
        for (auto& child : children)
        {
            child->presentation_feedback(output);
        }
    }

  private:
    std::shared_ptr<surface_clip_node_t> self;
    wf::scene::damage_callback push_damage;
    wf::output_t *shown_on;
    std::vector<wf::scene::render_instance_uptr> children;

    wf::signal::connection_t<wf::scene::node_regen_instances_signal> on_regen_instances =
        [this] (auto) { regenerate_children(); };
    wf::signal::connection_t<wf::scene::node_damage_signal> on_damage =
        [this] (wf::scene::node_damage_signal *ev)
        {
            wf::regionf_t clipped = ev->region & self->get_clip_geometry();
            if (!clipped.empty())
            {
                push_damage(clipped);
            }
        };

    void regenerate_children()
    {
        children.clear();
        auto child_damage = [this] (const wf::regionf_t& damage)
        {
            wf::regionf_t clipped = damage & self->get_clip_geometry();
            if (!clipped.empty())
            {
                push_damage(clipped);
            }
        };
        for (auto& child : self->get_children())
        {
            if (child->is_enabled())
            {
                child->gen_render_instances(children, child_damage, shown_on);
            }
        }
    }
};
} // namespace

surface_clip_node_t::surface_clip_node_t() : floating_inner_node_t(false)
{}

void surface_clip_node_t::set_size(int width, int height)
{
    clip_geometry.width = std::max(1, width);
    clip_geometry.height = std::max(1, height);
}

wf::geometry_t surface_clip_node_t::get_clip_geometry() const
{
    return clip_geometry;
}

std::optional<wf::scene::input_node_t> surface_clip_node_t::find_node_at(const wf::pointf_t& at)
{
    if (!(clip_geometry & at))
    {
        return {};
    }

    return wf::scene::node_t::find_node_at(at);
}

wf::geometry_t surface_clip_node_t::get_bounding_box()
{
    return clip_geometry;
}

std::string surface_clip_node_t::stringify() const
{
    return "surface-host clip " + std::to_string((int)clip_geometry.width) + "x" +
        std::to_string((int)clip_geometry.height);
}

void surface_clip_node_t::gen_render_instances(
    std::vector<wf::scene::render_instance_uptr>& instances,
    wf::scene::damage_callback push_damage, wf::output_t *output)
{
    instances.push_back(std::make_unique<surface_clip_render_instance_t>(this,
        std::move(push_damage), output));
}

} // namespace surface_host
} // namespace wf
