#pragma once

#include <memory>

namespace wf::window_return
{
/**
 * Windows go back to their monitor when it is plugged in again, or when it stops mirroring. When a monitor goes,
 * Wayfire moves its windows to another one, where they stay in reach. Each one's place is noted first and given back
 * when the same monitor returns, unless the person moved the window to another monitor or virtual desktop meanwhile.
 * Wayfire's preserve-output plugin is not used: it takes the windows away until the monitor is back.
 */
class window_return_t
{
  public:
    window_return_t();
    ~window_return_t();
    void init();
    void fini();

  private:
    struct impl;
    std::unique_ptr<impl> priv;
};
}
