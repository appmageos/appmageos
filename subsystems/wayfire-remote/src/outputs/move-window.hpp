#pragma once

#include <string>

#include <wayfire/output.hpp>
#include <wayfire/toplevel-view.hpp>

namespace wf::move_window
{
/**
 * The monitor beside `from`: direction is left, right, up or down, or next (the following one, around the end).
 * Null when there is none on that side.
 */
wf::output_t *beside(wf::output_t *from, const std::string& direction);

/**
 * Moves a window with its dialogs to the workspace shown on another monitor. It keeps its share of the screen;
 * full-screen, maximised and snapped windows stay so.
 */
void to_output(wayfire_toplevel_view view, wf::output_t *output);
}
