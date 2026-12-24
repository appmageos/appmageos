// Table-driven check of where a picture goes on a mirroring monitor (outputs/picture-box.hpp). Build and run:
//   c++ -std=c++17 -Wall -Wextra -Werror tests/picture-box-test.cpp -o /tmp/picture-box-test && /tmp/picture-box-test
#include "../src/outputs/picture-box.hpp"

#include <cstdio>

int main()
{
    struct row
    {
        const char *name;
        int width, height;
        bool turned;
        int screen_width, screen_height;
        int x, y, w, h;
    };

    const row rows[] = {
        {"same size", 1920, 1080, false, 1920, 1080, 0, 0, 1920, 1080},
        {"same shape, larger", 1280, 720, false, 3840, 2160, 0, 0, 3840, 2160},
        {"1366x768 is 16:9 but for a pixel", 1366, 768, false, 1920, 1080, 0, 0, 1920, 1080},
        {"16:10 on 16:9: bars at the sides", 1920, 1200, false, 1920, 1080, 96, 0, 1728, 1080},
        {"16:9 on 4:3: bars above and below", 1920, 1080, false, 1024, 768, 0, 96, 1024, 576},
        {"32:9 on 16:9", 5120, 1440, false, 1920, 1080, 0, 270, 1920, 540},
        {"16:9 on 21:9", 1920, 1080, false, 3440, 1440, 440, 0, 2560, 1440},
        {"an upright monitor on a wide one", 1920, 1080, true, 1920, 1080, 656, 0, 608, 1080},
        {"no picture yet", 0, 0, false, 1920, 1080, 0, 0, 1920, 1080},
    };
    int failures = 0;
    for (const auto& r : rows)
    {
        const auto box = wf::mirror_shape::picture_box({r.width, r.height}, r.turned, {r.screen_width, r.screen_height});
        const bool ok  = box.x == r.x && box.y == r.y && box.width == r.w && box.height == r.h;
        std::printf("%s %s: %d,%d %dx%d\n", ok ? "ok" : "FAIL", r.name, box.x, box.y, box.width, box.height);
        failures += !ok;
    }

    return failures ? 1 : 0;
}
