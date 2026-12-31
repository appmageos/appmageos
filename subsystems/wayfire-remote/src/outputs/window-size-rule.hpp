#pragma once

#include <cstdint>
#include <string>

/** What to do with a virtual screen. Without Wayfire, so that tests/window-size can try every case. */
namespace wf::window_size
{
struct extent_t
{
    int32_t width = 0, height = 0;
    bool operator ==(const extent_t& other) const { return width == other.width && height == other.height; }
};

/** The kernel's name for the screen of a virtual machine, whoever makes the virtual card. */
inline bool is_virtual(const std::string& name)
{
    return name.rfind("Virtual-", 0) == 0;
}

/** `mode` in the settings file: these leave the choice to us. */
inline bool is_free(const std::string& mode)
{
    return mode.empty() || mode == "auto" || mode == "default" || mode == "preferred";
}

/** Smaller than this is a window that is being folded away, not a size to work in. */
constexpr int32_t LEAST_WIDTH = 320, LEAST_HEIGHT = 200;

inline bool should_change(const std::string& name, const std::string& mode, extent_t now, extent_t offered, extent_t refused)
{
    return is_virtual(name) && is_free(mode) && offered.width >= LEAST_WIDTH && offered.height >= LEAST_HEIGHT &&
           !(offered == now) && !(offered == refused);
}
}
