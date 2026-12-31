#pragma once

#include <wayfire/nonstd/json.hpp>

namespace wf::picture_support
{
/**
 * What the picture of each monitor can do, as the graphics driver answers now, and whether it is on:
 * {outputs: {"HDMI-A-1": {vrr: {supported, on}, tenBit: {supported, on}}}}.
 * A monitor that shows another one's picture is left out.
 */
wf::json_t list();
}
