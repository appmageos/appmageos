#pragma once

#include <memory>

namespace wf::mirror_shape
{
/**
 * A mirrored monitor shows the picture at its own shape, with black bars, upright when the main one is rotated.
 * Wayfire 0.11 draws the main monitor's last frame over the whole other one and has no option for it
 * (src/core/output-layout.cpp, render_output). wlroots announces each commit just before it is made, with its
 * buffer: the picture is drawn again there. Wayfire's own mirror is otherwise unchanged.
 */
class mirror_shape_t
{
  public:
    mirror_shape_t();
    ~mirror_shape_t();
    void init();
    void fini();

  private:
    struct impl;
    std::unique_ptr<impl> priv;
};
}
