#pragma once

#include <wayfire/core.hpp>
#include <wayfire/output.hpp>
#include <wayfire/output-layout.hpp>
#include <wayfire/scene.hpp>
#include <wayfire/scene-operations.hpp>
#include <wayfire/signal-definitions.hpp>

#include <memory>
#include <optional>
#include <string>

namespace wf::under_lock
{
/**
 * Everything of ours that has to lie above the whole desktop and below the lock screen, for one monitor.
 * Other surfaces are in a layer below the lock, and what the compositor shows while the lock program is away stops all
 * input there. What lies in the lock layer itself can be above that, so this node refuses input for all it holds: while
 * the session is locked (Wayfire inhibits an output for that only), pointer, touch, pen and keyboard pass it by.
 * The only way into the lock layer: scripts/check-screen-lock.mjs refuses any other.
 */
class node_t : public wf::scene::floating_inner_node_t
{
    wf::output_t *output;
    wf::signal::connection_t<wf::output_pre_remove_signal> on_output_removed = [this] (auto) { output = nullptr; };

    bool open() const { return output && !output->is_inhibited(); }

  public:
    explicit node_t(wf::output_t *output) : floating_inner_node_t(false), output(output)
    {
        output->connect(&on_output_removed);
    }

    std::optional<wf::scene::input_node_t> find_node_at(const wf::pointf_t& at) override
    {
        return open() ? floating_inner_node_t::find_node_at(at) : std::nullopt;
    }

    wf::keyboard_focus_node_t keyboard_refocus(wf::output_t *on) override
    {
        return open() ? floating_inner_node_t::keyboard_refocus(on) : wf::keyboard_focus_node_t{};
    }

    std::string stringify() const override { return "under-lock " + stringify_flags(); }

    static std::shared_ptr<node_t> of(wf::output_t *output)
    {
        for (auto& child : output->node_for_layer(wf::scene::layer::LOCK)->get_children())
            if (auto node = std::dynamic_pointer_cast<node_t>(child))
                return node;
        return nullptr;
    }
};

inline void add(wf::output_t *output, wf::scene::node_ptr node)
{
    auto holder = node_t::of(output);
    if (!holder)
    {
        holder = std::make_shared<node_t>(output);
        wf::scene::add_back(output->node_for_layer(wf::scene::layer::LOCK), holder);
    }
    wf::scene::add_front(holder, node);
}

/** The plugin goes away: what it held goes where any other overlay is. */
inline void fini()
{
    for (auto *output : wf::get_core().output_layout->get_outputs())
    {
        auto holder = node_t::of(output);
        if (!holder)
            continue;
        const auto children = holder->get_children(); // a copy: remove_child() replaces the list
        for (const auto& child : children)
        {
            wf::scene::remove_child(child);
            wf::scene::add_front(output->node_for_layer(wf::scene::layer::OVERLAY), child);
        }
        wf::scene::remove_child(holder);
    }
}
}
