#include "workspace-protocol.hpp"

#include <wayfire/core.hpp>
#include <wayfire/output-layout.hpp>
#include <wayfire/signal-definitions.hpp>
#include <wayfire/util.hpp>
#include <wayfire/workspace-set.hpp>

extern "C"
{
#include <wlr/types/wlr_ext_workspace_v1.h>
}

#include <vector>

namespace wf::workspace_mode
{
struct workspace_protocol_t::impl
{
    struct workspace_t
    {
        wlr_ext_workspace_handle_v1 *handle;
        std::string output; // whose workspace it is; by name, the monitor may be gone
        wf::point_t place;
    };

    struct group_t
    {
        std::vector<std::string> outputs;
        wf::dimensions_t grid;
        bool operator ==(const group_t& other) const
        {
            return (outputs == other.outputs) && (grid == other.grid);
        }
    };

    workspace_mode_t& mode;
    // wlroots cannot take the protocol back; it goes with the display.
    static inline wlr_ext_workspace_manager_v1 *manager = nullptr;
    std::vector<group_t> shown;
    std::vector<wlr_ext_workspace_group_handle_v1*> groups;
    std::vector<workspace_t> workspaces;
    wf::wl_idle_call idle_update;
    wf::wl_listener_wrapper on_commit;

    explicit impl(workspace_mode_t& mode) : mode(mode)
    {}

    static wf::output_t *find(const std::string& name)
    {
        return wf::get_core().output_layout->find_output(name);
    }

    std::vector<group_t> wanted() const
    {
        std::vector<group_t> list;
        for (auto *output : wf::get_core().output_layout->get_outputs())
        {
            if (list.empty() || (mode.get() != mode_t::TOGETHER))
            {
                list.push_back({{}, output->wset()->get_workspace_grid_size()});
            }

            list.back().outputs.push_back(output->to_string());
        }

        return list;
    }

    void clear()
    {
        for (auto& workspace : workspaces)
        {
            wlr_ext_workspace_handle_v1_destroy(workspace.handle);
        }

        for (auto *group : groups)
        {
            wlr_ext_workspace_group_handle_v1_destroy(group);
        }

        workspaces.clear();
        groups.clear();
        shown.clear();
    }

    void build(const std::vector<group_t>& list)
    {
        clear();
        shown = list;
        for (const auto& group : list)
        {
            auto *handle = wlr_ext_workspace_group_handle_v1_create(manager, 0);
            groups.push_back(handle);
            for (const auto& name : group.outputs)
            {
                wlr_ext_workspace_group_handle_v1_output_enter(handle, find(name)->handle);
            }

            for (int y = 0; y < group.grid.height; y++)
            {
                for (int x = 0; x < group.grid.width; x++)
                {
                    const std::string number = std::to_string(y * group.grid.width + x + 1);
                    const std::string id     = (list.size() > 1 ? group.outputs[0] : "all") + "/" + number;
                    auto *workspace = wlr_ext_workspace_handle_v1_create(manager, id.c_str(),
                        EXT_WORKSPACE_HANDLE_V1_WORKSPACE_CAPABILITIES_ACTIVATE);
                    const uint32_t place[] = {uint32_t(x), uint32_t(y)};
                    wlr_ext_workspace_handle_v1_set_name(workspace, number.c_str());
                    wlr_ext_workspace_handle_v1_set_coordinates(workspace, place, 2);
                    wlr_ext_workspace_handle_v1_set_group(workspace, handle);
                    workspaces.push_back({workspace, group.outputs[0], {x, y}});
                }
            }
        }
    }

    void update()
    {
        const auto list = wanted();
        if (!(list == shown))
        {
            build(list);
        }

        for (auto& workspace : workspaces)
        {
            auto *output = find(workspace.output);
            wlr_ext_workspace_handle_v1_set_active(workspace.handle,
                output && (output->wset()->get_current_workspace() == workspace.place));
        }
    }

    void schedule()
    {
        idle_update.run_once([this] { update(); });
    }

    void commit(wlr_ext_workspace_v1_commit_event *event)
    {
        wlr_ext_workspace_v1_request *request;
        wl_list_for_each(request, event->requests, link)
        {
            if (request->type != WLR_EXT_WORKSPACE_V1_REQUEST_ACTIVATE)
            {
                continue;
            }

            for (const auto& workspace : workspaces)
            {
                auto *output = find(workspace.output);
                if (output && (workspace.handle == request->activate.workspace))
                {
                    mode.go_to(output, workspace.place, false);
                }
            }
        }
    }

    void watch(wf::output_t *output)
    {
        output->connect(&on_switch);
        output->wset()->connect(&on_grid);
    }

    wf::signal::connection_t<wf::workspace_changed_signal> on_switch = [this] (auto) { schedule(); };
    wf::signal::connection_t<wf::workspace_grid_changed_signal> on_grid = [this] (auto) { schedule(); };
    wf::signal::connection_t<wf::output_removed_signal> on_gone = [this] (auto) { schedule(); };
    wf::signal::connection_t<wf::output_added_signal> on_added = [this] (wf::output_added_signal *event)
    {
        watch(event->output);
        schedule();
    };
};

workspace_protocol_t::workspace_protocol_t(workspace_mode_t& mode) : priv(std::make_unique<impl>(mode))
{}
workspace_protocol_t::~workspace_protocol_t() = default;

void workspace_protocol_t::init()
{
    if (!impl::manager)
    {
        impl::manager = wlr_ext_workspace_manager_v1_create(wf::get_core().display, 1);
    }

    if (!impl::manager)
    {
        LOGE("ext-workspace: not available to other programs");
        return;
    }

    priv->on_commit.set_callback([this] (void *data)
    {
        priv->commit(static_cast<wlr_ext_workspace_v1_commit_event*>(data));
    });
    priv->on_commit.connect(&impl::manager->events.commit);
    for (auto *output : wf::get_core().output_layout->get_outputs())
    {
        priv->watch(output);
    }

    auto& layout = wf::get_core().output_layout;
    layout->connect(&priv->on_added);
    layout->connect(&priv->on_gone);
    priv->mode.on_change = [this] { priv->schedule(); };
    priv->schedule();
}

void workspace_protocol_t::fini()
{
    if (!impl::manager)
    {
        return;
    }

    priv->mode.on_change = nullptr;
    priv->idle_update.disconnect();
    priv->on_commit.disconnect();
    priv->on_switch.disconnect();
    priv->on_grid.disconnect();
    priv->on_added.disconnect();
    priv->on_gone.disconnect();
    priv->clear();
}
}
