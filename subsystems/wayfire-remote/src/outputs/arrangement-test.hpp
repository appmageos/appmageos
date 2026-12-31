#pragma once

#include <wayfire/nonstd/json.hpp>

namespace wf::arrangement_test
{
/**
 * Asks the graphics driver whether it can show monitors like this, all at once. Nothing on the screen changes.
 * {outputs: [{name, enabled, width, height, refresh (mHz)}]} -> {ok}. Monitors that are not named stay as they are.
 * Wayfire itself applies an arrangement without asking and reports success even when the driver refused it.
 */
wf::json_t run(const wf::json_t& request);
}
