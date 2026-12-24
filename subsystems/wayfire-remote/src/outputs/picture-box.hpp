#pragma once

#include <algorithm>
#include <utility>

namespace wf::mirror_shape
{
struct size_t_
{
    int width, height;
};

struct box_t
{
    int x, y, width, height;
};

/**
 * Where a picture goes on a mirroring monitor: as large as it fits at its own shape, centred. `turned`: the
 * picture's buffer lies on its side (its monitor is rotated by 90 or 270 degrees), so it is drawn upright.
 */
inline box_t picture_box(size_t_ picture, bool turned, size_t_ screen)
{
    if (turned)
    {
        std::swap(picture.width, picture.height);
    }

    if ((picture.width <= 0) || (picture.height <= 0))
    {
        return {0, 0, screen.width, screen.height};
    }

    const double fit = std::min(double(screen.width) / picture.width, double(screen.height) / picture.height);
    // A pixel of rounding is not a bar.
    const auto side = [fit] (int length, int limit)
    {
        const int fitted = int(length * fit + 0.5);
        return limit - fitted <= 1 ? limit : fitted;
    };
    const int width  = side(picture.width, screen.width);
    const int height = side(picture.height, screen.height);
    return {(screen.width - width) / 2, (screen.height - height) / 2, width, height};
}
}
