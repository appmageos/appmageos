#include "arrangement-test.hpp"

#include <cstdlib>
#include <string>
#include <vector>

#include <wayfire/core.hpp>
#include <wayfire/output-layout.hpp>

extern "C"
{
#include <wlr/backend.h>
#include <wlr/types/wlr_output.h>
#include <wlr/types/wlr_output_swapchain_manager.h>
}

namespace wf::arrangement_test
{
namespace
{
/** How far two readings of one refresh rate may differ: 59.94 and 60 Hz are two rates, 59.95 and 59.951 one. */
constexpr int SAME_REFRESH_MHZ = 20;

wlr_output_mode *find_mode(wlr_output *output, int width, int height, int refresh)
{
    wlr_output_mode *found = nullptr;
    wlr_output_mode *mode;
    wl_list_for_each(mode, &output->modes, link)
    {
        if ((mode->width != width) || (mode->height != height))
        {
            continue;
        }

        if (!found || (std::abs(mode->refresh - refresh) < std::abs(found->refresh - refresh)))
        {
            found = mode;
        }
    }

    return found && (!refresh || (std::abs(found->refresh - refresh) <= SAME_REFRESH_MHZ)) ? found : nullptr;
}

int number(const wf::json_t& entry, const char *key)
{
    return entry.has_member(key) && entry[key].is_int() ? entry[key].as_int() : 0;
}

/** What is wanted of a monitor: what the request says, else what it shows now. */
void fill(wlr_output *output, const wf::json_t *wanted, wlr_output_state *state)
{
    wlr_output_state_init(state);
    const bool enabled = wanted ? (*wanted)["enabled"].as_bool() : output->enabled;
    wlr_output_state_set_enabled(state, enabled);
    if (!enabled)
    {
        return;
    }

    const int width  = wanted ? number(*wanted, "width") : 0;
    const int height = wanted ? number(*wanted, "height") : 0;
    if (width && height)
    {
        const int refresh = number(*wanted, "refresh");
        if (auto *mode = find_mode(output, width, height, refresh))
        {
            wlr_output_state_set_mode(state, mode);
        } else
        {
            wlr_output_state_set_custom_mode(state, width, height, refresh);
        }
    } else if (output->current_mode)
    {
        wlr_output_state_set_mode(state, output->current_mode);
    } else if (output->width && output->height)
    {
        wlr_output_state_set_custom_mode(state, output->width, output->height, output->refresh);
    } else if (auto *mode = wlr_output_preferred_mode(output))
    {
        wlr_output_state_set_mode(state, mode);
    }

    wlr_output_state_set_render_format(state, output->render_format);
}
}

wf::json_t run(const wf::json_t& request)
{
    wf::json_t answer;
    if (!request.has_member("outputs") || !request["outputs"].is_array())
    {
        answer["error"] = std::string("outputs must be a list");
        return answer;
    }

    const auto& list = request["outputs"];
    for (size_t i = 0; i < list.size(); i++)
    {
        const auto& entry = list[i];
        if (!entry.has_member("name") || !entry["name"].is_string() ||
            !entry.has_member("enabled") || !entry["enabled"].is_bool())
        {
            answer["error"] = std::string("each output needs name and enabled");
            return answer;
        }
    }

    std::vector<wlr_backend_output_state> states;
    for (auto& [output, _] : wf::get_core().output_layout->get_current_configuration())
    {
        const wf::json_t *wanted = nullptr;
        wf::json_t entry;
        for (size_t i = 0; i < list.size(); i++)
        {
            if (list[i]["name"].as_string() == output->name)
            {
                entry  = list[i];
                wanted = &entry;
            }
        }

        states.emplace_back();
        states.back().output = output;
        fill(output, wanted, &states.back().base);
    }

    wlr_output_swapchain_manager manager;
    wlr_output_swapchain_manager_init(&manager, wf::get_core().backend);
    const bool ok = wlr_output_swapchain_manager_prepare(&manager, states.data(), states.size());
    wlr_output_swapchain_manager_finish(&manager);
    for (auto& state : states)
    {
        wlr_output_state_finish(&state.base);
    }

    answer["ok"] = ok;
    return answer;
}
}
