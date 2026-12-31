// Test plugin: does what a capture with the pointer does to the first screen, then says who draws the pointer.
#include <wayfire/core.hpp>
#include <wayfire/output.hpp>
#include <wayfire/output-layout.hpp>
#include <wayfire/plugin.hpp>
#include <wayfire/util.hpp>

#include <cstdio>

extern "C"
{
#include <wlr/types/wlr_output.h>
}

class capture_with_pointer_t : public wf::plugin_interface_t
{
    wf::wl_timer<false> next;

    static wlr_output *screen()
    {
        return wf::get_core().output_layout->get_outputs().front()->handle;
    }

    static void say(const char *when)
    {
        std::printf("pointer %s: %s\n", when, screen()->hardware_cursor ? "hardware" : "picture");
        std::fflush(stdout);
    }

  public:
    void init() override
    {
        next.set_timeout(1500, [this]
        {
            wf::get_core().set_cursor("default");
            say("before");
            wlr_output_lock_software_cursors(screen(), true);
            next.set_timeout(1500, [this]
            {
                say("during");
                wlr_output_lock_software_cursors(screen(), false);
                next.set_timeout(1500, [] { say("after"); });
            });
        });
    }
};

DECLARE_WAYFIRE_PLUGIN(capture_with_pointer_t)
