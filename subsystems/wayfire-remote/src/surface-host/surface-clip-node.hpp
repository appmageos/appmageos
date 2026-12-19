#pragma once

#include <wayfire/scene.hpp>

namespace wf
{
namespace surface_host
{

/**
 * A scene subtree boundary for an embedded surface.
 *
 * Unlike a translation node, this node constrains both render traversal and
 * input hit-testing. Children use slot-local coordinates.
 */
class surface_clip_node_t : public wf::scene::floating_inner_node_t
{
  public:
    surface_clip_node_t();

    void set_size(int width, int height);
    wf::geometry_t get_clip_geometry() const;

    std::optional<wf::scene::input_node_t> find_node_at(const wf::pointf_t& at) override;
    wf::geometry_t get_bounding_box() override;
    std::string stringify() const override;
    void gen_render_instances(std::vector<wf::scene::render_instance_uptr>& instances,
        wf::scene::damage_callback push_damage, wf::output_t *output) override;

  private:
    wf::geometry_t clip_geometry = {0, 0, 1, 1};
};

} // namespace surface_host
} // namespace wf
