#pragma once

#include <memory>

namespace wf::zone_drag
{
/**
 * With Shift held, a window being dragged goes to the zone of the monitor under the pointer: its columns (two; three
 * from 2:1; four from 3:1), two of them when the pointer is between them, and only their upper or lower half near the
 * top or the bottom. Without Shift, Wayfire's own snapping to the edges works as always.
 */
class zone_drag_t
{
  public:
    zone_drag_t();
    ~zone_drag_t();
    /** Before Wayfire's grid plugin is loaded, so that this one is asked first. */
    void init();
    void fini();

  private:
    struct impl;
    std::unique_ptr<impl> priv;
};
}
