// Table-driven check of the mirror render scale (mirror-scale.hpp): one buffer pixel per pixel of the output that
// shows the mirror, at every output scale and on two outputs of different scales. Build and run:
//   c++ -std=c++17 -Wall -Wextra -Werror tests/mirror-scale-test.cpp -o /tmp/mirror-scale-test && /tmp/mirror-scale-test
#include "../src/mirror/mirror-scale.hpp"

#include <cmath>
#include <cstdio>

int main()
{
    struct row
    {
        const char *name;
        int slot_w, slot_h, src_w, src_h;
        float source_scale, display_scale;
    };

    // A 300x190 logical slot showing a 1200x800 logical window.
    const row rows[] = {
        {"same output 1.0", 300, 190, 1200, 800, 1.0f, 1.0f},
        {"same output 1.25", 300, 190, 1200, 800, 1.25f, 1.25f},
        {"same output 1.5", 300, 190, 1200, 800, 1.5f, 1.5f},
        {"same output 1.75", 300, 190, 1200, 800, 1.75f, 1.75f},
        {"same output 2.0", 300, 190, 1200, 800, 2.0f, 2.0f},
        {"window on 1.0, shown on 1.5", 300, 190, 1200, 800, 1.0f, 1.5f},
        {"window on 1.0, shown on 2.0", 300, 190, 1200, 800, 1.0f, 2.0f},
        {"window on 2.0, shown on 1.0", 300, 190, 1200, 800, 2.0f, 1.0f},
        {"slot larger than the window, 2.0", 1600, 1000, 400, 300, 2.0f, 2.0f},
    };
    int failures = 0;
    for (const auto& r : rows)
    {
        const float extra = appmage::mirror_extra_scale(r.slot_w, r.slot_h, r.src_w, r.src_h, r.source_scale,
            r.display_scale);
        // frame_renderer_t::render allocates the source's logical box x source scale x extra buffer pixels.
        const double buffer_w = r.src_w * r.source_scale * extra;
        const double fit = std::fmin(1.0, std::fmin(double(r.slot_w) / r.src_w, double(r.slot_h) / r.src_h));
        const double wanted_w = r.src_w * fit * r.display_scale; // the picture's width in display buffer pixels
        const bool ok = std::fabs(buffer_w - wanted_w) < 0.5;
        std::printf("%s %s: buffer %.1f px wide, slot shows %.1f px\n", ok ? "ok" : "FAIL", r.name, buffer_w, wanted_w);
        failures += ok ? 0 : 1;
    }

    // A desktop picture is shown only while its output still has the size and scale it was taken at.
    struct picture_row
    {
        const char *name;
        int tw, th;
        float ts;
        int w, h;
        float s;
        bool current;
    };

    const picture_row pictures[] = {
        {"unchanged 1.25", 1536, 864, 1.25f, 1536, 864, 1.25f, true},
        {"unchanged 2.0", 960, 540, 2.0f, 960, 540, 2.0f, true},
        {"scale 1.25 -> 2.0", 1536, 864, 1.25f, 960, 540, 2.0f, false},
        {"scale 1.0 -> 1.5", 1920, 1080, 1.0f, 1280, 720, 1.5f, false},
        {"mode changed, same scale", 1920, 1080, 1.0f, 2560, 1440, 1.0f, false},
        {"scale only (same logical size)", 1280, 720, 1.5f, 1280, 720, 2.0f, false},
    };
    for (const auto& p : pictures)
    {
        const bool got = appmage::desktop_picture_current(p.tw, p.th, p.ts, p.w, p.h, p.s);
        const bool ok  = got == p.current;
        std::printf("%s desktop picture %s: %s\n", ok ? "ok" : "FAIL", p.name, got ? "shown" : "dropped");
        failures += ok ? 0 : 1;
    }

    return failures == 0 ? 0 : 1;
}
