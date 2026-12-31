#pragma once

#include <functional>
#include <memory>
#include <string>

#include <wayfire/geometry.hpp>
#include <wayfire/output.hpp>

namespace wf::workspace_mode
{
/** How the workspaces (virtual desktops) of several monitors belong together. */
enum class mode_t
{
    TOGETHER, // all monitors switch at once
    MAIN,     // only the main monitor has workspaces; what is on the others is always there
    EACH,     // each monitor switches by itself, Wayfire's own way
};

class workspace_mode_t
{
  public:
    workspace_mode_t();
    ~workspace_mode_t();
    void init();
    void fini();

    /** `main` is the connector of the main monitor; when it is not connected the first one stands in. */
    void set(mode_t mode, const std::string& main);
    mode_t get() const;
    std::string main_output() const;

    /** The monitor that a switch asked for on this one is for: the main one where only that has workspaces. */
    wf::output_t *switches(wf::output_t *output) const;

    void go_to(wf::output_t *output, wf::point_t workspace, bool instant);
    void set_grid(wf::output_t *output, wf::dimensions_t grid);

    /** The choice was made anew. Switches and grids have signals of their own. */
    std::function<void()> on_change;

  private:
    struct impl;
    std::unique_ptr<impl> priv;
};
}
