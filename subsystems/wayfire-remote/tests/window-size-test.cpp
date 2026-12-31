// Table-driven check of when a virtual screen takes its window's size (outputs/window-size-rule.hpp). Build and run:
//   c++ -std=c++17 -Wall -Wextra -Werror tests/window-size-test.cpp -o /tmp/window-size-test && /tmp/window-size-test
#include "../src/outputs/window-size-rule.hpp"

#include <cstdio>

int main()
{
    using wf::window_size::extent_t;
    const extent_t first{1600, 900}, full{1920, 1080}, odd{1234, 740}, none{};
    struct row
    {
        const char *what, *screen, *mode;
        extent_t now, offered, refused;
        bool change;
    };

    const row rows[] = {
        {"the window went full screen", "Virtual-1", "auto", first, full, none, true},
        {"no mode in the file", "Virtual-1", "", first, odd, none, true},
        {"the size is right", "Virtual-1", "auto", full, full, none, false},
        {"the person chose a size", "Virtual-1", "1600x900@60000", first, full, none, false},
        {"switched off by the person", "Virtual-1", "off", first, full, none, false},
        {"shows another screen", "Virtual-2", "mirror Virtual-1", first, full, none, false},
        {"a real monitor", "HDMI-A-1", "auto", first, full, none, false},
        {"a remote session's own screen", "HEADLESS-1", "auto", first, full, none, false},
        {"the card refused it before", "Virtual-1", "auto", first, full, full, false},
        {"another size after a refused one", "Virtual-1", "auto", first, odd, full, true},
        {"the window is folded away", "Virtual-1", "auto", first, {1, 1}, none, false},
        {"nothing is offered", "Virtual-1", "auto", first, none, none, false},
    };

    int wrong = 0;
    for (const auto& r : rows)
    {
        if (wf::window_size::should_change(r.screen, r.mode, r.now, r.offered, r.refused) != r.change)
        {
            std::printf("wrong: %s\n", r.what);
            ++wrong;
        }
    }

    std::printf("%zu cases, %d wrong\n", sizeof(rows) / sizeof(rows[0]), wrong);
    return wrong ? 1 : 0;
}
