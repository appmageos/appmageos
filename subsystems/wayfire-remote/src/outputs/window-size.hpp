#pragma once

#include <memory>

namespace wf::window_size
{
/**
 * In a virtual machine the screen is a window (or a remote view) whose size changes. The virtual graphics card tells
 * the kernel the new size, and the kernel offers it as the first mode of the screen. wlroots reads the modes of a
 * screen only when it is connected, so without this the desktop would keep its first size and be stretched.
 * Each virtual screen gets the new size at once, on the login screen too. A size that the person has chosen
 * (`mode` in the screen's section of the settings file) stays, and real monitors are never touched.
 */
class window_size_t
{
  public:
    window_size_t();
    ~window_size_t();
    void init();
    void fini();

  private:
    struct impl;
    std::unique_ptr<impl> priv;
};
}
