#include "workspace-mode.hpp"

#include <wayfire/config-backend.hpp>
#include <wayfire/core.hpp>
#include <wayfire/output-layout.hpp>
#include <wayfire/plugins/vswitch.hpp>
#include <wayfire/signal-definitions.hpp>
#include <wayfire/workspace-set.hpp>

#include <map>
#include <optional>

namespace wf::workspace_mode
{
namespace
{
/** Wayfire's shortcuts for switching, pressed on a monitor without workspaces: they switch the main one. */
class forwarded_bindings_t : public wf::vswitch::control_bindings_t
{
    wf::output_t *pressed_on, *main;
    wf::wl_idle_call idle_rebind;

  public:
    forwarded_bindings_t(wf::output_t *pressed_on, wf::output_t *main) :
        control_bindings_t(pressed_on), pressed_on(pressed_on), main(main)
    {
        // The base class would bind them again on the monitor they are counted for.
        const auto rebind = [this] { idle_rebind.run_once([this] { release(); bind(); }); };
        workspace_bindings.set_callback(rebind);
        workspace_bindings_win.set_callback(rebind);
        bindings_win.set_callback(rebind);
        bind();
    }

    ~forwarded_bindings_t()
    {
        release();
    }

  private:
    void bind()
    {
        this->output = pressed_on;
        setup([this] (wf::point_t delta, wayfire_toplevel_view, bool window_only)
        {
            // A window here is on every workspace already.
            if (!window_only && (delta != wf::point_t{0, 0}))
            {
                main->wset()->request_workspace(main->wset()->get_current_workspace() + delta);
            }

            return true;
        });
        // Bound on this monitor, counted from the main one's workspace.
        this->output = main;
    }

    void release()
    {
        this->output = pressed_on;
        tear_down();
    }
};
}

struct workspace_mode_t::impl
{
    mode_t mode = mode_t::TOGETHER;
    std::string main_name;
    std::optional<wf::dimensions_t> grid; // as set by the person; Wayfire's own until then
    bool following = false, instant = false;
    std::map<wf::output_t*, std::unique_ptr<forwarded_bindings_t>> forwarded;

    static std::vector<wf::output_t*> outputs()
    {
        return wf::get_core().output_layout->get_outputs();
    }

    wf::output_t *main_output(wf::output_t *gone = nullptr) const
    {
        wf::output_t *first = nullptr;
        for (auto *output : outputs())
        {
            if (output == gone)
            {
                continue;
            }

            if (output->to_string() == main_name)
            {
                return output;
            }

            first = first ? first : output;
        }

        return first;
    }

    static void resize(wf::output_t *output, wf::dimensions_t wanted)
    {
        if (output->wset()->get_workspace_grid_size() != wanted)
        {
            output->wset()->set_workspace_grid_size(wanted);
        }
    }

    static void show(wf::output_t *output, wf::point_t workspace, bool at_once)
    {
        if ((output->wset()->get_current_workspace() == workspace) || !output->wset()->is_workspace_valid(workspace))
        {
            return;
        }

        if (at_once)
        {
            output->wset()->set_workspace(workspace);
        } else
        {
            output->wset()->request_workspace(workspace);
        }
    }

    /** The other monitors go where this one is. */
    void follow(wf::output_t *leader, bool at_once)
    {
        if (following)
        {
            return;
        }

        following = true;
        for (auto *output : outputs())
        {
            if (output != leader)
            {
                show(output, leader->wset()->get_current_workspace(), at_once);
            }
        }

        following = false;
    }

    /** Brings every monitor in line with the choice: after it was made, and when the monitors change. */
    void apply(wf::output_t *gone = nullptr)
    {
        forwarded.clear();
        auto *main = main_output(gone);
        if (!main || (mode == mode_t::EACH))
        {
            for (auto *output : outputs())
            {
                if (grid && (output != gone))
                {
                    resize(output, *grid);
                }
            }

            return;
        }

        if (!grid && (mode == mode_t::MAIN))
        {
            // Before the others lose theirs.
            grid = main->wset()->get_workspace_grid_size();
        }

        if (grid)
        {
            resize(main, *grid);
        }

        for (auto *output : outputs())
        {
            if ((output == main) || (output == gone))
            {
                continue;
            }

            if (mode == mode_t::MAIN)
            {
                resize(output, {1, 1});
                forwarded[output] = std::make_unique<forwarded_bindings_t>(output, main);
            } else if (grid)
            {
                resize(output, *grid);
            }
        }

        if (mode == mode_t::TOGETHER)
        {
            follow(main, true);
        }
    }

    wf::signal::connection_t<wf::workspace_changed_signal> on_switch = [this] (wf::workspace_changed_signal *event)
    {
        if ((mode == mode_t::TOGETHER) && event->output)
        {
            follow(event->output, instant);
        }
    };

    wf::signal::connection_t<wf::output_added_signal> on_added = [this] (wf::output_added_signal *event)
    {
        event->output->connect(&on_switch);
        apply();
    };

    wf::signal::connection_t<wf::output_pre_remove_signal> on_gone = [this] (wf::output_pre_remove_signal *event)
    {
        // Its bindings go before it does, and another one may be the main one now.
        apply(event->output);
    };
};

workspace_mode_t::workspace_mode_t() : priv(std::make_unique<impl>())
{}
workspace_mode_t::~workspace_mode_t() = default;

void workspace_mode_t::init()
{
    for (auto *output : impl::outputs())
    {
        output->connect(&priv->on_switch);
    }

    wf::get_core().output_layout->connect(&priv->on_added);
    wf::get_core().output_layout->connect(&priv->on_gone);
    priv->apply();
}

void workspace_mode_t::fini()
{
    priv->on_switch.disconnect();
    priv->on_added.disconnect();
    priv->on_gone.disconnect();
    priv->forwarded.clear();
}

void workspace_mode_t::set(mode_t mode, const std::string& main)
{
    priv->mode = mode;
    priv->main_name = main;
    priv->apply();
    if (on_change)
    {
        on_change();
    }
}

mode_t workspace_mode_t::get() const
{
    return priv->mode;
}

std::string workspace_mode_t::main_output() const
{
    auto *main = priv->main_output();
    return main ? main->to_string() : "";
}

wf::output_t*workspace_mode_t::switches(wf::output_t *output) const
{
    return priv->mode == mode_t::MAIN ? priv->main_output() : output;
}

void workspace_mode_t::go_to(wf::output_t *output, wf::point_t workspace, bool instant)
{
    priv->instant = instant;
    impl::show(output, workspace, instant);
    priv->instant = false;
}

void workspace_mode_t::set_grid(wf::output_t *output, wf::dimensions_t grid)
{
    if (priv->mode == mode_t::EACH)
    {
        impl::resize(output, grid);
        return;
    }

    priv->grid = grid;
    priv->apply();
}
}
