#pragma once

#include <algorithm>
#include <cmath>
#include <cstdlib>

namespace appmage
{
/**
 * The extra scale a mirror renders its source at (frame_renderer_t::render multiplies it by the source's output
 * scale), so the picture has one buffer pixel per pixel of the output it is shown on.
 *
 * The slot is in logical pixels on the output that shows the mirror (display_scale buffer px per logical px); the
 * source is in logical pixels on its own output (source_scale). Rendering at the source's scale alone was blurry
 * when the mirror is shown on a higher-scale output than its window (laptop at 1.0 previewed on a 2.0 monitor):
 * the slot's buffer pixels outnumbered the picture's. Never larger than the source at the display's scale (a
 * mirror never upsamples past its window's own size), never below 0.05.
 */
inline float mirror_extra_scale(int slot_width, int slot_height, int source_width, int source_height,
    float source_scale, float display_scale)
{
    if ((source_width <= 0) || (source_height <= 0) || (slot_width <= 0) || (slot_height <= 0))
    {
        return 1.0f;
    }

    const double fit = std::min(1.0, std::min(static_cast<double>(slot_width) / source_width,
        static_cast<double>(slot_height) / source_height));
    const double source = source_scale > 0.0f ? source_scale : 1.0;
    const double display = display_scale > 0.0f ? display_scale : source;
    return static_cast<float>(std::max(0.05, fit * display / source));
}

/**
 * Whether a desktop picture taken when a workspace was left still shows that output as it is now. A picture taken
 * before the person changed the output's scale or mode has the old layout (seen 2026-12-17 on a test VM, 125% to
 * 200%: the next workspace's thumbnail showed the old, smaller desktop in a corner); it is dropped, and the
 * overview shows its own sketch until the workspace is left again.
 */
inline bool desktop_picture_current(int taken_width, int taken_height, float taken_scale, int width, int height,
    float scale)
{
    return (taken_width == width) && (taken_height == height) && (std::abs(taken_scale - scale) < 0.001f);
}
} // namespace appmage
